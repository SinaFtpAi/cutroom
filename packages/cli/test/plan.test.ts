import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Asset, Finding, Locks, Logger, NodeContext } from '@cutwright/core';
import { plannedRegistry } from '@cutwright/core';
import type { MediaProbe } from '@cutwright/media';
import type { HeadTrackBridgeRunner, HeadTrackProbe } from '@cutwright/nodes';
import {
  HeadTrackParamsSchema,
  LoudnessParamsSchema,
  MixParamsSchema,
  MusicParamsSchema,
  VoiceEnhanceParamsSchema,
  compositeNode,
  createHeadTrackNode,
  exportNode,
  loudnessNode,
  mixNode,
  musicNode,
} from '@cutwright/nodes';
import { describe, expect, it } from 'vitest';

import { RUN_IMPLEMENTED_KIND_NAMES, buildRunRegistry } from '../src/commands/run.js';
import { runCli } from '../src/index.js';

import {
  asArray,
  asRecord,
  captureCli,
  makeTempDir,
  parseEnvelopeJson,
  removeTempDir,
  repoRoot,
  resultRecord,
  writeWorkspaceFixture,
} from './support.js';

/**
 * Runs `plan --json` once and returns the exit code, envelope and result.
 *
 * @param args - Plan arguments after the subcommand name.
 * @param cwd - Working directory for the run.
 * @returns The exit code, envelope and result record.
 */
async function planJson(
  args: readonly string[],
  cwd: string,
): Promise<{
  exitCode: number;
  envelope: ReturnType<typeof parseEnvelopeJson>;
  result: Record<string, unknown>;
}> {
  const captured = captureCli({ cwd });
  const exitCode = await runCli(['plan', ...args, '--json'], captured.io);
  const envelope = parseEnvelopeJson(captured.stdoutText());
  // Failed plans carry findings and no result; expose an empty record so
  // those tests can assert on the envelope alone.
  const result = envelope.result === undefined ? {} : resultRecord(envelope);
  return { exitCode, envelope, result };
}

/**
 * Reads the node summaries of a plan result as id/kind records.
 *
 * @param result - The plan result record.
 * @returns The node records in plan order.
 */
function planNodes(result: Record<string, unknown>): Record<string, unknown>[] {
  return asArray(result.nodes, 'plan nodes').map((node, index) =>
    asRecord(node, `plan node ${String(index)}`),
  );
}

describe('cutwright plan', () => {
  it('plans examples/reel-min into an enveloped node chain', async () => {
    const { exitCode, envelope, result } = await planJson(['examples/reel-min'], repoRoot);
    expect(exitCode).toBe(0);
    expect(envelope.command).toBe('plan');
    expect(envelope.ok).toBe(true);
    expect(envelope.findings).toEqual([]);
    expect(result.preset).toBe('demo/reel');
    expect(typeof result.edit).toBe('string');

    const nodes = planNodes(result);
    expect(nodes.length).toBeGreaterThan(10);
    expect(nodes[0]).toMatchObject({ id: 'ingest:source-A', kind: 'ingest' });
    const edges = asArray(result.edges, 'plan edges');
    // Real multi-input wiring adds edges beyond the old single chain:
    // picks orders before cut-plan, punch feeds tighten/grade/head-track/
    // matte, the head track feeds camera/reframe, the base and render
    // layers feed composite, the cleaned voice feeds sfx (finding 2),
    // and the P6 finish fans out through music.
    expect(edges.length).toBe(nodes.length + 14);
    const targets = asArray(result.targets, 'plan targets');
    expect(targets).toHaveLength(1);
    expect(result.explanation).toBeUndefined();
    // Task P6.09: the plan summary names the heavy steps and the
    // estimated memory budget before any work starts.
    const summary = asRecord(result.summary, 'plan summary');
    expect(summary.nodeCount).toBe(nodes.length);
    const heavySteps = asArray(summary.heavySteps, 'plan heavy steps').map((step) =>
      asRecord(step, 'plan heavy step'),
    );
    const heavyKinds = heavySteps.map((step) => String(step.kind));
    expect(heavyKinds).toEqual(expect.arrayContaining(['composite', 'mix', 'loudness', 'encode']));
    expect(typeof summary.estimatedMemoryMb).toBe('number');
    expect(Number(summary.estimatedMemoryMb)).toBeGreaterThan(0);
    expect(summary.estimatedTimeSeconds).toBeNull();
  });

  it('plans a story without the reel-only nodes', async () => {
    const { exitCode, result } = await planJson(['examples/story-min'], repoRoot);
    expect(exitCode).toBe(0);
    const nodeIds = planNodes(result).map((node) => String(node.id));
    expect(nodeIds.some((nodeId) => nodeId.startsWith('matte'))).toBe(false);
    // The head track runs for a story too: camera and reframe read its
    // centre without a matte ancestor (task P8.09 finding 2).
    expect(nodeIds).toContain('head-track');
    expect(nodeIds).toContain('cut-plan');
  });

  it.each([
    ['examples/reel-min', 'reel'],
    ['examples/story-min', 'story'],
  ])('compiles %s into params every implemented run kind accepts', async (exampleDir, editKind) => {
    // A planned node whose params its kind rejects fails a real run at
    // CR-E4307; unit tests drive the kinds directly, so only this check
    // ties the compiler's output to each kind's strict params schema.
    const { exitCode, result } = await planJson([exampleDir], repoRoot);
    expect(exitCode).toBe(0);
    const registry = buildRunRegistry(editKind);
    const implemented = planNodes(result).filter((node) =>
      RUN_IMPLEMENTED_KIND_NAMES.has(String(node.kind)),
    );
    expect(implemented.length).toBeGreaterThan(0);
    const rejected = implemented.flatMap((node) => {
      const parsed = registry.require(String(node.kind)).params.safeParse(node.params);
      return parsed.success ? [] : [`${String(node.id)}: ${parsed.error.message}`];
    });
    expect(rejected).toEqual([]);
  });

  it('compiles mix, loudness and voice-enhance params their real node schemas accept (audit #1)', async () => {
    // These kinds are not in the run registry yet, so the check above
    // skips them; their compiled params used to fail the real strict
    // schemas (`{rate}` for mix, `{engine, device}` for voice-enhance)
    // and would stop the first real run at CR-E4307. The fixture reel
    // names the enhancement engine so all three kinds are planned.
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir, {
        presetYaml: [
          'version: 1',
          'extends: base/reel',
          'creator:',
          '  id: demo',
          'nodes:',
          '  voice-enhance:',
          '    engine: mossformer2',
          '    device: cuda',
          '',
        ].join('\n'),
        // A music bed plans the real music and mix kinds (task P6.09),
        // so this contract check covers both of them beside loudness
        // and voice-enhance.
        editYaml: [
          'version: 1',
          'kind: reel',
          'preset: demo/reel',
          'title: CLI fixture reel',
          'sources:',
          '  - id: A',
          '    path: footage/fixture.mov',
          'script: script.yaml',
          'takes:',
          '  from: auto',
          'segments:',
          '  - id: L01',
          '    source: A',
          '    in: 0.0',
          '    out: 4.2',
          'sound:',
          '  bed:',
          '    path: music/bed.mp3',
          'export:',
          '  - reel',
          '',
        ].join('\n'),
      });
      const { exitCode, envelope, result } = await planJson([fixtureDir], fixtureDir);
      expect(exitCode, JSON.stringify(envelope.findings)).toBe(0);
      const nodesByKind = new Map(planNodes(result).map((node) => [String(node.kind), node]));
      const contractSchemas = [
        ['music', MusicParamsSchema],
        ['mix', MixParamsSchema],
        ['loudness', LoudnessParamsSchema],
        ['voice-enhance', VoiceEnhanceParamsSchema],
      ] as const;
      for (const [kindName, paramsSchema] of contractSchemas) {
        const node = nodesByKind.get(kindName);
        expect(node, kindName).toBeDefined();
        const parsed = paramsSchema.safeParse(node?.params);
        expect(parsed.success, `${kindName}: ${parsed.error?.message ?? ''}`).toBe(true);
      }
      expect(MixParamsSchema.parse(nodesByKind.get('mix')?.params)).toMatchObject({
        underVoiceLu: 13,
        highpassHz: 40,
      });
      expect(VoiceEnhanceParamsSchema.parse(nodesByKind.get('voice-enhance')?.params)).toEqual({
        model: 'MossFormer2_SE_48K',
      });
      // The planned mix and loudness entries mirror the real kinds'
      // ports and heavy flag, so the compiled wiring holds once the
      // real kinds replace the planned ones.
      for (const realKind of [musicNode, mixNode, loudnessNode, exportNode, compositeNode]) {
        const plannedKind = plannedRegistry.require(realKind.kind);
        expect(plannedKind.inputs, realKind.kind).toEqual(realKind.inputs);
        expect(plannedKind.outputs, realKind.kind).toEqual(realKind.outputs);
        expect(plannedKind.resources.heavy, realKind.kind).toBe(realKind.resources.heavy);
        expect(plannedKind.resources.memoryMb, realKind.kind).toBe(realKind.resources.memoryMb);
      }
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('executes the compiled head-track slice through the run registry contract', async () => {
    // Task P8.09 finding 3: the compiled params must parse against the
    // strict kind the run registry registers, and that kind must produce
    // the head asset the plan promises. A compile-only check would miss
    // both the strict schema and the missing registry entry.
    const { exitCode, result } = await planJson(['examples/reel-min'], repoRoot);
    expect(exitCode).toBe(0);
    expect(RUN_IMPLEMENTED_KIND_NAMES.has('head-track')).toBe(true);
    const compiled = planNodes(result).find((node) => node.kind === 'head-track');
    expect(compiled).toBeDefined();
    if (compiled === undefined) {
      throw new Error('compiled reel-min plan must carry a head-track node');
    }
    const registered = buildRunRegistry('reel').require('head-track');
    expect(registered.outputs).toEqual({ video: 'video', head: 'json' });
    const params = HeadTrackParamsSchema.parse(registered.params.parse(compiled.params));

    const runDir = makeTempDir('cutwright-plan-head-track-');
    try {
      const videoPath = join(runDir, 'base.mp4');
      writeFileSync(videoPath, 'base-video-bytes');
      const input: Asset = {
        key: 'compiled-base-key',
        type: 'video',
        path: videoPath,
        sha256: 'a'.repeat(64),
        bytes: 16,
        producedBy: { node: 'base', kind: 'base', kindVersion: '1', inputs: [] },
      };
      const log: Logger = {
        debug: () => undefined,
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
      };
      const lock = (): Promise<{ path: string; release: () => Promise<void> }> =>
        Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
      const locks: Locks = { acquireHeavy: lock, acquireGpu: lock, acquireRunLock: lock };
      const findings: Finding[] = [];
      const runner: HeadTrackBridgeRunner = (options) => {
        const headPath = join(options.outDir, 'head.json');
        mkdirSync(options.outDir, { recursive: true });
        writeFileSync(headPath, '{"fps":30,"width":64,"height":64,"frames":[]}');
        return Promise.resolve({
          protocol: 1,
          ok: true,
          outputs: { head: headPath },
          findings: [],
          tool_version: '0.1.0',
        });
      };
      const context: NodeContext<typeof params> = {
        params,
        inputs: { video: input },
        tmpDir: join(runDir, 'tmp'),
        outDir: join(runDir, 'out'),
        rate: { num: 30, den: 1 },
        log,
        signal: new AbortController().signal,
        findings: {
          add: (finding: Finding): void => {
            findings.push(finding);
          },
        },
        locks,
      };

      // The base video is placeholder bytes, so a probe stub reports the
      // zero frames the fake head document measured.
      const probe: HeadTrackProbe = () =>
        Promise.resolve({ durationFrames: 0, findings: [] } as unknown as MediaProbe);
      const assets = await createHeadTrackNode(runner, probe).execute(context);

      expect(findings).toEqual([]);
      expect(assets.video).toBe(input);
      expect(assets.head.type).toBe('json');
    } finally {
      removeTempDir(runDir);
    }
  });

  it('plans a libass story with the install fonts directory', async () => {
    // The libass final encode needs the install assets/fonts folder:
    // plan passes it from the CLI repo root, so a libass preset plans
    // instead of failing CR-E4601 with an internal-API hint no user
    // can act on (task P3.08 review, finding 4).
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir, {
        presetYaml: [
          'version: 1',
          'extends: base/story',
          'creator:',
          '  id: demo',
          'captions:',
          '  engine: libass',
          '  style: band',
          '  font: Vazirmatn',
          '  weight: 800',
          '  words: [3, 5]',
          '  position:',
          '    marginV: 165',
          '',
        ].join('\n'),
        editYaml: [
          'version: 1',
          'kind: story',
          'preset: demo/reel',
          'title: Libass story plan',
          'sources:',
          '  - id: A',
          '    path: footage/fixture.mov',
          'script: script.yaml',
          'takes:',
          '  from: auto',
          'segments:',
          '  - id: L01',
          '    source: A',
          '    in: 0.0',
          '    out: 3.6',
          'export:',
          '  - story',
          '',
        ].join('\n'),
      });
      const { exitCode, envelope, result } = await planJson([fixtureDir], fixtureDir);
      expect(exitCode, JSON.stringify(envelope.findings)).toBe(0);
      expect(envelope.findings).toEqual([]);
      expect(planNodes(result).map((node) => node.id)).toContain('encode-final');
      // The exact folder matters, not just any non-blank directory
      // (task P3.08 fix round, finding 7): the burn resolves fonts
      // from the install assets/fonts folder under the CLI repo root.
      const encodeFinal = planNodes(result).find((node) => node.id === 'encode-final');
      const encodeFinalParams = asRecord(encodeFinal?.params, 'encode-final params');
      expect(encodeFinalParams.fontsDir).toBe(join(repoRoot, 'assets', 'fonts'));
      // Finding 11: the sorted font-content manifest rides into the
      // compiled encode params, so a swapped font file misses cache.
      const fontsManifest = asRecord(encodeFinalParams.fontsManifest, 'fonts manifest');
      expect(Object.keys(fontsManifest)).toContain('Vazirmatn-Regular.ttf');
      expect(fontsManifest['Vazirmatn-Regular.ttf']).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('refuses a libass plan when the install fonts folder holds no fonts', async () => {
    // Plan passes repoRoot/assets/fonts blindly today; a checkout
    // whose setup never fetched Vazirmatn must refuse here with the
    // setup hint instead of planning a burn that silently falls back
    // to a system font (task P3.08 review round 2, finding 7). The
    // fake install root symlinks the real base presets and carries
    // an empty assets/fonts folder.
    const fixtureDir = makeTempDir();
    const fakeRoot = makeTempDir();
    try {
      symlinkSync(join(repoRoot, 'presets'), join(fakeRoot, 'presets'));
      mkdirSync(join(fakeRoot, 'assets', 'fonts'), { recursive: true });
      writeWorkspaceFixture(fixtureDir, {
        presetYaml: [
          'version: 1',
          'extends: base/story',
          'creator:',
          '  id: demo',
          'captions:',
          '  engine: libass',
          '  style: band',
          '  font: Vazirmatn',
          '  weight: 800',
          '  words: [3, 5]',
          '  position:',
          '    marginV: 165',
          '',
        ].join('\n'),
        editYaml: [
          'version: 1',
          'kind: story',
          'preset: demo/reel',
          'title: Libass story without fonts',
          'sources:',
          '  - id: A',
          '    path: footage/fixture.mov',
          'script: script.yaml',
          'takes:',
          '  from: auto',
          'segments:',
          '  - id: L01',
          '    source: A',
          '    in: 0.0',
          '    out: 3.6',
          'export:',
          '  - story',
          '',
        ].join('\n'),
      });
      const captured = captureCli({ cwd: fixtureDir, repoRoot: fakeRoot });
      const exitCode = await runCli(['plan', fixtureDir, '--json'], captured.io);
      const envelope = parseEnvelopeJson(captured.stdoutText());
      expect(exitCode).not.toBe(0);
      expect(envelope.ok).toBe(false);
      const codes = envelope.findings.map((item) => item.code);
      expect(codes).toContain('CR-E4601');
      const fontsFinding = envelope.findings.find((item) => item.code === 'CR-E4601');
      expect(fontsFinding?.hint ?? '').toMatch(/setup\.sh/);
    } finally {
      removeTempDir(fixtureDir);
      removeTempDir(fakeRoot);
    }
  });

  it('explains every node with --explain', async () => {
    const { exitCode, result } = await planJson(['examples/reel-min', '--explain'], repoRoot);
    expect(exitCode).toBe(0);
    const explanation = asArray(result.explanation, 'plan explanation').map((entry, index) =>
      asRecord(entry, `explanation ${String(index)}`),
    );
    expect(explanation).toHaveLength(planNodes(result).length);
    for (const entry of explanation) {
      expect(entry.decision).toBe('will-run');
      expect(typeof entry.message).toBe('string');
    }
    const firstReasons = asArray(explanation[0]?.reasons, 'first reasons');
    expect(firstReasons).toContainEqual({ kind: 'no-previous-result' });
  });

  it('narrows the plan to a --target node and its ancestors', async () => {
    const full = await planJson(['examples/reel-min'], repoRoot);
    const fullNodeIds = planNodes(full.result).map((node) => String(node.id));

    const { exitCode, result } = await planJson(
      ['examples/reel-min', '--target', 'cut-plan'],
      repoRoot,
    );
    expect(exitCode).toBe(0);
    const targetedIds = planNodes(result).map((node) => String(node.id));
    expect(targetedIds).toContain('cut-plan');
    expect(targetedIds).toContain('ingest:source-A');
    expect(targetedIds.length).toBeLessThan(fullNodeIds.length);
    const selected = asArray(result.selectedNodes, 'selectedNodes').map(String);
    expect(selected).toEqual(targetedIds);
  });

  it('resolves an asset-key --target to its producing node (finding 13)', async () => {
    const byAsset = await planJson(
      ['examples/reel-min', '--target', 'cut-plan:timeline'],
      repoRoot,
    );
    expect(byAsset.exitCode).toBe(0);
    const assetTargetedIds = planNodes(byAsset.result).map((node) => String(node.id));
    expect(assetTargetedIds).toContain('cut-plan');
    expect(assetTargetedIds).toContain('ingest:source-A');

    const byNode = await planJson(['examples/reel-min', '--target', 'cut-plan'], repoRoot);
    const nodeTargetedIds = planNodes(byNode.result).map((node) => String(node.id));
    expect(assetTargetedIds).toEqual(nodeTargetedIds);

    // Per-source asset keys carry two colons; the longest node-id
    // prefix still resolves to the producing node.
    const byPerSourceAsset = await planJson(
      ['examples/reel-min', '--target', 'ingest:source-A:video'],
      repoRoot,
    );
    expect(byPerSourceAsset.exitCode).toBe(0);
    expect(planNodes(byPerSourceAsset.result).map((node) => String(node.id))).toEqual([
      'ingest:source-A',
    ]);
  });

  it('rejects an unknown --target', async () => {
    const { exitCode, envelope } = await planJson(
      ['examples/reel-min', '--target', 'no-such-node'],
      repoRoot,
    );
    expect(exitCode).toBe(1);
    expect(envelope.findings.map((item) => item.code)).toContain('CR-E4204');
  });

  it('loads an external segments file before compiling', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir, {
        editYaml: [
          'version: 1',
          'kind: reel',
          'preset: demo/reel',
          'title: External segments plan',
          'sources:',
          '  - id: A',
          '    path: footage/fixture.mov',
          'script: script.yaml',
          'segments: segments.yaml',
          'export:',
          '  - reel',
          '',
        ].join('\n'),
        extraFiles: {
          'segments.yaml':
            '- id: L01\n  source: A\n  in: 0.0\n  out: 4.2\n- id: L02\n  source: A\n  in: 5.0\n  out: 9.5\n',
        },
      });
      const { exitCode, envelope, result } = await planJson([fixtureDir], fixtureDir);
      expect(exitCode, JSON.stringify(envelope.findings)).toBe(0);
      expect(planNodes(result).length).toBeGreaterThan(10);
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('merges edit overrides into the preset before compiling', async () => {
    const fixtureDir = makeTempDir();
    try {
      // An fps of 0 is invalid in a complete preset: the plan must fail
      // while resolving the preset (CR-E1104), which proves the overrides
      // layer reached resolvePreset instead of being dropped on the way.
      writeWorkspaceFixture(fixtureDir, {
        editYaml: [
          'version: 1',
          'kind: reel',
          'preset: demo/reel',
          'title: Bad overrides reel',
          'sources:',
          '  - id: A',
          '    path: footage/fixture.mov',
          'segments:',
          '  - id: L01',
          '    source: A',
          '    in: 0.0',
          '    out: 4.2',
          'export:',
          '  - reel',
          'overrides:',
          '  format:',
          '    fps: 0',
          '',
        ].join('\n'),
      });
      const { exitCode, envelope } = await planJson([fixtureDir], fixtureDir);
      expect(exitCode).toBe(1);
      expect(envelope.findings.map((item) => item.code)).toContain('CR-E1104');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('reports compile errors with their edit key path', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir, {
        editYaml: [
          'version: 1',
          'kind: reel',
          'preset: demo/reel',
          'title: Unknown source reel',
          'sources:',
          '  - id: A',
          '    path: footage/fixture.mov',
          'segments:',
          '  - id: L01',
          '    source: Z',
          '    in: 0.0',
          '    out: 4.2',
          'export:',
          '  - reel',
          '',
        ].join('\n'),
      });
      const { exitCode, envelope } = await planJson([fixtureDir], fixtureDir);
      expect(exitCode).toBe(1);
      const compileFinding = envelope.findings.find((item) => item.code === 'CR-E4601');
      expect(compileFinding?.location?.keyPath).toBe('segments[0].source');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('reports a missing edit path', async () => {
    const missingPath = join(makeTempDir(), 'no-such-edit');
    const { exitCode, envelope } = await planJson([missingPath], repoRoot);
    expect(exitCode).toBe(1);
    expect(envelope.findings.map((item) => item.code)).toEqual(['CR-E8002']);
  });

  it('explains only the selected nodes when --target and --explain combine', async () => {
    const { exitCode, result } = await planJson(
      ['examples/reel-min', '--target', 'cut-plan', '--explain'],
      repoRoot,
    );
    expect(exitCode).toBe(0);
    const explanation = asArray(result.explanation, 'targeted explanation');
    expect(explanation).toHaveLength(planNodes(result).length);
    expect(planNodes(result).length).toBeLessThan(20);
  });

  it('rejects a non-edit file target', async () => {
    const { exitCode, envelope } = await planJson(['examples/reel-min/script.yaml'], repoRoot);
    expect(exitCode).toBe(1);
    expect(envelope.findings.map((item) => item.code)).toEqual(['CR-E1104']);
  });

  it('rejects a folder without edit.yaml', async () => {
    const fixtureDir = makeTempDir();
    try {
      const { exitCode, envelope } = await planJson([fixtureDir], fixtureDir);
      expect(exitCode).toBe(1);
      expect(envelope.findings.map((item) => item.code)).toEqual(['CR-E8002']);
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('reports a missing external segments file before compiling', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir, {
        editYaml: [
          'version: 1',
          'kind: reel',
          'preset: demo/reel',
          'title: Missing segments plan',
          'sources:',
          '  - id: A',
          '    path: footage/fixture.mov',
          'segments: missing-segments.yaml',
          'export:',
          '  - reel',
          '',
        ].join('\n'),
        scriptYaml: '',
      });
      const { exitCode, envelope } = await planJson([fixtureDir], fixtureDir);
      expect(exitCode).toBe(1);
      const segmentsFinding = envelope.findings.find((item) => item.code === 'CR-E8002');
      expect(segmentsFinding?.location?.keyPath).toBe('segments');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('shows the compile key path in human mode', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir, {
        editYaml: [
          'version: 1',
          'kind: reel',
          'preset: demo/reel',
          'title: Unknown source human reel',
          'sources:',
          '  - id: A',
          '    path: footage/fixture.mov',
          'segments:',
          '  - id: L01',
          '    source: Z',
          '    in: 0.0',
          '    out: 4.2',
          'export:',
          '  - reel',
          '',
        ].join('\n'),
      });
      const captured = captureCli({ cwd: fixtureDir });
      const exitCode = await runCli(['plan', fixtureDir], captured.io);
      expect(exitCode).toBe(1);
      expect(captured.stdoutText()).toContain('CR-E4601');
      expect(captured.stdoutText()).toContain('[segments[0].source]');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('prints the numbered node list in human mode', async () => {
    const captured = captureCli({ cwd: repoRoot });
    const exitCode = await runCli(['plan', 'examples/reel-min'], captured.io);
    expect(exitCode).toBe(0);
    const output = captured.stdoutText();
    expect(output).toContain('1. ingest:source-A (ingest)');
    expect(output).toContain('plan: ok');
  });
});
