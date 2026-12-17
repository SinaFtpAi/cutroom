import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import type { ZodType } from 'zod';

import {
  BlockManifestSchema,
  EditSchema,
  PresetSchema,
  WorkspaceSchema,
  loadYamlWithSchema,
} from '@cutwright/schema';

import type { ExternalAsset, Finding, Plan } from '../src/index.js';
import {
  HEAD_TRACK_ASSET_KEY,
  OVERLAY_CARD_ASSET_KEY,
  CutwrightError,
  MUSIC_BED_ASSET_KEY,
  NodeKindRegistry,
  buildPlan,
  compile,
  compileReelShape,
  compileStoryShape,
  plannedNodeKinds,
  plannedRegistry,
  resolvePreset,
  sourceAudioAssetKey,
  summarizePlan,
} from '../src/index.js';

/**
 * Tests for the spec compiler v0 (task P1.11): `examples/story-min` and
 * `examples/reel-min` compile to the expected node lists, seconds convert
 * to frames once, paths resolve relative to the edit, compile errors are
 * findings with key paths into `edit.yaml`, and the `planned` node kinds
 * are registered so `run` stops with `CR-E4401` naming the missing kind.
 *
 * The expected node lists below are the snapshot the task asks to be
 * reviewed and committed: they pin the declared story and reel graphs of
 * architecture section 5 against the two committed examples.
 */
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

const SHA256_A = 'a'.repeat(64);

/**
 * Reads one repository file relative to the repository root.
 *
 * @param relativePath - Path below the repository root.
 * @returns The file text.
 */
function readRepoFile(relativePath: string): string {
  return readFileSync(join(repoRoot, relativePath), 'utf8');
}

/**
 * Loads and schema-validates one repository YAML file, failing the test
 * on any finding instead of returning half-valid data.
 *
 * @param relativePath - Path below the repository root.
 * @param schema - The boundary schema for the file.
 * @returns The validated data.
 */
function loadRepoYaml<T>(relativePath: string, schema: ZodType<T>): T {
  const result = loadYamlWithSchema(readRepoFile(relativePath), schema, {
    file: relativePath,
    env: {},
  });
  expect(result.findings).toEqual([]);
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error(`expected ${relativePath} to load`);
  }
  return result.data;
}

/**
 * Loads, extends and resolves the preset of one example edit exactly as
 * the CLI presets commands feed {@link resolvePreset}: the workspace
 * preset layer over its named built-in base layer.
 *
 * @param exampleDir - Example folder below the repository root.
 * @returns The resolved complete preset for the example.
 */
function resolveExamplePreset(exampleDir: string) {
  const edit = loadRepoYaml<ReturnType<typeof EditSchema.parse>>(
    `${exampleDir}/edit.yaml`,
    EditSchema,
  );
  const layers = [
    {
      name: `base/${edit.kind}`,
      data: loadRepoYaml(`presets/base/${edit.kind}.yaml`, PresetSchema),
    },
    {
      name: edit.preset,
      data: loadRepoYaml(`${exampleDir}/presets/${edit.preset}.yaml`, PresetSchema),
    },
  ];
  return resolvePreset(layers);
}

/**
 * Runs a closure expected to throw a {@link CutwrightError} and returns its
 * finding, failing the test when the closure returns or throws otherwise.
 *
 * @param run - The call expected to throw.
 * @param code - The finding code expected.
 * @returns The thrown finding.
 */
function expectFindingCode(run: () => unknown, code: string): Finding {
  let caughtError: unknown = null;
  try {
    run();
  } catch (error) {
    caughtError = error;
  }
  expect(caughtError).toBeInstanceOf(CutwrightError);
  if (!(caughtError instanceof CutwrightError)) {
    throw new Error(`expected a CutwrightError with code ${code}`);
  }
  expect(caughtError.finding.code).toBe(code);
  return caughtError.finding;
}

/**
 * The example edit directory as an absolute path below the repository.
 *
 * @param exampleDir - Example folder below the repository root.
 * @returns The absolute edit directory.
 */
function exampleEditDir(exampleDir: string): string {
  return join(repoRoot, exampleDir);
}

/**
 * Finds one node of a compiled plan by id, failing the test when absent.
 *
 * @param plan - Compiled plan to search.
 * @param nodeId - Node id to find.
 * @returns The node spec.
 */
function planNode(plan: Plan, nodeId: string): Plan['nodes'][number] {
  const node = plan.nodes.find((candidate) => candidate.id === nodeId);
  expect(node).toBeDefined();
  if (node === undefined) {
    throw new Error(`plan has no node "${nodeId}"`);
  }
  return node;
}

/**
 * Collects the kinds of every node one node depends on, directly or
 * through another edge (walking the plan edges backwards).
 *
 * @param plan - Compiled plan with its resolved edges.
 * @param nodeId - Node whose ancestry to collect.
 * @returns The ancestor kinds, without duplicates, in discovery order.
 */
function ancestorKinds(plan: Plan, nodeId: string): string[] {
  const kindById = new Map(plan.nodes.map((node) => [node.id, node.kind]));
  const parents = new Map<string, string[]>();
  for (const [from, to] of plan.edges) {
    parents.set(to, [...(parents.get(to) ?? []), from]);
  }
  const seen = new Set<string>();
  const kinds: string[] = [];
  const pending = [...(parents.get(nodeId) ?? [])];
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined || seen.has(current)) {
      continue;
    }
    seen.add(current);
    const kind = kindById.get(current);
    if (kind !== undefined) {
      kinds.push(kind);
    }
    pending.push(...(parents.get(current) ?? []));
  }
  return kinds;
}

/**
 * The external assets one compiled plan needs: every wired input asset
 * no plan node produces (source footage, per-source audio, the punch
 * head-track dummy), typed by the planned port that consumes it, so
 * tests can prove a compiled plan passes {@link buildPlan} port
 * validation without touching the filesystem.
 *
 * @param plan - Compiled plan to wire.
 * @returns External assets for its unwired inputs.
 */
function sourceAssetsOf(plan: Plan): ExternalAsset[] {
  const producedKeys = new Set<string>();
  for (const node of plan.nodes) {
    const kind = plannedRegistry.get(node.kind);
    for (const outputPort of Object.keys(kind?.outputs ?? {})) {
      producedKeys.add(`${node.id}:${outputPort}`);
    }
  }
  const externalsByKey = new Map<string, ExternalAsset>();
  for (const node of plan.nodes) {
    const kind = plannedRegistry.get(node.kind);
    for (const [portName, portType] of Object.entries(kind?.inputs ?? {})) {
      const assetKey = node.inputs[portName] ?? '';
      if (assetKey !== '' && !producedKeys.has(assetKey) && !externalsByKey.has(assetKey)) {
        externalsByKey.set(assetKey, { key: assetKey, type: portType, sha256: SHA256_A });
      }
    }
  }
  return [...externalsByKey.values()];
}

/**
 * A syntactically complete story edit for mutation tests, built fresh on
 * every call so a test can break one key without touching another test.
 *
 * @returns A valid story edit object (no preset resolved yet).
 */
function storyEditData(): Record<string, unknown> {
  return {
    version: 1,
    kind: 'story',
    preset: 'demo2/story',
    title: 'Compiler test story',
    sources: [{ id: 'A', path: 'footage/story.mov' }],
    script: 'script.yaml',
    takes: { from: 'auto' },
    segments: [
      { id: 'L01', source: 'A', in: 0, out: 3.6 },
      { id: 'L02', source: 'A', in: 4.4, out: 8.1 },
    ],
    export: ['story'],
  };
}

/**
 * Returns a resolved preset value with the libass caption engine, so
 * libass compile tests mutate one key of the story-min preset.
 *
 * @param resolved - The resolved story-min preset.
 * @param captionsPreset - Its captions section.
 * @returns The preset value with `captions.engine: libass`.
 */
function libassPresetValue(
  resolved: ReturnType<typeof resolveExamplePreset>,
  captionsPreset: NonNullable<ReturnType<typeof resolveExamplePreset>['value']['captions']>,
): ReturnType<typeof resolveExamplePreset>['value'] {
  return { ...resolved.value, captions: { ...captionsPreset, engine: 'libass' } };
}

/**
 * Compiles one example edit with its resolved preset and workspace,
 * exactly as a caller hands a loaded edit to the compiler.
 *
 * @param exampleDir - Example folder below the repository root.
 * @param options - Compile options beyond the example preset, such as the render profile.
 * @returns The compiled plan.
 */
function compileExample(
  exampleDir: string,
  options: { renderProfile?: 'draft' | 'final' } = {},
): Plan {
  const edit = loadRepoYaml<ReturnType<typeof EditSchema.parse>>(
    `${exampleDir}/edit.yaml`,
    EditSchema,
  );
  const workspace = loadRepoYaml<ReturnType<typeof WorkspaceSchema.parse>>(
    `${exampleDir}/cutwright.workspace.yaml`,
    WorkspaceSchema,
  );
  return compile(edit, resolveExamplePreset(exampleDir), {
    editDir: exampleEditDir(exampleDir),
    workspace: { paths: workspace.paths },
    ...(options.renderProfile === undefined ? {} : { renderProfile: options.renderProfile }),
  });
}

describe('compile filesystem-safe node ids (codex P3.09)', () => {
  it('encodes path separators in source ids injectively into node ids', () => {
    const edit = loadRepoYaml<ReturnType<typeof EditSchema.parse>>(
      'examples/story-min/edit.yaml',
      EditSchema,
    );
    const evilEdit = {
      ...edit,
      sources: [
        { id: '../evil', path: 'footage/evil.mov' },
        { id: 'a/b', path: 'footage/ab.mov' },
        { id: 'a_2fb', path: 'footage/a2fb.mov' },
      ],
      segments: [{ id: 'L01', source: '../evil', in: 0, out: 2 }],
    };
    const plan = compile(evilEdit, resolveExamplePreset('examples/story-min'), {
      editDir: '/tmp/cutwright-compile-test',
    });
    const nodeIds = plan.nodes.map((node) => node.id);
    expect(nodeIds).toContain('ingest:source-_2e_2e_2fevil');
    expect(nodeIds.some((nodeId) => nodeId.includes('/'))).toBe(false);
    expect(nodeIds.some((nodeId) => nodeId.includes('..'))).toBe(false);
    // Injective: `a/b` and the literal `a_2fb` expand to different ids.
    expect(nodeIds).toContain('ingest:source-a_2fb');
    expect(nodeIds).toContain('ingest:source-a_5f2fb');
    // The raw source id still reaches the ingest params for provenance.
    expect(planNode(plan, 'ingest:source-_2e_2e_2fevil').params).toMatchObject({
      sourceId: '../evil',
    });
  });
});

describe('compile YouTube edits', () => {
  const base = loadRepoYaml('presets/base/youtube.yaml', PresetSchema);
  const chapters = [
    { title: 'Intro', at: 0 },
    { title: 'Second', at: 1.25 },
  ];

  function compileYoutube(editFields: Record<string, unknown>, chaptersEnabled = true): Plan {
    const edit = EditSchema.parse({ ...storyEditData(), kind: 'youtube', ...editFields });
    const preset = resolvePreset([
      { name: 'base/youtube', data: base },
      {
        name: 'demo2/youtube',
        data: {
          version: 1,
          creator: { id: 'demo2' },
          youtube: { chapters_enabled: chaptersEnabled, thumbnail_at_s: 0.5 },
        },
      },
    ]);
    return compile(edit, preset, { editDir: exampleEditDir('examples/story-min') });
  }

  it('plans the chaptered video, thumbnail and export QA in order', () => {
    const plan = compileYoutube({ chapters });
    const nodeIds = plan.nodes.map((node) => node.id);
    expect(
      nodeIds.slice(nodeIds.indexOf('encode-final'), nodeIds.indexOf('export-qa') + 1),
    ).toEqual(['encode-final', 'chapters', 'thumbnail', 'export-qa']);
    expect(nodeIds).not.toContain('matte');
    expect(nodeIds).not.toContain('head-track');
    expect(planNode(plan, 'chapters')).toMatchObject({
      inputs: { video: 'encode-final:video' },
      params: {
        chapters: [
          { title: 'Intro', startFrame: 0 },
          { title: 'Second', startFrame: 38 },
        ],
      },
    });
    expect(planNode(plan, 'thumbnail')).toMatchObject({
      inputs: { video: 'chapters:video' },
      params: { width: 1280, height: 720, atFrame: 15 },
    });
    expect(planNode(plan, 'export-qa').inputs).toEqual({ video: 'chapters:video' });
    expect(plan.edges).toContainEqual(['thumbnail', 'export-qa']);
  });

  it('uses the encoded video for thumbnail and QA when chapters are disabled', () => {
    const plan = compileYoutube({}, false);
    expect(plan.nodes.map((node) => node.id)).not.toContain('chapters');
    expect(planNode(plan, 'thumbnail').inputs).toEqual({ video: 'encode-final:video' });
    expect(planNode(plan, 'export-qa').inputs).toEqual({ video: 'encode-final:video' });
    expect(plan.edges).toContainEqual(['thumbnail', 'export-qa']);
  });

  it.each([
    { label: 'missing', chapterList: undefined },
    {
      label: 'overlapping',
      chapterList: [
        { title: 'Intro', at: 0 },
        { title: 'Too close', at: 0.01 },
      ],
    },
  ])('refuses $label chapter starts', ({ chapterList }) => {
    const finding = expectFindingCode(() => compileYoutube({ chapters: chapterList }), 'CR-E4601');
    expect(finding.location?.keyPath).toBe('chapters');
  });
});

describe('compile examples', () => {
  it('compiles examples/story-min to the declared story node list', () => {
    const plan = compileExample('examples/story-min');
    // Topological order (fix round, finding 4): the cut plan waits
    // for alignment through its gate input, so transcription and
    // alignment run before any cut work; captions waits for both
    // branches.
    expect(plan.nodes.map((node) => node.id)).toEqual([
      'ingest:source-A',
      'transcribe:source-A',
      'align:source-A',
      'cut-plan',
      'captions',
      'cues',
      'compose-layers',
      'cut-reel',
      'punch',
      'grade',
      'head-track',
      'render-layer',
      'tighten',
      'camera',
      'base',
      'composite',
      'reframe',
      // The cleaned voice joins the sound tail at sfx (finding 2),
      // so voice-clean now orders before sfx instead of trailing
      // the plan as an unconsumed leaf.
      'voice-clean',
      'sfx',
      'audio-chain',
      'encode-final',
      'export-qa',
      'cue-qa',
      'stills',
      'contact-sheet',
      'cover',
      'review-pack',
    ]);
    // A story skips match-takes, picks and matte unless the preset
    // turns them on (architecture section 5); the story-min preset
    // keeps matte off and has no takes choice beyond auto. The head
    // track is planned either way (task P8.09 finding 2).
    expect(plan.nodes.map((node) => node.kind)).not.toContain('match-takes');
    expect(plan.nodes.map((node) => node.kind)).not.toContain('picks');
    expect(plan.nodes.map((node) => node.kind)).not.toContain('matte');
    expect(plan.nodes.map((node) => node.kind)).toContain('head-track');
    // Per-source ingest feeds the cut plan directly (task P3.09 multi-
    // input wiring): transcription and alignment run on the declared
    // per-source audio external, and their words reach the captions
    // node, not the cut plan.
    expect(plan.edges).toContainEqual(['punch', 'head-track']);
    expect(plan.edges).toContainEqual(['head-track', 'camera']);
    expect(plan.edges).toContainEqual(['tighten', 'camera']);
    expect(plan.edges).toContainEqual(['camera', 'base']);
    expect(plan.edges).toContainEqual(['punch', 'tighten']);
    expect(plan.edges).toContainEqual(['tighten', 'voice-clean']);
    expect(plan.edges).toContainEqual(['transcribe:source-A', 'align:source-A']);
    expect(plan.edges).toContainEqual(['ingest:source-A', 'cut-plan']);
    expect(plan.edges).toContainEqual(['align:source-A', 'cut-plan']);
    expect(plan.edges).toContainEqual(['align:source-A', 'captions']);
    expect(plan.edges).toContainEqual(['cut-plan', 'captions']);
    expect(plan.edges).toContainEqual(['cut-plan', 'cut-reel']);
    expect(plan.edges).toContainEqual(['export-qa', 'cue-qa']);
    expect(plan.edges).toContainEqual(['cover', 'review-pack']);
    expect(plan.targets).toContain('review-pack');
  });

  it('compiles examples/reel-min to the declared reel node list', () => {
    const plan = compileExample('examples/reel-min');
    expect(plan.nodes.map((node) => node.id)).toEqual([
      'ingest:source-A',
      'transcribe:source-A',
      'align:source-A',
      'match-takes',
      'picks',
      'cut-plan',
      'captions',
      'cues',
      'compose-layers',
      'cut-reel',
      'punch',
      'grade',
      'head-track',
      'matte',
      'render-layer',
      'tighten',
      'camera',
      'base',
      'composite',
      'music',
      'reframe',
      // The cleaned voice joins the sound tail at sfx (finding 2),
      // so voice-clean orders before sfx instead of trailing.
      'voice-clean',
      'sfx',
      'mix',
      'loudness',
      'encode',
      'export-qa',
      'cue-qa',
      'stills',
      'contact-sheet',
      'cover',
      'review-pack',
    ]);
    // The reel keeps its own mix/loudness/encode tail (task P3.08 review,
    // finding 8): the story finish kinds do not leak into reels.
    // The reel-only takes gate and the matte chain sit between alignment
    // and the cut, and between the base and the camera.
    expect(plan.edges).toContainEqual(['align:source-A', 'match-takes']);
    expect(plan.edges).toContainEqual(['match-takes', 'picks']);
    // The human gate (real P4.02 ports: takes report in, choices JSON
    // out) orders before cut work through the cut-plan ordering edge;
    // the cut-plan gate port carries the aligned words its schema
    // accepts.
    expect(plan.edges).toContainEqual(['picks', 'cut-plan']);
    const reelNodeIds = plan.nodes.map((node) => node.id);
    expect(reelNodeIds.indexOf('picks')).toBeLessThan(reelNodeIds.indexOf('cut-plan'));
    expect(planNode(plan, 'captions').inputs.words).toBe('align:source-A:words');
    expect(plan.edges).toContainEqual(['ingest:source-A', 'cut-plan']);
    expect(plan.edges).toContainEqual(['punch', 'matte']);
    expect(plan.edges).toContainEqual(['matte', 'base']);
    expect(plan.edges).toContainEqual(['matte', 'composite']);
    expect(plan.edges).toContainEqual(['base', 'composite']);
    expect(plan.edges).toContainEqual(['punch', 'head-track']);
    expect(plan.edges).toContainEqual(['head-track', 'camera']);
    expect(plan.targets).toContain('review-pack');
  });

  it('drops the music build and mix when a reel names no music bed', () => {
    // The real mix kind refuses a silent bed, so a reel without one must
    // master the voice directly instead of planning a mix that cannot run
    // (task P6.09). The picture still reaches loudness through sfx.
    const edit = loadRepoYaml<ReturnType<typeof EditSchema.parse>>(
      'examples/reel-min/edit.yaml',
      EditSchema,
    );
    const { sound, ...editWithoutBed } = edit;
    expect(sound?.bed).toBeDefined();
    const plan = compile(editWithoutBed, resolveExamplePreset('examples/reel-min'), {
      editDir: exampleEditDir('examples/reel-min'),
    });
    const kinds = plan.nodes.map((node) => node.kind);
    expect(kinds).not.toContain('music');
    expect(kinds).not.toContain('mix');
    expect(kinds).toContain('sfx');
    expect(kinds).toContain('loudness');
    expect(plan.edges).not.toContainEqual(['music', 'mix']);
    expect(plan.edges).toContainEqual(['sfx', 'loudness']);
  });

  it('builds valid plans from both examples through buildPlan', () => {
    for (const exampleDir of ['examples/story-min', 'examples/reel-min'] as const) {
      const plan = compileExample(exampleDir);
      const validated = buildPlan(plan.nodes, plannedRegistry, {
        externalAssets: sourceAssetsOf(plan),
        targets: plan.targets,
      });
      // The music side branch and the picks gate order through
      // explicit ordering edges that buildPlan cannot derive from node
      // inputs alone; the port wiring and node set still have to match
      // exactly. Build the expected extras from the plan's own kinds.
      const planKinds = new Set(plan.nodes.map((node) => node.kind));
      const orderingEdges: [string, string][] = [];
      if (planKinds.has('picks') && planKinds.has('cut-plan')) {
        orderingEdges.push(['picks', 'cut-plan']);
      }
      if (planKinds.has('composite') && planKinds.has('music')) {
        orderingEdges.push(['composite', 'music']);
      }
      if (planKinds.has('music') && planKinds.has('sfx')) {
        orderingEdges.push(['music', 'sfx']);
      }
      expect(validated.nodes.map((node) => node.id).sort()).toEqual(
        plan.nodes.map((node) => node.id).sort(),
      );
      expect(plan.edges).toEqual(
        [...validated.edges, ...orderingEdges].sort((firstEdge, secondEdge) =>
          firstEdge[0] < secondEdge[0]
            ? -1
            : firstEdge[0] > secondEdge[0]
              ? 1
              : firstEdge[1] < secondEdge[1]
                ? -1
                : firstEdge[1] > secondEdge[1]
                  ? 1
                  : 0,
        ),
      );
    }
  });
});

describe('compile seconds to frames once', () => {
  it('converts the story-min segment times to frames once at the preset rate', () => {
    const plan = compileExample('examples/story-min');
    const cutPlan = planNode(plan, 'cut-plan');
    expect(cutPlan.params).toMatchObject({
      rate: { num: 30, den: 1 },
      segments: [
        { id: 'L01', source: 'A', startFrame: 0, endFrame: 108 },
        { id: 'L02', source: 'A', startFrame: 132, endFrame: 243 },
      ],
    });
    // No node params anywhere in the plan may still carry seconds.
    const serialized = JSON.stringify(plan.nodes.map((node) => node.params));
    expect(serialized).not.toContain('3.6');
    expect(serialized).not.toContain('in_s');
  });

  it('converts the reel-min segment times to frames once at the preset rate', () => {
    const plan = compileExample('examples/reel-min');
    const cutPlan = planNode(plan, 'cut-plan');
    expect(cutPlan.params).toMatchObject({
      segments: [
        { id: 'L01', source: 'A', startFrame: 0, endFrame: 126 },
        { id: 'L02', source: 'A', startFrame: 150, endFrame: 285 },
      ],
    });
  });

  it('derives the rate from the preset fps and converts shot times once', () => {
    const data = storyEditData();
    const segments = [
      {
        id: 'L01',
        source: 'A',
        in: 1.0,
        out: 4.0,
        shots: [
          { at: 1.0, layout: 'S', zoom: 1.0 },
          { at: 2.5, zoom: 1.08 },
        ],
      },
    ];
    data.segments = segments;
    const edit = EditSchema.parse(data);
    const resolved = resolveExamplePreset('examples/story-min');
    // 25 fps makes the segment span land on whole frames; the shot at
    // 2.5 s sits on a half frame and rounds ties-to-even to 62 or 63
    // depending on the mode, so the expectation pins the ceil mode the
    // compiler uses for shot starts (see compile.ts).
    const presetFormat = resolved.value.format;
    if (presetFormat === undefined) {
      throw new Error('story-min preset must carry a format section');
    }
    const preset = {
      ...resolved,
      value: { ...resolved.value, format: { ...presetFormat, fps: 25 } },
    };
    const plan = compile(edit, preset, { editDir: '/tmp/cutwright-compile-test' });
    const cutPlan = planNode(plan, 'cut-plan');
    expect(cutPlan.params).toMatchObject({
      rate: { num: 25, den: 1 },
      segments: [
        {
          id: 'L01',
          startFrame: 25,
          endFrame: 100,
          shots: [
            { startFrame: 25, layout: 'S', zoom: 1.0 },
            { startFrame: 63, zoom: 1.08 },
          ],
        },
      ],
    });
    // Finding 3: handles and the silence minimum reach cut-plan in
    // preset seconds unchanged, not pre-quantized frames (0.10 s at
    // 25 fps would tie to even at 2 frames and move edges).
    expect(cutPlan.params).toMatchObject({
      cut: { handleInSeconds: 0.1, handleOutSeconds: 0.2, silenceMinSeconds: 0.12 },
    });
  });
});

describe('compile path resolution', () => {
  it('resolves source, script and choices paths relative to the edit directory', () => {
    const plan = compileExample('examples/reel-min');
    const editDir = exampleEditDir('examples/reel-min');
    const paramsOf = (nodeId: string): Record<string, unknown> =>
      planNode(plan, nodeId).params as Record<string, unknown>;

    expect(paramsOf('ingest:source-A')).toMatchObject({
      sourceId: 'A',
      path: join(editDir, 'footage/reel-min.mov'),
    });
    expect(paramsOf('match-takes')).toMatchObject({
      scriptPath: join(editDir, 'script.yaml'),
    });
    expect(paramsOf('picks')).toMatchObject({
      choicesPath: join(editDir, 'edit/choices.json'),
      reelRoot: editDir,
    });
  });

  it('keeps absolute source paths unchanged when resolving relative to the edit', () => {
    const data = storyEditData();
    data.sources = [{ id: 'A', path: '/media/clip.mov' }];
    const edit = EditSchema.parse(data);
    const plan = compile(edit, resolveExamplePreset('examples/story-min'), {
      editDir: '/tmp/cutwright-compile-test',
    });
    expect(planNode(plan, 'ingest:source-A').params).toMatchObject({ path: '/media/clip.mov' });
  });

  it('records sha256 of source content for the external asset key', () => {
    const plan = compileExample('examples/story-min');
    const ingest = planNode(plan, 'ingest:source-A');
    expect(ingest.inputs.source).toBe(
      createHash('sha256').update('footage/story-min.mov').digest('hex'),
    );
  });
});

describe('compile errors are findings with keyPaths', () => {
  it('rejects a segment naming an unknown source with its keyPath', () => {
    const data = storyEditData();
    data.segments = [{ id: 'L01', source: 'B', in: 0, out: 1 }];
    const edit = EditSchema.parse(data);
    const findingError = expectFindingCode(
      () =>
        compile(edit, resolveExamplePreset('examples/story-min'), {
          editDir: '/tmp/cutwright-compile-test',
        }),
      'CR-E4601',
    );
    expect(findingError.location?.keyPath).toBe('segments[0].source');
    expect(findingError.message).toContain('B');
  });

  it('rejects a segment whose out is not after its in with its keyPath', () => {
    const data = storyEditData();
    data.segments = [{ id: 'L01', source: 'A', in: 2, out: 2 }];
    const edit = EditSchema.parse(data);
    const findingError = expectFindingCode(
      () =>
        compile(edit, resolveExamplePreset('examples/story-min'), {
          editDir: '/tmp/cutwright-compile-test',
        }),
      'CR-E4601',
    );
    expect(findingError.location?.keyPath).toBe('segments[0].out');
  });

  it('rejects a segment that converts to an empty frame range with its keyPath', () => {
    const data = storyEditData();
    // At 30 fps an 8 ms span is shorter than one frame, so the compiled
    // end frame falls back to the start frame.
    data.segments = [{ id: 'L01', source: 'A', in: 1.0, out: 1.008 }];
    const edit = EditSchema.parse(data);
    const findingError = expectFindingCode(
      () =>
        compile(edit, resolveExamplePreset('examples/story-min'), {
          editDir: '/tmp/cutwright-compile-test',
        }),
      'CR-E4601',
    );
    expect(findingError.location?.keyPath).toBe('segments[0].out');
  });

  it('rejects duplicate segment ids with the second occurrence keyPath', () => {
    const data = storyEditData();
    data.segments = [
      { id: 'L01', source: 'A', in: 0, out: 1 },
      { id: 'L01', source: 'A', in: 2, out: 3 },
    ];
    const edit = EditSchema.parse(data);
    const findingError = expectFindingCode(
      () =>
        compile(edit, resolveExamplePreset('examples/story-min'), {
          editDir: '/tmp/cutwright-compile-test',
        }),
      'CR-E4601',
    );
    expect(findingError.location?.keyPath).toBe('segments[1].id');
  });

  it('rejects a shot starting before its segment with its keyPath', () => {
    const data = storyEditData();
    data.segments = [
      {
        id: 'L01',
        source: 'A',
        in: 2,
        out: 5,
        shots: [{ at: 1.5, layout: 'S', zoom: 1.0 }],
      },
    ];
    const edit = EditSchema.parse(data);
    const findingError = expectFindingCode(
      () =>
        compile(edit, resolveExamplePreset('examples/story-min'), {
          editDir: '/tmp/cutwright-compile-test',
        }),
      'CR-E4601',
    );
    expect(findingError.location?.keyPath).toBe('segments[0].shots[0].at');
  });

  it('rejects a cue anchor naming an unknown segment with its keyPath', () => {
    const data = storyEditData();
    data.cues = [{ block: 'series/counter', at: { segment: 'L09' }, layer: 'back' }];
    const edit = EditSchema.parse(data);
    const findingError = expectFindingCode(
      () =>
        compile(edit, resolveExamplePreset('examples/story-min'), {
          editDir: '/tmp/cutwright-compile-test',
        }),
      'CR-E4601',
    );
    expect(findingError.location?.keyPath).toBe('cues[0].at.segment');
  });

  it('rejects a cue anchor naming an unknown marker with its keyPath', () => {
    const data = storyEditData();
    data.markers = [{ name: 'intro', at: 0.5 }];
    data.cues = [{ block: 'series/counter', at: { marker: 'outro' }, layer: 'back' }];
    const edit = EditSchema.parse(data);
    const findingError = expectFindingCode(
      () =>
        compile(edit, resolveExamplePreset('examples/story-min'), {
          editDir: '/tmp/cutwright-compile-test',
        }),
      'CR-E4601',
    );
    expect(findingError.location?.keyPath).toBe('cues[0].at.marker');
  });

  it('rejects an edit with no segments with the segments keyPath', () => {
    const data = storyEditData();
    data.segments = [];
    const edit = EditSchema.parse(data);
    const findingError = expectFindingCode(
      () =>
        compile(edit, resolveExamplePreset('examples/story-min'), {
          editDir: '/tmp/cutwright-compile-test',
        }),
      'CR-E4601',
    );
    expect(findingError.location?.keyPath).toBe('segments');
  });

  it('rejects a resolved preset without a format section', () => {
    const data = storyEditData();
    const edit = EditSchema.parse(data);
    const resolved = resolveExamplePreset('examples/story-min');
    const brokenPreset = {
      value: { ...resolved.value, format: undefined },
      origin: resolved.origin,
    } as never;
    expectFindingCode(
      () => compile(edit, brokenPreset, { editDir: '/tmp/cutwright-compile-test' }),
      'CR-E4601',
    );
  });

  it('rejects an invalid fps value instead of deriving a broken rate', () => {
    const data = storyEditData();
    const edit = EditSchema.parse(data);
    const resolved = resolveExamplePreset('examples/story-min');
    const presetFormat = resolved.value.format;
    if (presetFormat === undefined) {
      throw new Error('story-min preset must carry a format section');
    }
    const brokenPreset = {
      value: { ...resolved.value, format: { ...presetFormat, fps: 0 } },
      origin: resolved.origin,
    };
    expectFindingCode(
      () => compile(edit, brokenPreset, { editDir: '/tmp/cutwright-compile-test' }),
      'CR-E4601',
    );
  });
});

describe('planned node kinds', () => {
  it('mirrors the real grade node resources in the planned grade entry', () => {
    // The planned entry budgets a not-yet-registered kind; it must
    // match the measured grade node declaration (2048 MB, heavy,
    // one 4K decoder, no GPU) or the executor under-budgets the run.
    const grade = plannedNodeKinds.find((kind) => kind.kind === 'grade');
    expect(grade).toBeDefined();
    if (grade === undefined) {
      throw new Error('planned kinds are missing grade');
    }
    expect(grade.resources).toEqual({ heavy: true, memoryMb: 2048, decoders4k: 1 });
    // The planned entry must call the implemented grade node: compiled
    // grade specs wire `video` in and `graded` out (plus the optional
    // matte), exactly like the real kind in packages/nodes, or a plan
    // built against the real registry rejects every compiled grade.
    expect(grade.inputs).toEqual({ video: 'video' });
    expect(grade.outputs).toEqual({ graded: 'video' });
    expect(grade.optionalInputs).toEqual({ matte: 'matte' });
    // The provisional neighbours carry the picture into and out of
    // those real ports until tighten (P4.04) and base (P4.07) land
    // with their own multi-port shapes. The P3.09 wiring matches a
    // planned kind's input to its predecessor's output by type, so
    // base's `video` input reads grade's `graded` output.
    const tighten = plannedNodeKinds.find((kind) => kind.kind === 'tighten');
    const base = plannedNodeKinds.find((kind) => kind.kind === 'base');
    expect(tighten?.outputs).toEqual({ voice: 'audio', words: 'words', timeline: 'timeline' });
    expect(base?.inputs).toEqual({ video: 'video', camera: 'json' });
    const exampleDir = 'examples/reel-min';
    const edit = loadRepoYaml<ReturnType<typeof EditSchema.parse>>(
      `${exampleDir}/edit.yaml`,
      EditSchema,
    );
    const workspace = loadRepoYaml<ReturnType<typeof WorkspaceSchema.parse>>(
      `${exampleDir}/cutwright.workspace.yaml`,
      WorkspaceSchema,
    );
    const plan = compile(edit, resolveExamplePreset(exampleDir), {
      editDir: exampleEditDir(exampleDir),
      workspace: { paths: workspace.paths },
    });
    const gradeNode = planNode(plan, 'grade');
    expect(gradeNode.inputs).toEqual({ video: `${planNode(plan, 'punch').id}:video` });
    expect(planNode(plan, 'base').inputs).toEqual({
      video: `${gradeNode.id}:graded`,
      camera: `${planNode(plan, 'camera').id}:camera`,
      alpha: `${planNode(plan, 'matte').id}:matte`,
    });
  });

  it('passes the preset numeric grade look through to the grade node params', () => {
    const exampleDir = 'examples/reel-min';
    const edit = loadRepoYaml<ReturnType<typeof EditSchema.parse>>(
      `${exampleDir}/edit.yaml`,
      EditSchema,
    );
    const workspace = loadRepoYaml<ReturnType<typeof WorkspaceSchema.parse>>(
      `${exampleDir}/cutwright.workspace.yaml`,
      WorkspaceSchema,
    );
    const resolved = resolveExamplePreset(exampleDir);
    // Without numeric keys the compiled params carry only the
    // section 3.2 keys, so the grade node's own defaults apply.
    const plainPlan = compile(edit, resolved, {
      editDir: exampleEditDir(exampleDir),
      workspace: { paths: workspace.paths },
    });
    expect(planNode(plainPlan, 'grade').params).toEqual({
      input: 'auto',
      lut: null,
      look: null,
      skinCheck: true,
    });
    // With numeric keys set on the preset, every one of them reaches
    // the grade node under its camelCase param name.
    const gradePreset = resolved.value.grade;
    expect(gradePreset).toBeDefined();
    if (gradePreset === undefined) {
      throw new Error('resolved preset has no grade block');
    }
    gradePreset.saturation = 0.85;
    gradePreset.s_curve_gain = 1.11;
    gradePreset.warm_skin = 0.4;
    gradePreset.exposure_stops = 2.5;
    gradePreset.denoise = 'on';
    gradePreset.skin_luma_min = 0.3;
    gradePreset.skin_luma_max = 0.7;
    gradePreset.skin_region = { x: 0.4, y: 0.38, width: 0.18, height: 0.12 };
    const plan = compile(edit, resolved, {
      editDir: exampleEditDir(exampleDir),
      workspace: { paths: workspace.paths },
    });
    expect(planNode(plan, 'grade').params).toEqual({
      input: 'auto',
      lut: null,
      look: null,
      skinCheck: true,
      saturation: 0.85,
      sCurveGain: 1.11,
      warmSkin: 0.4,
      exposureStops: 2.5,
      denoise: 'on',
      skinLumaMin: 0.3,
      skinLumaMax: 0.7,
      skinRegion: { x: 0.4, y: 0.38, width: 0.18, height: 0.12 },
    });
  });

  it('rejects a lone skin bound that inverts against the grade node default', () => {
    // A preset layer may set only one skin bound; the other inherits
    // the grade node's default (0.15 to 0.75). A lone bound past the
    // opposite default (min 0.9, or max 0.1) passes the preset refine
    // but must fail at compile time, not late at the node params.
    const exampleDir = 'examples/reel-min';
    const edit = loadRepoYaml<ReturnType<typeof EditSchema.parse>>(
      `${exampleDir}/edit.yaml`,
      EditSchema,
    );
    const resolved = resolveExamplePreset(exampleDir);
    const gradePreset = resolved.value.grade;
    expect(gradePreset).toBeDefined();
    if (gradePreset === undefined) {
      throw new Error('resolved preset has no grade block');
    }
    gradePreset.skin_luma_min = 0.9;
    expect(() => compile(edit, resolved, { editDir: exampleEditDir(exampleDir) })).toThrow(
      CutwrightError,
    );
    let caught: unknown = null;
    try {
      compile(edit, resolved, { editDir: exampleEditDir(exampleDir) });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CutwrightError);
    if (caught instanceof CutwrightError) {
      expect(caught.finding.code).toBe('CR-E4601');
      expect(caught.finding.location?.keyPath).toBe('grade.skin_luma_min');
    }
    // The symmetric lone bound (only a max below the default min)
    // fails the same way, naming its own key.
    gradePreset.skin_luma_min = undefined;
    gradePreset.skin_luma_max = 0.1;
    let maxCaught: unknown = null;
    try {
      compile(edit, resolved, { editDir: exampleEditDir(exampleDir) });
    } catch (error) {
      maxCaught = error;
    }
    expect(maxCaught).toBeInstanceOf(CutwrightError);
    if (maxCaught instanceof CutwrightError) {
      expect(maxCaught.finding.code).toBe('CR-E4601');
      expect(maxCaught.finding.location?.keyPath).toBe('grade.skin_luma_max');
    }
    // A lone bound inside the default range still compiles and passes
    // through as the only skin param, leaving the node default for
    // the other side.
    gradePreset.skin_luma_min = 0.2;
    gradePreset.skin_luma_max = undefined;
    const plan = compile(edit, resolved, { editDir: exampleEditDir(exampleDir) });
    expect(planNode(plan, 'grade').params).toMatchObject({ skinLumaMin: 0.2 });
    expect(planNode(plan, 'grade').params).not.toHaveProperty('skinLumaMax');
  });

  it('resolves a relative preset grade LUT against the edit folder', () => {
    // The preset lut path has no preset-dir base in CompileOptions, so
    // it resolves like every other edit path: relative to the edit
    // folder, absolute values unchanged. The node params must never
    // carry a path the bridge would read against its own cwd.
    const exampleDir = 'examples/reel-min';
    const edit = loadRepoYaml<ReturnType<typeof EditSchema.parse>>(
      `${exampleDir}/edit.yaml`,
      EditSchema,
    );
    const resolved = resolveExamplePreset(exampleDir);
    const gradePreset = resolved.value.grade;
    expect(gradePreset).toBeDefined();
    if (gradePreset === undefined) {
      throw new Error('resolved preset has no grade block');
    }
    gradePreset.lut = 'looks/base.cube';
    const plan = compile(edit, resolved, { editDir: exampleEditDir(exampleDir) });
    expect(planNode(plan, 'grade').params).toMatchObject({
      lut: join(exampleEditDir(exampleDir), 'looks/base.cube'),
    });
    gradePreset.lut = '/absolute/looks/base.cube';
    const absolutePlan = compile(edit, resolved, { editDir: exampleEditDir(exampleDir) });
    expect(planNode(absolutePlan, 'grade').params).toMatchObject({
      lut: '/absolute/looks/base.cube',
    });
  });

  it('registers every architecture section 5 kind as planned and stops run with CR-E4401', async () => {
    const expectedKinds = [
      'ingest',
      'proxy',
      'transcribe',
      'align',
      'match-takes',
      'picks',
      'cut-plan',
      'cut-reel',
      'punch',
      'voice-clean',
      'voice-enhance',
      'tighten',
      'grade',
      'finish',
      'base',
      'matte',
      'head-track',
      'camera',
      'reframe',
      'captions',
      'overlay',
      'cues',
      'compose-layers',
      'render-layer',
      'composite',
      'music',
      'sfx',
      'mix',
      'loudness',
      'encode',
      'audio-chain',
      'encode-final',
      'chapters',
      'thumbnail',
      'export-qa',
      'cue-qa',
      'stills',
      'contact-sheet',
      'cover',
      'review-pack',
    ];
    expect(plannedNodeKinds.map((kind) => kind.kind)).toEqual(expectedKinds);
    expect(plannedNodeKinds.map((kind) => kind.version)).toEqual(expectedKinds.map(() => '0'));
    expect(plannedRegistry.size).toBe(expectedKinds.length);

    // Rebuilding the registry from the planned kinds must not collide:
    // the compiler registers each kind exactly once.
    const registryCopy = new NodeKindRegistry(plannedNodeKinds);
    expect(registryCopy.list().map((kind) => kind.kind)).toEqual([...expectedKinds].sort());

    // Executing a planned kind stops the run: the executor's first act
    // on a kind is to refuse with CR-E4401 naming the missing kind, so
    // `run` can never silently skip unimplemented work.
    const ingest = plannedNodeKinds.find((kind) => kind.kind === 'ingest');
    expect(ingest).toBeDefined();
    if (ingest === undefined) {
      throw new Error('planned kinds are missing ingest');
    }
    await expect(
      ingest.execute({
        params: {},
        inputs: {},
        tmpDir: '/tmp/cutwright-compile-test/tmp',
        outDir: '/tmp/cutwright-compile-test/out',
        rate: { num: 30, den: 1 },
        log: {
          debug: () => undefined,
          info: () => undefined,
          warn: () => undefined,
          error: () => undefined,
        },
        signal: new AbortController().signal,
        findings: { add: () => undefined },
        locks: {
          acquireHeavy: () => Promise.reject(new Error('planned kinds never take locks')),
          acquireGpu: () => Promise.reject(new Error('planned kinds never take locks')),
          acquireRunLock: () => Promise.reject(new Error('planned kinds never take locks')),
        },
      }),
    ).rejects.toMatchObject({
      finding: { code: 'CR-E4401' },
    });
    await expect(
      ingest.execute({
        params: {},
        inputs: {},
        tmpDir: '/tmp/cutwright-compile-test/tmp',
        outDir: '/tmp/cutwright-compile-test/out',
        rate: { num: 30, den: 1 },
        log: {
          debug: () => undefined,
          info: () => undefined,
          warn: () => undefined,
          error: () => undefined,
        },
        signal: new AbortController().signal,
        findings: { add: () => undefined },
        locks: {
          acquireHeavy: () => Promise.reject(new Error('planned kinds never take locks')),
          acquireGpu: () => Promise.reject(new Error('planned kinds never take locks')),
          acquireRunLock: () => Promise.reject(new Error('planned kinds never take locks')),
        },
      }),
    ).rejects.toThrow(/ingest/);
  });

  it('reports the missing kind name in the CR-E4401 message and data', async () => {
    const matte = plannedNodeKinds.find((kind) => kind.kind === 'matte');
    if (matte === undefined) {
      throw new Error('planned kinds are missing matte');
    }
    let caughtError: unknown = null;
    try {
      await matte.execute({
        params: {},
        inputs: {},
        tmpDir: '/tmp/cutwright-compile-test/tmp',
        outDir: '/tmp/cutwright-compile-test/out',
        rate: { num: 30, den: 1 },
        log: {
          debug: () => undefined,
          info: () => undefined,
          warn: () => undefined,
          error: () => undefined,
        },
        signal: new AbortController().signal,
        findings: { add: () => undefined },
        locks: {
          acquireHeavy: () => Promise.reject(new Error('planned kinds never take locks')),
          acquireGpu: () => Promise.reject(new Error('planned kinds never take locks')),
          acquireRunLock: () => Promise.reject(new Error('planned kinds never take locks')),
        },
      });
    } catch (error) {
      caughtError = error;
    }
    expect(caughtError).toBeInstanceOf(CutwrightError);
    if (!(caughtError instanceof CutwrightError)) {
      throw new Error('expected a CutwrightError');
    }
    expect(caughtError.finding.code).toBe('CR-E4401');
    expect(caughtError.finding.message).toContain('matte');
    expect(caughtError.finding.data?.kind).toBe('matte');
  });
});

describe('compile graph shapes', () => {
  it('keeps story and reel shapes in the declared lists', () => {
    expect(compileStoryShape.map((node) => node.kind)).not.toContain('proxy');
    expect(
      compileStoryShape.map((node) => node.id).filter((id) => id.startsWith('ingest')),
    ).toEqual(['ingest:source-A']);
    // The story shape omits the reel-only kinds; the reel shape adds
    // them at their architecture positions.
    const storyKinds: readonly string[] = compileStoryShape.map((node) => node.kind);
    expect(storyKinds).not.toContain('matte');
    expect(storyKinds).not.toContain('head-track');
    const reelKinds: readonly string[] = compileReelShape.map((node) => node.kind);
    expect(reelKinds).toContain('matte');
    expect(reelKinds).toContain('head-track');
    expect(reelKinds.indexOf('matte')).toBe(reelKinds.indexOf('base') + 1);
  });

  it('declares the complete reel pipeline and its own P6 finish (P6.09)', () => {
    // The reel graph is an explicit table (compile/reel.ts), so every
    // architecture section 5 node appears at its wired position and
    // the story finish kinds never leak in: reels end with the P6
    // mix, loudness and export encode tail.
    expect(compileReelShape.map((node) => node.kind)).toEqual([
      'ingest',
      'transcribe',
      'align',
      'match-takes',
      'picks',
      'cut-plan',
      'cut-reel',
      'punch',
      'voice-clean',
      'voice-enhance',
      'tighten',
      'grade',
      'finish',
      'base',
      'matte',
      'head-track',
      'camera',
      'reframe',
      'captions',
      'overlay',
      'cues',
      'compose-layers',
      'render-layer',
      'composite',
      'music',
      'sfx',
      'mix',
      'loudness',
      'encode',
      'export-qa',
      'cue-qa',
      'stills',
      'contact-sheet',
      'cover',
      'review-pack',
    ]);
    expect(compileReelShape.map((node) => node.kind)).not.toContain('audio-chain');
    expect(compileReelShape.map((node) => node.kind)).not.toContain('encode-final');
    // The reel-only takes gate and matte chain sit where architecture
    // section 5 puts them: between alignment and the cut plan, and
    // between the base and the camera.
    const reelKinds = compileReelShape.map((node) => node.kind);
    expect(reelKinds.indexOf('match-takes')).toBe(reelKinds.indexOf('align') + 1);
    expect(reelKinds.indexOf('picks')).toBe(reelKinds.indexOf('match-takes') + 1);
    expect(reelKinds.indexOf('matte')).toBe(reelKinds.indexOf('base') + 1);
    expect(reelKinds.indexOf('head-track')).toBe(reelKinds.indexOf('matte') + 1);
    expect(reelKinds.indexOf('camera')).toBe(reelKinds.indexOf('head-track') + 1);
  });

  it('summarizes heavy steps and declared memory for a reel plan (P6.09)', () => {
    const plan = compileExample('examples/reel-min');
    const summary = summarizePlan(plan, plannedRegistry);
    expect(summary.nodeCount).toBe(plan.nodes.length);
    const heavyKinds = summary.heavySteps.map((step) => step.kind);
    for (const kind of [
      'cut-reel',
      'grade',
      'matte',
      'head-track',
      'composite',
      'mix',
      'loudness',
      'encode',
    ]) {
      expect(heavyKinds).toContain(kind);
    }
    // Light kinds stay out of the heavy step list; every heavy step
    // carries the guard declaration its planned kind publishes.
    expect(heavyKinds).not.toContain('cues');
    expect(heavyKinds).not.toContain('stills');
    const expectedMemoryMb = Math.max(
      0,
      ...plan.nodes.map((node) => plannedRegistry.get(node.kind)?.resources.memoryMb ?? 0),
    );
    expect(summary.estimatedMemoryMb).toBe(expectedMemoryMb);
    expect(summary.estimatedMemoryMb).toBeGreaterThan(0);
    const compositeStep = summary.heavySteps.find((step) => step.kind === 'composite');
    expect(compositeStep).toMatchObject({ nodeId: 'composite', memoryMb: 2048 });
  });

  it('summarizes a plan without throwing for kinds the registry does not know', () => {
    const plan = compileExample('examples/reel-min');
    const registry = new NodeKindRegistry([]);
    expect(summarizePlan(plan, registry)).toEqual({
      nodeCount: plan.nodes.length,
      heavySteps: [],
      estimatedMemoryMb: 0,
      estimatedTimeSeconds: null,
    });
  });

  it('does not mutate the edit or the resolved preset', () => {
    const edit = loadRepoYaml<ReturnType<typeof EditSchema.parse>>(
      'examples/reel-min/edit.yaml',
      EditSchema,
    );
    const preset = resolveExamplePreset('examples/reel-min');
    const editSnapshot = JSON.stringify(edit);
    const presetSnapshot = JSON.stringify(preset.value);
    compile(edit, preset, { editDir: exampleEditDir('examples/reel-min') });
    expect(JSON.stringify(edit)).toBe(editSnapshot);
    expect(JSON.stringify(preset.value)).toBe(presetSnapshot);
  });

  it('is deterministic: two compiles of one example are identical', () => {
    expect(compileExample('examples/story-min')).toEqual(compileExample('examples/story-min'));
  });

  it('carries preset values into node params', () => {
    const plan = compileExample('examples/reel-min');
    expect(planNode(plan, 'transcribe:source-A').params).toEqual({ engine: 'local' });
    expect(planNode(plan, 'matte').params).toMatchObject({
      engine: 'mattehq',
      erodePx: 2,
      featherPx: 1.5,
    });
    // The reel tail carries the preset master into loudness and the
    // resolved final render profile into encode (audit #5b M4); the
    // story finish values are pinned on the story compile below.
    expect(planNode(plan, 'loudness').params).toMatchObject({
      master: { lufs: -14, truePeakDb: -1.5, limiter: 0.89 },
    });
    expect(planNode(plan, 'encode').params).toMatchObject({
      profile: 'final',
      width: 1080,
      height: 1920,
      encodePreset: 'slow',
      format: 'reel',
      exports: ['reel'],
      slug: 'reel-min',
    });
  });
});

describe('compile declared shape choices', () => {
  it('adds the matte chain to a story whose preset enables the matte', () => {
    const edit = EditSchema.parse(storyEditData());
    const resolved = resolveExamplePreset('examples/story-min');
    const mattePreset = resolved.value.matte;
    if (mattePreset === undefined) {
      throw new Error('story-min preset must carry a matte section');
    }
    const preset = {
      ...resolved,
      value: { ...resolved.value, matte: { ...mattePreset, enabled: true } },
    };
    const plan = compile(edit, preset, { editDir: '/tmp/cutwright-compile-test' });
    const nodeIds = plan.nodes.map((node) => node.id);
    expect(nodeIds).toContain('matte');
    // Real matte ports: punch picture in, alpha out to the base split
    // grade and the compositor; the head track reads the punch picture
    // independently.
    expect(plan.edges).toContainEqual(['punch', 'matte']);
    expect(plan.edges).toContainEqual(['matte', 'base']);
    expect(plan.edges).toContainEqual(['head-track', 'camera']);
  });

  it('adds the takes gate to a story with explicit takes and a choices file', () => {
    const data = storyEditData();
    data.takes = { from: [{ line: 1, source: 'A' }] };
    data.choices = 'custom/my-choices.json';
    const edit = EditSchema.parse(data);
    const plan = compile(edit, resolveExamplePreset('examples/story-min'), {
      editDir: '/tmp/cutwright-compile-test',
    });
    const nodeIds = plan.nodes.map((node) => node.id);
    expect(nodeIds).toContain('match-takes');
    expect(plan.edges).toContainEqual(['align:source-A', 'match-takes']);
    expect(plan.edges).toContainEqual(['match-takes', 'picks']);
    expect(planNode(plan, 'picks').params).toMatchObject({
      choicesPath: join('/tmp/cutwright-compile-test', 'custom/my-choices.json'),
    });
  });

  it('plans the head track without a matte for camera and reframe when matte is off', () => {
    const edit = loadRepoYaml<ReturnType<typeof EditSchema.parse>>(
      'examples/reel-min/edit.yaml',
      EditSchema,
    );
    const resolved = resolveExamplePreset('examples/reel-min');
    const mattePreset = resolved.value.matte;
    if (mattePreset === undefined) {
      throw new Error('reel-min preset must carry a matte section');
    }
    const preset = {
      ...resolved,
      value: { ...resolved.value, matte: { ...mattePreset, enabled: false } },
    };
    const plan = compile(edit, preset, { editDir: exampleEditDir('examples/reel-min') });
    const nodeKinds: readonly string[] = plan.nodes.map((node) => node.kind);
    expect(nodeKinds).not.toContain('matte');
    expect(nodeKinds).toContain('head-track');
    // The head track reads the punch picture, so camera and reframe
    // depend on it without the removed matte in their ancestry.
    expect(plan.edges).toContainEqual(['punch', 'head-track']);
    expect(plan.edges).toContainEqual(['head-track', 'camera']);
    expect(plan.edges).toContainEqual(['tighten', 'camera']);
    expect(plan.edges).toContainEqual(['head-track', 'reframe']);
    for (const consumer of ['camera', 'reframe'] as const) {
      const ancestors = ancestorKinds(plan, consumer);
      expect(ancestors).toContain('head-track');
      expect(ancestors).not.toContain('matte');
    }
  });

  it('keeps the matte ahead of the head track for the matte-head engine', () => {
    const edit = loadRepoYaml<ReturnType<typeof EditSchema.parse>>(
      'examples/reel-min/edit.yaml',
      EditSchema,
    );
    const resolved = resolveExamplePreset('examples/reel-min');
    const preset = {
      ...resolved,
      value: {
        ...resolved.value,
        nodes: {
          ...resolved.value.nodes,
          'head-track': {
            engine: 'matte-head',
            sample_every: 3,
            smoothing_window: 7,
          },
        },
      },
    };
    const plan = compile(edit, preset, { editDir: exampleEditDir('examples/reel-min') });
    expect(planNode(plan, 'head-track').params).toEqual({
      engine: 'matte-head',
      sampleEvery: 3,
      smoothingWindow: 7,
    });
    expect(plan.edges).toContainEqual(['punch', 'matte']);
    expect(plan.edges).toContainEqual(['matte', 'base']);
    expect(plan.edges).toContainEqual(['head-track', 'camera']);
  });

  it('wires the story audio chain and final encode with preset values', () => {
    const plan = compileExample('examples/story-min');
    const nodeIds = plan.nodes.map((node) => node.id);
    expect(nodeIds.indexOf('audio-chain')).toBe(nodeIds.indexOf('sfx') + 1);
    expect(nodeIds.indexOf('encode-final')).toBe(nodeIds.indexOf('audio-chain') + 1);
    expect(plan.edges).toContainEqual(['audio-chain', 'encode-final']);
    expect(plan.edges).toContainEqual(['encode-final', 'export-qa']);
    // The base story preset defaults to the hyperframes caption block
    // (task P3.08 review, finding 2): the compiler emits libass params
    // only when run wiring passes a fonts directory, so a compiled
    // story never reaches encode-final without its burn-in inputs.
    expect(planNode(plan, 'captions').params).toMatchObject({ engine: 'hyperframes' });
    expect(planNode(plan, 'encode-final').params).toMatchObject({
      profile: 'story',
      width: 1080,
      height: 1920,
      captionsEngine: 'hyperframes',
      rate: { num: 30, den: 1 },
    });
    // The compiler emits the declared camera shots as a blueprint
    // (task P3.08 fix round, finding 3): L01 declares shots at source
    // frames 0 and 54 (1.8 s), L02 at 132. The audio-chain node
    // recomputes timeline spans from the measured cut-plan timeline
    // when run wiring wires it; tiling the declared spans here would
    // refuse at runtime whenever measured edges move.
    expect(planNode(plan, 'audio-chain').params).toMatchObject({
      rate: { num: 30, den: 1 },
      fadeInSeconds: 0.02,
      fadeOutSeconds: 0.04,
      declaredShots: [
        { segmentId: 'L01', startFrame: 0 },
        { segmentId: 'L01', startFrame: 54 },
        { segmentId: 'L02', startFrame: 132 },
      ],
    });
    expect(planNode(plan, 'audio-chain').params).not.toHaveProperty('shots');
  });

  it('emits resolved source paths on the compiled cut-plan segments', () => {
    const plan = compileExample('examples/story-min');
    expect(planNode(plan, 'cut-plan').params).toMatchObject({
      segments: [
        {
          id: 'L01',
          sourcePath: join(exampleEditDir('examples/story-min'), 'footage/story-min.mov'),
        },
        {
          id: 'L02',
          sourcePath: join(exampleEditDir('examples/story-min'), 'footage/story-min.mov'),
        },
      ],
    });
  });

  it('refuses a libass story compile without a fonts directory', () => {
    const edit = EditSchema.parse(storyEditData());
    const resolved = resolveExamplePreset('examples/story-min');
    const captionsPreset = resolved.value.captions;
    if (captionsPreset === undefined) {
      throw new Error('story-min preset must carry a captions section');
    }
    const preset = {
      ...resolved,
      value: libassPresetValue(resolved, captionsPreset),
    };
    const findingError = expectFindingCode(
      () => compile(edit, preset, { editDir: '/tmp/cutwright-compile-test' }),
      'CR-E4601',
    );
    expect(findingError.location?.keyPath).toBe('captions.engine');
  });

  it('carries the fonts directory into libass encode-final params', () => {
    const edit = EditSchema.parse(storyEditData());
    const resolved = resolveExamplePreset('examples/story-min');
    const captionsPreset = resolved.value.captions;
    if (captionsPreset === undefined) {
      throw new Error('story-min preset must carry a captions section');
    }
    const preset = {
      ...resolved,
      value: libassPresetValue(resolved, captionsPreset),
    };
    const plan = compile(edit, preset, {
      editDir: '/tmp/cutwright-compile-test',
      fontsDir: '/opt/cutwright/assets/fonts',
    });
    expect(planNode(plan, 'encode-final').params).toMatchObject({
      captionsEngine: 'libass',
      fontsDir: '/opt/cutwright/assets/fonts',
    });
  });

  it('plans a libass story without the HyperFrames compose chain', () => {
    // The libass burn is the only caption path that exists today
    // (encode-final burns the ASS script), so a libass story must not
    // plan the planned compose kinds that would stop the run with
    // CR-E4401 before the audio chain (task P3.08 review round 2,
    // finding 5). The hyperframes story keeps the chain (pinned by
    // the story-min node list above).
    const edit = EditSchema.parse(storyEditData());
    const resolved = resolveExamplePreset('examples/story-min');
    const captionsPreset = resolved.value.captions;
    if (captionsPreset === undefined) {
      throw new Error('story-min preset must carry a captions section');
    }
    const preset = {
      ...resolved,
      value: libassPresetValue(resolved, captionsPreset),
    };
    const plan = compile(edit, preset, {
      editDir: '/tmp/cutwright-compile-test',
      fontsDir: '/opt/cutwright/assets/fonts',
    });
    const nodeIds = plan.nodes.map((node) => node.id);
    expect(nodeIds).not.toContain('compose-layers');
    expect(nodeIds).not.toContain('render-layer');
    expect(nodeIds).not.toContain('composite');
    expect(nodeIds).toContain('captions');
    expect(nodeIds).toContain('cues');
    expect(nodeIds).toContain('audio-chain');
    expect(nodeIds).toContain('encode-final');
    expect(plan.nodes.map((node) => node.kind)).not.toContain('music');
    expect(plan.edges).toContainEqual(['sfx', 'audio-chain']);
  });

  it('refuses a libass story compile with a blank fonts directory', () => {
    const edit = EditSchema.parse(storyEditData());
    const resolved = resolveExamplePreset('examples/story-min');
    const captionsPreset = resolved.value.captions;
    if (captionsPreset === undefined) {
      throw new Error('story-min preset must carry a captions section');
    }
    const preset = {
      ...resolved,
      value: libassPresetValue(resolved, captionsPreset),
    };
    // An empty or blank fontsDir is missing, not a folder: the node
    // schema refuses min(1) strings, so the compiler must refuse here
    // instead of emitting params the node would reject (finding 5).
    for (const fontsDir of ['', '   ']) {
      const findingError = expectFindingCode(
        () =>
          compile(edit, preset, {
            editDir: '/tmp/cutwright-compile-test',
            fontsDir,
          }),
        'CR-E4601',
      );
      expect(findingError.location?.keyPath).toBe('captions.engine');
    }
  });

  it('refuses story master values the audio-chain node schema would reject', () => {
    // The preset master fields are unbounded numbers, but the node
    // schema bounds LUFS to -70..-5, true peak to -9..0 and the limiter
    // to 0.0625..1: compile must refuse here (task P3.08 review,
    // finding 5) instead of emitting params that fail after the
    // upstream work.
    const edit = EditSchema.parse(storyEditData());
    const resolved = resolveExamplePreset('examples/story-min');
    const sound = resolved.value.sound;
    const master = sound?.master;
    if (sound === undefined || master === undefined) {
      throw new Error('story-min preset must carry a sound.master section');
    }
    const cases: readonly { patch: Partial<typeof master>; keyPath: string }[] = [
      { patch: { lufs: -3 }, keyPath: 'sound.master.lufs' },
      { patch: { lufs: -71 }, keyPath: 'sound.master.lufs' },
      { patch: { true_peak: 0.5 }, keyPath: 'sound.master.true_peak' },
      { patch: { true_peak: -10 }, keyPath: 'sound.master.true_peak' },
      { patch: { limiter: 1.5 }, keyPath: 'sound.master.limiter' },
      { patch: { limiter: 0.01 }, keyPath: 'sound.master.limiter' },
    ];
    for (const { patch, keyPath } of cases) {
      const preset = {
        ...resolved,
        value: {
          ...resolved.value,
          sound: { ...sound, master: { ...master, ...patch } },
        },
      };
      const findingError = expectFindingCode(
        () => compile(edit, preset, { editDir: '/tmp/cutwright-compile-test' }),
        'CR-E4601',
      );
      expect(findingError.location?.keyPath).toBe(keyPath);
    }
    // The inclusive bounds themselves compile.
    const atBounds = {
      ...resolved,
      value: {
        ...resolved.value,
        sound: {
          ...sound,
          master: { lufs: -70, true_peak: -9, limiter: 0.0625 },
        },
      },
    };
    expect(() => compile(edit, atBounds, { editDir: '/tmp/cutwright-compile-test' })).not.toThrow();
    // The high inclusive bounds compile too (task P3.08 fix round,
    // finding 8): the node schema accepts -5 LUFS, 0 dBTP and a
    // limiter of 1, so compile must not refuse them either.
    const atHighBounds = {
      ...resolved,
      value: {
        ...resolved.value,
        sound: {
          ...sound,
          master: { lufs: -5, true_peak: 0, limiter: 1 },
        },
      },
    };
    expect(() =>
      compile(edit, atHighBounds, { editDir: '/tmp/cutwright-compile-test' }),
    ).not.toThrow();
  });

  it('refuses a declared shot span too short for the audio fades', () => {
    // A one-frame span (0.033 s at 30 fps) cannot hold the 0.02 s fade
    // in plus the 0.04 s fade out: the node would refuse it in
    // resolveShots after the upstream work, so compile refuses it at
    // the shot that starts the span (task P3.08 review, finding 5).
    const data = storyEditData();
    data.segments = [
      {
        id: 'L01',
        source: 'A',
        in: 0,
        out: 3.6,
        shots: [{ at: 0 }, { at: 1.0 }, { at: 1.03 }],
      },
    ];
    const edit = EditSchema.parse(data);
    const resolved = resolveExamplePreset('examples/story-min');
    const findingError = expectFindingCode(
      () => compile(edit, resolved, { editDir: '/tmp/cutwright-compile-test' }),
      'CR-E4601',
    );
    expect(findingError.location?.keyPath).toBe('segments[0].shots[1].at');
  });

  it('refuses camera shots that are not in source-time order', () => {
    const data = storyEditData();
    data.segments = [
      {
        id: 'L01',
        source: 'A',
        in: 0,
        out: 3.6,
        shots: [{ at: 2.0 }, { at: 1.0 }],
      },
    ];
    const edit = EditSchema.parse(data);
    const resolved = resolveExamplePreset('examples/story-min');
    const findingError = expectFindingCode(
      () => compile(edit, resolved, { editDir: '/tmp/cutwright-compile-test' }),
      'CR-E4601',
    );
    expect(findingError.location?.keyPath).toBe('segments[0].shots[1].at');
  });

  it('refuses camera shots that compile to the same frame', () => {
    const data = storyEditData();
    data.segments = [
      {
        id: 'L01',
        source: 'A',
        in: 0,
        out: 3.6,
        // At 30 fps both 1.01 s and 1.02 s ceil to frame 31, so the
        // second shot would start a zero-length audio span: the
        // compiler refuses instead of emitting a duplicate boundary
        // the audio chain only rejects at run time (finding 4).
        shots: [{ at: 1.01 }, { at: 1.02 }],
      },
    ];
    const edit = EditSchema.parse(data);
    const resolved = resolveExamplePreset('examples/story-min');
    const findingError = expectFindingCode(
      () => compile(edit, resolved, { editDir: '/tmp/cutwright-compile-test' }),
      'CR-E4601',
    );
    expect(findingError.location?.keyPath).toBe('segments[0].shots[1].at');
  });

  it('refuses segments from a second source at compile time (finding 6)', () => {
    // The captions words port is wired from the first source only, so
    // a segment from source B would lose its words after transcription
    // already ran. Compile refuses where lint sees it.
    const data = storyEditData();
    data.sources = [
      { id: 'A', path: 'footage/a.mov' },
      { id: 'B', path: 'footage/b.mov' },
    ];
    data.segments = [
      { id: 'L01', source: 'A', in: 0, out: 1 },
      { id: 'L02', source: 'B', in: 0, out: 1 },
    ];
    const edit = EditSchema.parse(data);
    const findingError = expectFindingCode(
      () =>
        compile(edit, resolveExamplePreset('examples/story-min'), {
          editDir: '/tmp/cutwright-compile-test',
        }),
      'CR-E4601',
    );
    expect(findingError.data).toMatchObject({
      segmentId: 'L02',
      sourceId: 'B',
      wordsSourceId: 'A',
      reason: 'words-source-mismatch',
    });
  });

  it('refuses a beyond-base camera anchor while the base preset anchor still compiles (finding 7)', () => {
    const edit = EditSchema.parse(storyEditData());
    const resolved = resolveExamplePreset('examples/story-min');
    // The base preset's own anchor compiles (and `run` warns CR-W4309
    // under it); the camera work lands with the head-track node.
    expect(() => compile(edit, resolved, { editDir: '/tmp/cutwright-compile-test' })).not.toThrow();
    const cameraPreset = resolved.value.camera;
    if (cameraPreset === undefined) {
      throw new Error('story-min preset must carry a camera section');
    }
    const preset = {
      ...resolved,
      value: { ...resolved.value, camera: { ...cameraPreset, anchor: 'head' } },
      origin: { ...resolved.origin, 'camera.anchor': 'demo/story' },
    };
    const findingError = expectFindingCode(
      () => compile(edit, preset, { editDir: '/tmp/cutwright-compile-test' }),
      'CR-E4601',
    );
    expect(findingError.location?.keyPath).toBe('camera.anchor');
    expect(findingError.data).toMatchObject({ reason: 'camera-anchor-not-centre' });
  });

  it('refuses beyond-base camera layouts while the anchor stays centre (round 3, finding 3)', () => {
    // The layouts branch of the punch params builder had no test: a dead
    // origin-prefix check would pass CI. The anchor stays `centre` so only
    // the layouts refusal can fire, and the origin key is a leaf below
    // `camera.layouts.` exactly as preset resolution records it.
    const edit = EditSchema.parse(storyEditData());
    const resolved = resolveExamplePreset('examples/story-min');
    const cameraPreset = resolved.value.camera;
    if (cameraPreset === undefined) {
      throw new Error('story-min preset must carry a camera section');
    }
    const preset = {
      ...resolved,
      value: {
        ...resolved.value,
        camera: { ...cameraPreset, anchor: 'centre', layouts: { F: { zoom: 1.2 }, S: {} } },
      },
      origin: { ...resolved.origin, 'camera.layouts.F.zoom': 'demo2/story' },
    };
    const findingError = expectFindingCode(
      () => compile(edit, preset, { editDir: '/tmp/cutwright-compile-test' }),
      'CR-E4601',
    );
    expect(findingError.location?.keyPath).toBe('camera.layouts');
    expect(findingError.data).toMatchObject({
      layouts: ['F', 'S'],
      reason: 'camera-layouts-unsupported',
    });
  });

  it('compiles a beyond-base centre camera anchor (round 3, finding 3)', () => {
    // `centre` is the anchor compiled punch honours, so setting it beyond
    // the base (whose own anchor is `head`) must compile, with the base
    // empty layouts still in place.
    const edit = EditSchema.parse(storyEditData());
    const resolved = resolveExamplePreset('examples/story-min');
    const cameraPreset = resolved.value.camera;
    if (cameraPreset === undefined) {
      throw new Error('story-min preset must carry a camera section');
    }
    const preset = {
      ...resolved,
      value: { ...resolved.value, camera: { ...cameraPreset, anchor: 'centre' } },
      origin: { ...resolved.origin, 'camera.anchor': 'demo2/story' },
    };
    const plan = compile(edit, preset, { editDir: '/tmp/cutwright-compile-test' });
    expect(plan.nodes.map((node) => node.id)).toContain('punch');
  });

  it('refuses caption overrides naming an unknown segment (finding 9)', () => {
    const data = storyEditData();
    data.captions = { overrides: { L99: [[2, 'typo caption']] } };
    const edit = EditSchema.parse(data);
    const findingError = expectFindingCode(
      () =>
        compile(edit, resolveExamplePreset('examples/story-min'), {
          editDir: '/tmp/cutwright-compile-test',
        }),
      'CR-E4601',
    );
    expect(findingError.location?.keyPath).toBe('captions.overrides');
    expect(findingError.data).toMatchObject({
      unknownSegmentIds: ['L99'],
      reason: 'caption-override-unknown-segment',
    });
  });

  it('refuses an export profile the final encode does not implement', () => {
    const edit = EditSchema.parse(storyEditData());
    const resolved = resolveExamplePreset('examples/story-min');
    const presetFormat = resolved.value.format;
    if (presetFormat === undefined) {
      throw new Error('story-min preset must carry a format section');
    }
    const preset = {
      ...resolved,
      value: { ...resolved.value, format: { ...presetFormat, export: 'feed45' } },
    };
    const findingError = expectFindingCode(
      () => compile(edit, preset, { editDir: '/tmp/cutwright-compile-test' }),
      'CR-E4601',
    );
    expect(findingError.location?.keyPath).toBe('format.export');
  });

  it('accepts the youtube export profile the base YouTube preset ships (P14.01)', () => {
    // Resolve the shipped base preset itself, not a mutated story
    // preset: the regression was that presets/base/youtube.yaml sets
    // format.export: youtube while compile and the final encode only
    // accepted story and reel, so no YouTube edit could compile.
    const data = storyEditData();
    data.kind = 'youtube';
    data.chapters = [
      { title: 'Intro', at: 0 },
      { title: 'Middle', at: 60 },
    ];
    const edit = EditSchema.parse(data);
    const resolved = resolvePreset([
      {
        name: 'base/youtube',
        data: loadRepoYaml('presets/base/youtube.yaml', PresetSchema),
      },
      // Compile requires a creator identity, which a creator layer
      // supplies over the base preset (the base has none on purpose).
      {
        name: 'demo/youtube',
        data: PresetSchema.parse({
          version: 1,
          extends: 'base/youtube',
          creator: { id: 'demo' },
        }),
      },
    ]);
    const plan = compile(edit, resolved, { editDir: '/tmp/cutwright-compile-test' });
    expect(planNode(plan, 'encode-final').params).toMatchObject({
      profile: 'youtube',
      width: 1920,
      height: 1080,
    });
  });

  it('drops the align node from a story whose preset turns alignment off', () => {
    const edit = EditSchema.parse(storyEditData());
    const resolved = resolveExamplePreset('examples/story-min');
    const transcribePreset = resolved.value.transcribe;
    if (transcribePreset === undefined) {
      throw new Error('story-min preset must carry a transcribe section');
    }
    const preset = {
      ...resolved,
      value: {
        ...resolved.value,
        transcribe: { ...transcribePreset, align: false },
      },
    };
    const plan = compile(edit, preset, { editDir: '/tmp/cutwright-compile-test' });
    const nodeIds = plan.nodes.map((node) => node.id);
    expect(nodeIds).not.toContain('align:source-A');
    expect(nodeIds).toContain('cut-plan');
    // With alignment off, transcription feeds the captions words port
    // directly (task P3.09 wiring).
    expect(planNode(plan, 'captions').inputs.words).toBe('transcribe:source-A:transcript');
  });

  it('runs voice-clean on the cut audio after cut-reel and drops voice-enhance by default (P8.11)', () => {
    // Task P8.11: both voice tools work on the cut audio after picks,
    // never on raw takes, and voice-enhance is off unless the preset
    // turns it on. The story-min preset names no enhancement engine,
    // so the compiled story carries voice-clean only, placed after
    // cut-reel on the picture chain (its input is the punched cut,
    // whose audio is the cut audio).
    const edit = EditSchema.parse(storyEditData());
    const plan = compile(edit, resolveExamplePreset('examples/story-min'), {
      editDir: '/tmp/cutwright-compile-test',
    });
    const nodeIds = plan.nodes.map((node) => node.id);
    expect(nodeIds).toContain('voice-clean');
    expect(nodeIds).not.toContain('voice-enhance');
    expect(nodeIds.indexOf('voice-clean')).toBeGreaterThan(nodeIds.indexOf('cut-reel'));
    expect(plan.edges).toContainEqual(['punch', 'tighten']);
    expect(plan.edges).toContainEqual(['tighten', 'voice-clean']);
    expect(planNode(plan, 'voice-clean').inputs).toEqual({ audio: 'tighten:voice' });
  });

  it('adds voice-enhance after voice-clean when the preset names an enhancement engine (P8.11)', () => {
    // Turning enhancement on is a preset engine choice (task P8.01
    // `nodes` key): naming `mossformer2` for voice-enhance adds the
    // node right after voice-clean, still on the cut audio after
    // cut-reel, and the chosen engine reaches its params.
    const edit = EditSchema.parse(storyEditData());
    const resolved = resolveExamplePreset('examples/story-min');
    const preset = {
      ...resolved,
      value: {
        ...resolved.value,
        nodes: { 'voice-enhance': { engine: 'mossformer2' } },
      },
    };
    const plan = compile(edit, preset, { editDir: '/tmp/cutwright-compile-test' });
    const nodeIds = plan.nodes.map((node) => node.id);
    expect(nodeIds).toContain('voice-clean');
    expect(nodeIds).toContain('voice-enhance');
    expect(nodeIds.indexOf('voice-clean')).toBeGreaterThan(nodeIds.indexOf('cut-reel'));
    expect(nodeIds.indexOf('voice-enhance')).toBe(nodeIds.indexOf('voice-clean') + 1);
    expect(plan.edges).toContainEqual(['voice-clean', 'voice-enhance']);
    expect(planNode(plan, 'voice-enhance').inputs).toEqual({ audio: 'voice-clean:cleaned' });
    // The engine maps to the ClearVoice model the node's strict
    // params take (audit #1, major 1), never the raw engine name.
    expect(planNode(plan, 'voice-enhance').params).toEqual({ model: 'MossFormer2_SE_48K' });
  });

  it.each([
    [{ engine: 'no-such-enhancer' }, 'nodes.voice-enhance.engine', 'voice-enhance-engine-unknown'],
    [
      { engine: 'mossformer2', device: 'cpu' },
      'nodes.voice-enhance.device',
      'voice-enhance-device-unsupported',
    ],
    [
      { engine: 'mossformer2', strength: 0.5 },
      'nodes.voice-enhance.strength',
      'voice-enhance-params-unsupported',
    ],
  ] as const)(
    'refuses a voice-enhance choice the node cannot honour: %o (audit #1, major 1)',
    (enhanceChoice, keyPath, reason) => {
      // Each of these used to reach the node as params its strict
      // schema rejects (CR-E4307 after the upstream work), or would
      // be silently dropped; compile refuses them with the key path.
      const edit = EditSchema.parse(storyEditData());
      const resolved = resolveExamplePreset('examples/story-min');
      const findingError = expectFindingCode(
        () =>
          compile(
            edit,
            {
              ...resolved,
              value: { ...resolved.value, nodes: { 'voice-enhance': enhanceChoice } },
            },
            { editDir: '/tmp/cutwright-compile-test' },
          ),
        'CR-E4601',
      );
      expect(findingError.location?.keyPath).toBe(keyPath);
      expect(findingError.data).toMatchObject({ reason });
    },
  );

  it('accepts the auto and cuda devices for voice-enhance (audit #1, major 1)', () => {
    const edit = EditSchema.parse(storyEditData());
    const resolved = resolveExamplePreset('examples/story-min');
    for (const device of ['auto', 'cuda'] as const) {
      const plan = compile(
        edit,
        {
          ...resolved,
          value: {
            ...resolved.value,
            nodes: { 'voice-enhance': { engine: 'mossformer2', device } },
          },
        },
        { editDir: '/tmp/cutwright-compile-test' },
      );
      expect(planNode(plan, 'voice-enhance').params).toEqual({ model: 'MossFormer2_SE_48K' });
    }
  });

  it('plans finish after grade with only the look.finish keys the preset sets (audit #2 M2)', () => {
    // A look.finish block must never be dropped silently (task P6.11):
    // any set key plans the finish node right after the grade, and
    // only the set keys reach its params (snake_case to camelCase),
    // so the node's own defaults cover the rest.
    const edit = EditSchema.parse(storyEditData());
    const resolved = resolveExamplePreset('examples/story-min');
    const plan = compile(
      edit,
      {
        ...resolved,
        value: {
          ...resolved.value,
          look: {
            finish: {
              grain_strength: 0.3,
              grain_seed: 7,
              blur_region: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
            },
          },
        },
        origin: { ...resolved.origin, 'look.finish.grain_strength': 'demo/story' },
      },
      { editDir: '/tmp/cutwright-compile-test' },
    );
    const nodeIds = plan.nodes.map((node) => node.id);
    expect(nodeIds.indexOf('finish')).toBe(nodeIds.indexOf('grade') + 1);
    expect(plan.edges).toContainEqual(['grade', 'finish']);
    expect(plan.edges).toContainEqual(['finish', 'base']);
    expect(planNode(plan, 'finish').params).toEqual({
      grainStrength: 0.3,
      grainSeed: 7,
      blurRegion: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
    });
  });

  it('keeps finish out of the plan when the preset sets no look.finish key (audit #2 M2)', () => {
    const edit = EditSchema.parse(storyEditData());
    const resolved = resolveExamplePreset('examples/story-min');
    const withoutLook = compile(edit, resolved, { editDir: '/tmp/cutwright-compile-test' });
    expect(withoutLook.nodes.map((node) => node.id)).not.toContain('finish');
    expect(withoutLook.edges).toContainEqual(['grade', 'base']);
    const emptyFinish = compile(
      edit,
      { ...resolved, value: { ...resolved.value, look: { finish: {} } } },
      { editDir: '/tmp/cutwright-compile-test' },
    );
    expect(emptyFinish.nodes.map((node) => node.id)).not.toContain('finish');
  });

  it('plans finish in a reel too when the preset sets a look.finish key (audit #2 M2)', () => {
    const edit = loadRepoYaml<ReturnType<typeof EditSchema.parse>>(
      'examples/reel-min/edit.yaml',
      EditSchema,
    );
    const resolved = resolveExamplePreset('examples/reel-min');
    const plan = compile(
      edit,
      {
        ...resolved,
        value: { ...resolved.value, look: { finish: { vignette_strength: 0.4 } } },
      },
      { editDir: exampleEditDir('examples/reel-min') },
    );
    expect(plan.edges).toContainEqual(['grade', 'finish']);
    expect(planNode(plan, 'finish').params).toEqual({ vignetteStrength: 0.4 });
  });

  it('requires a named engine, not only a device, to turn voice-enhance on in a reel (P8.11)', () => {
    // A device-only `nodes` entry chooses where an engine would run,
    // not whether enhancement runs: the reel-min preset names no
    // enhancement engine, so a device-only entry keeps the node out,
    // while naming the engine adds it after cut-reel (and therefore
    // after the picks gate) exactly as in a story.
    const edit = loadRepoYaml<ReturnType<typeof EditSchema.parse>>(
      'examples/reel-min/edit.yaml',
      EditSchema,
    );
    const resolved = resolveExamplePreset('examples/reel-min');
    const deviceOnlyPlan = compile(
      edit,
      {
        ...resolved,
        value: {
          ...resolved.value,
          nodes: { 'voice-enhance': { device: 'cpu' } },
        },
      },
      { editDir: exampleEditDir('examples/reel-min') },
    );
    expect(deviceOnlyPlan.nodes.map((node) => node.id)).not.toContain('voice-enhance');
    const enabledPlan = compile(
      edit,
      {
        ...resolved,
        value: {
          ...resolved.value,
          nodes: { 'voice-enhance': { engine: 'mossformer2', device: 'cuda' } },
        },
      },
      { editDir: exampleEditDir('examples/reel-min') },
    );
    const enabledNodeIds = enabledPlan.nodes.map((node) => node.id);
    expect(enabledNodeIds).toContain('voice-enhance');
    expect(enabledNodeIds.indexOf('voice-enhance')).toBe(enabledNodeIds.indexOf('voice-clean') + 1);
    expect(enabledNodeIds.indexOf('voice-clean')).toBeGreaterThan(enabledNodeIds.indexOf('picks'));
    expect(enabledNodeIds.indexOf('voice-clean')).toBeGreaterThan(
      enabledNodeIds.indexOf('cut-reel'),
    );
  });

  it('keeps the align node in a reel whose preset turns alignment off', () => {
    const edit = loadRepoYaml<ReturnType<typeof EditSchema.parse>>(
      'examples/reel-min/edit.yaml',
      EditSchema,
    );
    const resolved = resolveExamplePreset('examples/reel-min');
    const transcribePreset = resolved.value.transcribe;
    if (transcribePreset === undefined) {
      throw new Error('reel-min preset must carry a transcribe section');
    }
    const preset = {
      ...resolved,
      value: {
        ...resolved.value,
        transcribe: { ...transcribePreset, align: false },
      },
    };
    const plan = compile(edit, preset, { editDir: exampleEditDir('examples/reel-min') });
    const nodeIds = plan.nodes.map((node) => node.id);
    // Alignment dropping is a story option (task P3.08 "align
    // optional"); the reel shape keeps its align node until a reel
    // task rules otherwise (P3.08 review, finding 8).
    expect(nodeIds).toContain('align:source-A');
    expect(plan.edges).toContainEqual(['align:source-A', 'match-takes']);
  });

  it('resolves the reel encode params from the render profile (audit #5b M4, R-25)', () => {
    const plan = compileExample('examples/reel-min');
    expect(planNode(plan, 'encode').params).toMatchObject({
      profile: 'final',
      width: 1080,
      height: 1920,
      encodePreset: 'slow',
      format: 'reel',
      exports: ['reel'],
      slug: 'reel-min',
    });
    // Draft: the 1080x1920 format scaled to 720 high stays even
    // (405 rounds to 406), with the fast draft encode preset.
    const draftPlan = compileExample('examples/reel-min', { renderProfile: 'draft' });
    expect(planNode(draftPlan, 'encode').params).toEqual({
      profile: 'draft',
      width: 406,
      height: 720,
      encodePreset: 'veryfast',
    });
    expect(planNode(plan, 'loudness').params).toMatchObject({
      master: { lufs: -14, truePeakDb: -1.5, limiter: 0.89 },
    });
  });

  it('wires reframe windows and export presets for a non-9:16 reel (R-25)', () => {
    const baseEdit = loadRepoYaml('examples/reel-min/edit.yaml', EditSchema);
    const edit = EditSchema.parse({
      ...baseEdit,
      export: ['reel', 'feed45'],
    });
    const preset = resolveExamplePreset('examples/reel-min');
    const editDir = exampleEditDir('examples/reel-min');
    const plan = compile(edit, preset, { editDir });
    const encode = planNode(plan, 'encode');
    expect(encode.inputs.windows).toBeDefined();
    expect(encode.params).toMatchObject({
      profile: 'final',
      format: 'reel',
      exports: ['reel', 'feed45'],
      slug: 'reel-min',
      rendersDir: join(editDir, 'renders'),
    });
  });

  it('expands per-source nodes for a multi-source edit', () => {
    const data = storyEditData();
    data.sources = [
      { id: 'A', path: 'footage/a.mov' },
      { id: 'B', path: 'footage/b.mov' },
    ];
    // Segments stay on the first source here: a segment from source B
    // now refuses at compile time (words-source mismatch, finding 6,
    // pinned below), while per-source expansion is about the declared
    // sources becoming ingest/transcribe/align nodes.
    data.segments = [
      { id: 'L01', source: 'A', in: 0, out: 1 },
      { id: 'L02', source: 'A', in: 0, out: 1 },
    ];
    const edit = EditSchema.parse(data);
    const plan = compile(edit, resolveExamplePreset('examples/story-min'), {
      editDir: '/tmp/cutwright-compile-test',
    });
    const nodeIds = plan.nodes.map((node) => node.id);
    expect(nodeIds.filter((nodeId) => nodeId.startsWith('ingest'))).toEqual([
      'ingest:source-A',
      'ingest:source-B',
    ]);
    expect(plan.edges).toContainEqual(['transcribe:source-B', 'align:source-B']);
    expect(plan.edges).toContainEqual(['ingest:source-A', 'cut-plan']);
    expect(plan.edges).toContainEqual(['align:source-B', 'cut-plan']);
    // Fan-in: the shared chain waits for every per-source terminal,
    // so neither used source is dropped from the target's ancestry.
    expect(plan.edges).toContainEqual(['align:source-A', 'cut-plan']);
    const successorsByNode = new Map<string, string[]>();
    for (const [fromNodeId, toNodeId] of plan.edges) {
      const successors = successorsByNode.get(fromNodeId) ?? [];
      successors.push(toNodeId);
      successorsByNode.set(fromNodeId, successors);
    }
    const reachableFrom = (startNodeId: string): Set<string> => {
      const reached = new Set<string>([startNodeId]);
      const pending = [startNodeId];
      for (const currentNodeId of pending) {
        for (const successor of successorsByNode.get(currentNodeId) ?? []) {
          if (!reached.has(successor)) {
            reached.add(successor);
            pending.push(successor);
          }
        }
      }
      return reached;
    };
    for (const targetNodeId of plan.targets) {
      expect(reachableFrom('ingest:source-A').has(targetNodeId)).toBe(true);
      expect(reachableFrom('align:source-B').has(targetNodeId)).toBe(true);
    }
  });
});

describe('compile params carry frames for anchors, bed and skips', () => {
  it('converts segment skips, setup, tempo and expected span once', () => {
    const data = storyEditData();
    data.segments = [
      {
        id: 'L01',
        source: 'A',
        in: 0,
        out: 2,
        setup: true,
        skip_before_s: 0.2,
        skip_after_s: 0.3,
        atempo: 1.25,
        expect: { in: 0, out: 2 },
      },
    ];
    const edit = EditSchema.parse(data);
    const plan = compile(edit, resolveExamplePreset('examples/story-min'), {
      editDir: '/tmp/cutwright-compile-test',
    });
    expect(planNode(plan, 'cut-plan').params).toMatchObject({
      segments: [
        {
          id: 'L01',
          skipBeforeFrames: 6,
          skipAfterFrames: 9,
          setup: true,
          atempo: 1.25,
          expectFrames: { startFrame: 0, endFrame: 60 },
        },
      ],
    });
  });

  it('maps the NTSC alias 29.97 to the exact 30000/1001 rate', () => {
    const data = storyEditData();
    data.segments = [{ id: 'L01', source: 'A', in: 0, out: 1 }];
    const edit = EditSchema.parse(data);
    const resolved = resolveExamplePreset('examples/story-min');
    const presetFormat = resolved.value.format;
    if (presetFormat === undefined) {
      throw new Error('story-min preset must carry a format section');
    }
    const preset = {
      ...resolved,
      value: { ...resolved.value, format: { ...presetFormat, fps: 29.97 } },
    };
    const plan = compile(edit, preset, { editDir: '/tmp/cutwright-compile-test' });
    expect(planNode(plan, 'cut-plan').params).toMatchObject({
      rate: { num: 30000, den: 1001 },
      segments: [{ id: 'L01', startFrame: 0, endFrame: 29 }],
    });
  });

  it('floors a 1001 second span to frame 30000 at the exact NTSC rate', () => {
    const data = storyEditData();
    data.segments = [{ id: 'L01', source: 'A', in: 0, out: 1001 }];
    const edit = EditSchema.parse(data);
    const resolved = resolveExamplePreset('examples/story-min');
    const presetFormat = resolved.value.format;
    if (presetFormat === undefined) {
      throw new Error('story-min preset must carry a format section');
    }
    const preset = {
      ...resolved,
      value: { ...resolved.value, format: { ...presetFormat, fps: 29.97 } },
    };
    const plan = compile(edit, preset, { editDir: '/tmp/cutwright-compile-test' });
    expect(planNode(plan, 'cut-plan').params).toMatchObject({
      segments: [{ id: 'L01', startFrame: 0, endFrame: 30000 }],
    });
  });

  it('maps the NTSC alias 23.976 to the exact 24000/1001 rate', () => {
    const data = storyEditData();
    data.segments = [{ id: 'L01', source: 'A', in: 0, out: 1 }];
    const edit = EditSchema.parse(data);
    const resolved = resolveExamplePreset('examples/story-min');
    const presetFormat = resolved.value.format;
    if (presetFormat === undefined) {
      throw new Error('story-min preset must carry a format section');
    }
    const preset = {
      ...resolved,
      value: { ...resolved.value, format: { ...presetFormat, fps: 23.976 } },
    };
    const plan = compile(edit, preset, { editDir: '/tmp/cutwright-compile-test' });
    expect(planNode(plan, 'cut-plan').params).toMatchObject({
      rate: { num: 24000, den: 1001 },
      segments: [{ id: 'L01', startFrame: 0, endFrame: 23 }],
    });
  });

  it('maps the NTSC alias 59.94 to the exact 60000/1001 rate', () => {
    const data = storyEditData();
    data.segments = [{ id: 'L01', source: 'A', in: 0, out: 1001 }];
    const edit = EditSchema.parse(data);
    const resolved = resolveExamplePreset('examples/story-min');
    const presetFormat = resolved.value.format;
    if (presetFormat === undefined) {
      throw new Error('story-min preset must carry a format section');
    }
    const preset = {
      ...resolved,
      value: { ...resolved.value, format: { ...presetFormat, fps: 59.94 } },
    };
    const plan = compile(edit, preset, { editDir: '/tmp/cutwright-compile-test' });
    expect(planNode(plan, 'cut-plan').params).toMatchObject({
      rate: { num: 60000, den: 1001 },
      segments: [{ id: 'L01', startFrame: 0, endFrame: 60000 }],
    });
  });

  it('converts cue seconds anchors, markers, bed section and sfx anchors', () => {
    const data = storyEditData();
    data.markers = [{ name: 'intro', at: 0.5 }];
    data.cues = [
      { block: 'series/counter', at: { seconds: 1.5 }, layer: 'back', vars: { from: 1 } },
    ];
    data.sound = {
      bed: { path: 'audio/bed.wav', section: [2, 4] },
      sfx: [{ at: { segment: 'L01' }, sound: 'click-soft', gain_db: -18 }],
    };
    const edit = EditSchema.parse(data);
    const plan = compile(edit, resolveExamplePreset('examples/story-min'), {
      editDir: '/tmp/cutwright-compile-test',
    });
    expect(planNode(plan, 'cues').params).toMatchObject({
      cues: [{ block: 'series/counter', at: { frame: 45 }, layer: 'back', vars: { from: 1 } }],
      markers: [{ name: 'intro', frame: 15 }],
    });
    expect(planNode(plan, 'music').params).toEqual({
      fps: 30,
      durationSeconds: 7.3,
      sectionStartSeconds: 2,
      sectionEndSeconds: 4,
    });
    expect(planNode(plan, 'sfx').params).toMatchObject({
      sfx: [{ at: { segment: 'L01' }, sound: 'click-soft', gainDb: -18 }],
    });
  });

  it('excludes a disabled cue from the compiled cues (P9.09 fix round)', () => {
    const data = storyEditData();
    data.cues = [
      { block: 'series/counter', at: { seconds: 1.5 }, layer: 'back', enabled: false },
      { block: 'series/counter', at: { seconds: 3 }, layer: 'back', vars: { from: 2 } },
    ];
    const edit = EditSchema.parse(data);
    expect(edit.cues?.[0]?.enabled).toBe(false);
    const plan = compile(edit, resolveExamplePreset('examples/story-min'), {
      editDir: '/tmp/cutwright-compile-test',
    });
    expect(planNode(plan, 'cues').params).toMatchObject({
      cues: [{ block: 'series/counter', at: { frame: 90 }, layer: 'back', vars: { from: 2 } }],
    });
  });

  it('carries cue effects into the cues node params (fix round finding 2)', () => {
    const data = storyEditData();
    data.cues = [
      {
        block: 'series/counter',
        at: { seconds: 1.5 },
        layer: 'back',
        vars: { from: 1 },
        effects: [{ component: 'camera-shake', vars: { strength: 9 } }],
      },
    ];
    const edit = EditSchema.parse(data);
    const plan = compile(edit, resolveExamplePreset('examples/story-min'), {
      editDir: '/tmp/cutwright-compile-test',
    });
    expect(planNode(plan, 'cues').params).toMatchObject({
      cues: [
        {
          block: 'series/counter',
          at: { frame: 45 },
          layer: 'back',
          vars: { from: 1 },
          effects: [{ component: 'camera-shake', vars: { strength: 9 } }],
        },
      ],
    });
  });
});

describe('compile boundary errors', () => {
  it('rejects an edit with no sources', () => {
    const data = storyEditData();
    data.sources = [];
    const edit = EditSchema.parse(data);
    const findingError = expectFindingCode(
      () =>
        compile(edit, resolveExamplePreset('examples/story-min'), {
          editDir: '/tmp/cutwright-compile-test',
        }),
      'CR-E4601',
    );
    expect(findingError.location?.keyPath).toBe('sources');
  });

  it('rejects duplicate source ids with the second occurrence keyPath', () => {
    const data = storyEditData();
    data.sources = [
      { id: 'A', path: 'footage/a.mov' },
      { id: 'A', path: 'footage/b.mov' },
    ];
    const edit = EditSchema.parse(data);
    const findingError = expectFindingCode(
      () =>
        compile(edit, resolveExamplePreset('examples/story-min'), {
          editDir: '/tmp/cutwright-compile-test',
        }),
      'CR-E4601',
    );
    expect(findingError.location?.keyPath).toBe('sources[1].id');
    expect(findingError.message).toContain('A');
  });

  it('rejects segments given as a file path in v0', () => {
    const data = storyEditData();
    data.segments = 'segments.yaml';
    const edit = EditSchema.parse(data);
    const findingError = expectFindingCode(
      () =>
        compile(edit, resolveExamplePreset('examples/story-min'), {
          editDir: '/tmp/cutwright-compile-test',
        }),
      'CR-E4601',
    );
    expect(findingError.location?.keyPath).toBe('segments');
  });

  it('rejects a resolved preset without creator identity', () => {
    const edit = EditSchema.parse(storyEditData());
    const resolved = resolveExamplePreset('examples/story-min');
    const brokenPreset = {
      value: { ...resolved.value, creator: undefined },
      origin: resolved.origin,
    } as never;
    const findingError = expectFindingCode(
      () => compile(edit, brokenPreset, { editDir: '/tmp/cutwright-compile-test' }),
      'CR-E4601',
    );
    expect(findingError.location?.keyPath).toBe('creator');
  });

  it('rejects a resolved preset with an unknown key', () => {
    const edit = EditSchema.parse(storyEditData());
    const resolved = resolveExamplePreset('examples/story-min');
    const brokenPreset = {
      value: { ...resolved.value, bogus_preset_key: true },
      origin: resolved.origin,
    } as never;
    const findingError = expectFindingCode(
      () => compile(edit, brokenPreset, { editDir: '/tmp/cutwright-compile-test' }),
      'CR-E4601',
    );
    expect(findingError.location?.keyPath).toBe('bogus_preset_key');
  });

  it('rejects an fps no exact rational can name', () => {
    const edit = EditSchema.parse(storyEditData());
    const resolved = resolveExamplePreset('examples/story-min');
    const presetFormat = resolved.value.format;
    if (presetFormat === undefined) {
      throw new Error('story-min preset must carry a format section');
    }
    const preset = {
      ...resolved,
      value: { ...resolved.value, format: { ...presetFormat, fps: 29.1234 } },
    };
    const findingError = expectFindingCode(
      () => compile(edit, preset, { editDir: '/tmp/cutwright-compile-test' }),
      'CR-E4601',
    );
    expect(findingError.location?.keyPath).toBe('format.fps');
  });

  it('rejects a segment time the schema would have prevented', () => {
    const edit = EditSchema.parse(storyEditData());
    if (!Array.isArray(edit.segments)) {
      throw new Error('story edit must carry inline segments');
    }
    const firstSegment = edit.segments[0];
    if (firstSegment === undefined) {
      throw new Error('story edit must carry a first segment');
    }
    const brokenEdit = { ...edit, segments: [{ ...firstSegment, in: -1 }] };
    const findingError = expectFindingCode(
      () =>
        compile(brokenEdit, resolveExamplePreset('examples/story-min'), {
          editDir: '/tmp/cutwright-compile-test',
        }),
      'CR-E4601',
    );
    expect(findingError.location?.keyPath).toBe('segments[0].in');
  });

  it('rejects a shot time the schema would have prevented', () => {
    const data = storyEditData();
    data.segments = [
      { id: 'L01', source: 'A', in: 0, out: 2, shots: [{ at: 0.5, layout: 'S', zoom: 1 }] },
    ];
    const edit = EditSchema.parse(data);
    if (!Array.isArray(edit.segments)) {
      throw new Error('story edit must carry inline segments');
    }
    const firstSegment = edit.segments[0];
    const firstShot = firstSegment?.shots?.[0];
    if (firstSegment === undefined || firstShot === undefined) {
      throw new Error('story edit must carry a first shot');
    }
    const brokenEdit = {
      ...edit,
      segments: [{ ...firstSegment, shots: [{ ...firstShot, at: -1 }] }],
    };
    const findingError = expectFindingCode(
      () =>
        compile(brokenEdit, resolveExamplePreset('examples/story-min'), {
          editDir: '/tmp/cutwright-compile-test',
        }),
      'CR-E4601',
    );
    expect(findingError.location?.keyPath).toBe('segments[0].shots[0].at');
  });

  it('rejects an sfx anchor naming an unknown segment', () => {
    const data = storyEditData();
    data.sound = { sfx: [{ at: { segment: 'L09' }, sound: 'click-soft', gain_db: -18 }] };
    const edit = EditSchema.parse(data);
    const findingError = expectFindingCode(
      () =>
        compile(edit, resolveExamplePreset('examples/story-min'), {
          editDir: '/tmp/cutwright-compile-test',
        }),
      'CR-E4601',
    );
    expect(findingError.location?.keyPath).toBe('sound.sfx[0].at.segment');
  });
});

describe('compile multi-input wiring (P3.09)', () => {
  it('wires the story finish kinds to the real node ports', () => {
    const plan = compileExample('examples/story-min');
    expect(planNode(plan, 'transcribe:source-A').inputs).toEqual({
      audio: sourceAudioAssetKey('A'),
    });
    expect(planNode(plan, 'align:source-A').inputs).toEqual({
      audio: sourceAudioAssetKey('A'),
      transcript: 'transcribe:source-A:transcript',
    });
    expect(planNode(plan, 'cut-plan').inputs).toEqual({
      video: 'ingest:source-A:video',
      gate: 'align:source-A:words',
    });
    expect(planNode(plan, 'punch').inputs).toEqual({
      video: 'cut-reel:video',
      headTrack: HEAD_TRACK_ASSET_KEY,
      timeline: 'cut-plan:timeline',
    });
    expect(planNode(plan, 'captions').inputs).toEqual({
      words: 'align:source-A:words',
      timeline: 'cut-plan:timeline',
    });
    expect(planNode(plan, 'audio-chain').inputs).toEqual({
      video: 'sfx:video',
      timeline: 'cut-plan:timeline',
    });
    expect(planNode(plan, 'encode-final').inputs).toEqual({
      video: 'audio-chain:video',
      captionsAss: 'captions:captionsAss',
    });
  });

  it('emits the declared punch blueprint the measured timeline derives shots from', () => {
    const plan = compileExample('examples/story-min');
    expect(planNode(plan, 'punch').params).toMatchObject({
      outputWidth: 1080,
      outputHeight: 1920,
      pixelFormat: 'yuv420p',
      declaredShots: [
        { segmentId: 'L01', startFrame: 0, zoom: 1 },
        { segmentId: 'L01', startFrame: 54, zoom: 1.08 },
        { segmentId: 'L02', startFrame: 132, zoom: 1 },
      ],
    });
    expect(planNode(plan, 'punch').params).not.toHaveProperty('shots');
  });

  it('gives a segment without declared shots one zoom-1 shot from its start', () => {
    // reel-min declares no shots; an empty blueprint is refused by punch.
    const plan = compileExample('examples/reel-min');
    const declaredShots = (planNode(plan, 'punch').params as { declaredShots: unknown[] })
      .declaredShots;
    expect(declaredShots).toEqual([
      { segmentId: 'L01', startFrame: 0, zoom: 1 },
      { segmentId: 'L02', startFrame: expect.any(Number) as number, zoom: 1 },
    ]);
  });

  it('refuses a non-band libass caption style and unknown position keys at compile', () => {
    const edit = EditSchema.parse(storyEditData());
    const resolved = resolveExamplePreset('examples/story-min');
    const captionsPreset = resolved.value.captions;
    if (captionsPreset === undefined) {
      throw new Error('story-min preset must carry a captions section');
    }
    const stylePreset = {
      ...resolved,
      value: libassPresetValue(resolved, { ...captionsPreset, style: 'outline' }),
    };
    const styleFinding = expectFindingCode(
      () =>
        compile(edit, stylePreset, {
          editDir: '/tmp/cutwright-compile-test',
          fontsDir: '/opt/cutwright/assets/fonts',
        }),
      'CR-E4601',
    );
    expect(styleFinding.location?.keyPath).toBe('captions.style');

    const positionPreset = {
      ...resolved,
      value: libassPresetValue(resolved, {
        ...captionsPreset,
        position: { marginV: 165, bogusKey: 3 },
      }),
    };
    const positionFinding = expectFindingCode(
      () =>
        compile(edit, positionPreset, {
          editDir: '/tmp/cutwright-compile-test',
          fontsDir: '/opt/cutwright/assets/fonts',
        }),
      'CR-E4601',
    );
    expect(positionFinding.location?.keyPath).toBe('captions.position.bogusKey');
  });

  it('emits captions and export-qa params in the real node shapes', () => {
    const plan = compileExample('examples/story-min');
    expect(planNode(plan, 'captions').params).toMatchObject({
      engine: 'hyperframes',
      wordsSourceId: 'A',
      width: 1080,
      height: 1920,
      marginV: 165,
      segments: [
        { id: 'L01', sourceId: 'A', sourceStartFrame: 0, sourceEndFrame: 108 },
        { id: 'L02', sourceId: 'A', sourceStartFrame: 132, sourceEndFrame: 243 },
      ],
    });
    expect(planNode(plan, 'export-qa').params).toEqual({
      width: 1080,
      height: 1920,
      fps: 30,
      loudness: -14,
      loudnessTolerance: 1,
      truePeakMaxDb: -1,
    });
  });
});

describe('compile reel mix (audit #1, major 2)', () => {
  it('emits the real mix params from the preset bed and wires the bed port', () => {
    // The planned mix used to compile `{rate}`, which the real mix
    // node's strict schema rejects; it now carries the preset bed
    // placement and mirrors the node's `bed` audio port.
    const plan = compileExample('examples/reel-min');
    const resolved = resolveExamplePreset('examples/reel-min');
    const mix = planNode(plan, 'mix');
    expect(mix.params).toEqual({
      underVoiceLu: resolved.value.sound?.bed?.under_voice_lu,
      highpassHz: resolved.value.sound?.bed?.highpass_hz,
      eqBands: [],
      dips: [],
    });
    expect(mix.inputs).toEqual({ video: 'sfx:video', bed: 'music:bed' });
    // P6.09: the music build is a side branch fed by the edit's music
    // source external and feeds the mix bed; the picture chain skips
    // from composite straight to sfx.
    expect(planNode(plan, 'music').inputs).toEqual({ audio: MUSIC_BED_ASSET_KEY });
    expect(planNode(plan, 'music').params).toEqual({ fps: 30, durationSeconds: 8.7 });
    // The processed voice joins the sound tail at sfx (finding 2):
    // the picture chain carries no audio, so sfx takes the cleaned
    // voice on its voice port and muxes it into its output.
    expect(planNode(plan, 'sfx').inputs).toEqual({
      video: 'composite:video',
      voice: 'voice-clean:cleaned',
    });
    expect(plan.edges).toContainEqual(['music', 'mix']);
    expect(plannedRegistry.get('mix')).toMatchObject({
      inputs: { video: 'video', bed: 'audio' },
      outputs: { video: 'video' },
      resources: { heavy: true, memoryMb: 1024 },
    });
    expect(plannedRegistry.get('loudness')).toMatchObject({
      inputs: { video: 'video' },
      outputs: { video: 'video', report: 'json' },
      resources: { heavy: true, memoryMb: 1024 },
    });
    expect(planNode(plan, 'loudness').inputs).toEqual({ video: 'mix:video' });
    expect(planNode(plan, 'encode').inputs).toEqual({ video: 'loudness:video' });
  });

  it('supplies loaded manifests and markers to cues and compose-layers (finding 1)', () => {
    // The cues node refuses with `missing-manifests` when a compiled
    // plan carries no manifests, and compose-layers anchors blocks
    // to markers it never received; both now arrive in params.
    const edit = loadRepoYaml<ReturnType<typeof EditSchema.parse>>(
      'examples/reel-min/edit.yaml',
      EditSchema,
    );
    const manifest = loadRepoYaml<ReturnType<typeof BlockManifestSchema.parse>>(
      'blocks/series/counter/block.yaml',
      BlockManifestSchema,
    );
    const plan = compile(
      {
        ...edit,
        cues: [
          {
            block: 'series/counter',
            at: { segment: 'L01' },
            layer: 'front',
            vars: { value: '1400' },
          },
        ],
        markers: [{ name: 'intro', at: 1.5 }],
      },
      resolveExamplePreset('examples/reel-min'),
      {
        editDir: exampleEditDir('examples/reel-min'),
        blockManifests: [manifest],
      },
    );
    const cuesParams = planNode(plan, 'cues').params as { manifests?: { name: string }[] };
    expect(cuesParams.manifests?.map((entry) => entry.name)).toEqual(['series/counter']);
    expect(planNode(plan, 'compose-layers').params).toMatchObject({
      markers: [{ name: 'intro', frame: 45 }],
    });
  });

  it('wires the processed voice into sfx for stories too (finding 2)', () => {
    const plan = compileExample('examples/story-min');
    expect(planNode(plan, 'sfx').inputs).toMatchObject({ voice: 'voice-clean:cleaned' });
  });

  it('plans the overlay card only when the edit names one (finding 3)', () => {
    const edit = loadRepoYaml<ReturnType<typeof EditSchema.parse>>(
      'examples/reel-min/edit.yaml',
      EditSchema,
    );
    const preset = resolveExamplePreset('examples/reel-min');
    const plan = compile(
      {
        ...edit,
        overlay: { card: 'cards/stat.png', start_s: 0.5, end_s: 2.0, x: 10, y: 20, width: 320 },
      },
      preset,
      { editDir: exampleEditDir('examples/reel-min') },
    );
    const overlay = planNode(plan, 'overlay');
    expect(overlay.inputs).toEqual({ video: 'base:base', card: OVERLAY_CARD_ASSET_KEY });
    expect(overlay.params).toEqual({
      startFrame: 15,
      endFrame: 60,
      x: 10,
      y: 20,
      width: 320,
    });
    // The card composes over the base, so the composite and the
    // sound tail take the overlay picture, not the bare base.
    expect(planNode(plan, 'composite').inputs.video).toBe('overlay:video');
    expect(planNode(plan, 'sfx').inputs.video).toBe('composite:video');
    const inverted = expectFindingCode(
      () =>
        compile(
          { ...edit, overlay: { card: 'cards/stat.png', start_s: 2.0, end_s: 1.0 } },
          preset,
          { editDir: exampleEditDir('examples/reel-min') },
        ),
      'CR-E4601',
    );
    expect(inverted.location?.keyPath).toBe('overlay');
  });

  it.each([
    ['under_voice_lu', -1],
    ['under_voice_lu', 61],
    ['highpass_hz', 20_001],
  ] as const)('refuses a preset bed %s of %d outside the mix range', (bedKey, value) => {
    const edit = loadRepoYaml<ReturnType<typeof EditSchema.parse>>(
      'examples/reel-min/edit.yaml',
      EditSchema,
    );
    const resolved = resolveExamplePreset('examples/reel-min');
    const sound = resolved.value.sound;
    if (sound?.bed === undefined) {
      throw new Error('examples/reel-min resolves without a sound.bed block');
    }
    const findingError = expectFindingCode(
      () =>
        compile(
          edit,
          {
            ...resolved,
            value: {
              ...resolved.value,
              sound: { ...sound, bed: { ...sound.bed, [bedKey]: value } },
            },
          },
          { editDir: exampleEditDir('examples/reel-min') },
        ),
      'CR-E4601',
    );
    expect(findingError.location?.keyPath).toBe(`sound.bed.${bedKey}`);
  });
});

describe('compile P6.09 fix round regressions', () => {
  it('passes the compiled timeline duration to music so a short section loops whole bars (finding 3)', () => {
    const edit = loadRepoYaml<ReturnType<typeof EditSchema.parse>>(
      'examples/reel-min/edit.yaml',
      EditSchema,
    );
    const sound = edit.sound;
    if (sound?.bed === undefined) {
      throw new Error('examples/reel-min must declare a music bed');
    }
    const shortBedEdit = {
      ...edit,
      sound: { ...sound, bed: { ...sound.bed, section: [0, 2] as [number, number] } },
    };
    const plan = compile(shortBedEdit, resolveExamplePreset('examples/reel-min'), {
      editDir: exampleEditDir('examples/reel-min'),
    });
    const params = planNode(plan, 'music').params as Record<string, unknown>;
    expect(params.sectionStartSeconds).toBe(0);
    expect(params.sectionEndSeconds).toBe(2);
    // Reel-min is 8.7 s (261 frames at 30 fps), longer than the 2 s
    // picked section; the music build loops bars to the timeline length.
    expect(params.durationSeconds).toBe(8.7);
    expect(Number(params.durationSeconds)).toBeGreaterThan(2);
  });

  it.each([
    [4, 2],
    [2, 2],
  ])(
    'refuses an inverted or zero-length bed section [%d, %d] at compile time (finding 4)',
    (from, to) => {
      const edit = loadRepoYaml<ReturnType<typeof EditSchema.parse>>(
        'examples/reel-min/edit.yaml',
        EditSchema,
      );
      const sound = edit.sound;
      if (sound?.bed === undefined) {
        throw new Error('examples/reel-min must declare a music bed');
      }
      const badEdit = {
        ...edit,
        sound: { ...sound, bed: { ...sound.bed, section: [from, to] as [number, number] } },
      };
      const findingError = expectFindingCode(
        () =>
          compile(badEdit, resolveExamplePreset('examples/reel-min'), {
            editDir: exampleEditDir('examples/reel-min'),
          }),
        'CR-E4601',
      );
      expect(findingError.location?.keyPath).toBe('sound.bed.section');
      expect(findingError.data).toMatchObject({ reason: 'bed-section-inverted' });
    },
  );

  it('pins base/reel final camera eye tables, caption style and render profiles (finding 6)', () => {
    const resolved = resolvePreset([
      { name: 'base/reel', data: loadRepoYaml('presets/base/reel.yaml', PresetSchema) },
    ]);
    expect(resolved.value.camera?.layouts).toEqual({
      F: {
        eye: { '1': 690, '1.08': 740, '1.16': 760, '1.24': 770, '1.3': 780 },
      },
      S: {
        eye: { '1': 990, '1.08': 1000, '1.16': 1015 },
      },
    });
    expect(resolved.value.captions?.position).toEqual({ marginV: 165 });
    expect(resolved.value.captions?.highlights).toEqual({
      bad: '#ff7a7a',
      safe: '#71e39b',
      blue: '#7ec8ff',
      brand: '#ffd166',
    });
    expect(resolved.value.render).toEqual({
      draft: { height: 720, encode: 'veryfast' },
      final: { encode: 'slow' },
    });
    const plan = compileExample('examples/reel-min');
    expect(planNode(plan, 'camera').params).toMatchObject({
      layouts: resolved.value.camera?.layouts,
    });
    expect(planNode(plan, 'captions').params).toMatchObject({
      marginV: 165,
      highlights: {
        bad: '#ff7a7a',
        safe: '#71e39b',
        blue: '#7ec8ff',
        brand: '#ffd166',
      },
    });
    expect(planNode(plan, 'base').params).toMatchObject({
      profile: 'final',
      encodePreset: 'slow',
    });
  });

  it('reports the peak memory reservation rather than the sum of every node (finding 5)', () => {
    const plan = compileExample('examples/reel-min');
    const summary = summarizePlan(plan, plannedRegistry);
    const totalSum = plan.nodes.reduce(
      (sum, node) => sum + (plannedRegistry.get(node.kind)?.resources.memoryMb ?? 0),
      0,
    );
    expect(summary.estimatedMemoryMb).toBe(
      Math.max(
        0,
        ...plan.nodes.map((node) => plannedRegistry.get(node.kind)?.resources.memoryMb ?? 0),
      ),
    );
    expect(summary.estimatedMemoryMb).toBeLessThan(totalSum);
    expect(summary.estimatedMemoryMb).toBe(16_384);
    // No kind declares a time budget yet, so the estimate is an
    // explicit null rather than an invented number (finding 5).
    expect(summary.estimatedTimeSeconds).toBeNull();
  });

  it('wires workspace and built-in block folders into compose-layers and sfx params (finding 1)', () => {
    // Run wiring passes the workspace root and the shipped blocks
    // folder; compilation joins them into absolute params instead of
    // falling back to workspace-relative defaults.
    const edit = loadRepoYaml<ReturnType<typeof EditSchema.parse>>(
      'examples/reel-min/edit.yaml',
      EditSchema,
    );
    const plan = compile(edit, resolveExamplePreset('examples/reel-min'), {
      editDir: exampleEditDir('examples/reel-min'),
      workspaceDir: '/tmp/cutwright-workspace',
      workspace: { paths: { presets: 'presets', blocks: 'blocks' } },
      builtinBlocksDir: '/tmp/cutwright-install/blocks',
      fontsDir: '/tmp/cutwright-install/assets/fonts',
    });
    const composeParams = planNode(plan, 'compose-layers').params as Record<string, unknown>;
    expect(composeParams.workspaceBlocksDir).toBe('/tmp/cutwright-workspace/blocks');
    expect(composeParams.builtinBlocksDir).toBe('/tmp/cutwright-install/blocks');
    expect(composeParams.fontsDir).toBe('/tmp/cutwright-install/assets/fonts');
    const sfxParams = planNode(plan, 'sfx').params as Record<string, unknown>;
    expect(sfxParams.libraryDir).toBe('/tmp/cutwright-workspace/sound/sfx');
  });

  it('derives match-takes presentation fields when the edit has no script, takes or usable title (finding 1)', () => {
    const edit = loadRepoYaml<ReturnType<typeof EditSchema.parse>>(
      'examples/reel-min/edit.yaml',
      EditSchema,
    );
    const bareEdit = { ...edit, title: '!!!', script: undefined, takes: undefined };
    const plan = compile(bareEdit, resolveExamplePreset('examples/reel-min'), {
      editDir: exampleEditDir('examples/reel-min'),
    });
    const params = planNode(plan, 'match-takes').params as Record<string, unknown>;
    expect(params.key).toBe('edit');
    expect(params.scriptPath).toBeUndefined();
    expect(params.takes).toEqual({ from: 'auto' });
    expect(params.transcript).toBe(edit.sources[0]?.path);
  });

  it('passes every look.finish key the preset sets into finish params (finding 1)', () => {
    const edit = EditSchema.parse(storyEditData());
    const resolved = resolveExamplePreset('examples/story-min');
    const plan = compile(
      edit,
      {
        ...resolved,
        value: {
          ...resolved.value,
          look: {
            finish: {
              grain_strength: 0.3,
              grain_seed: 7,
              vignette_strength: 0.4,
              sharpen_amount: 0.5,
              halation_strength: 0.6,
              halation_radius_px: 12,
              blur_region: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
              blur_sigma_px: 3,
              blur_feather_px: 5,
            },
          },
        },
      },
      { editDir: '/tmp/cutwright-compile-test' },
    );
    expect(planNode(plan, 'finish').params).toEqual({
      grainStrength: 0.3,
      grainSeed: 7,
      vignetteStrength: 0.4,
      sharpenAmount: 0.5,
      halationStrength: 0.6,
      halationRadiusPx: 12,
      blurRegion: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
      blurSigmaPx: 3,
      blurFeatherPx: 5,
    });
  });
});
