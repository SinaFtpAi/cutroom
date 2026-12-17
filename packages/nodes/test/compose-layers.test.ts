import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Asset, Finding, NodeContext } from '@cutwright/core';
import { CutwrightError, NodeKindRegistry, buildPlan, executePlan } from '@cutwright/core';
import { materializeLayerProject } from '@cutwright/graphics';
import { stringifyYamlValue } from '@cutwright/schema';
import type { BlockManifest } from '@cutwright/schema';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  COMPOSE_LAYERS_MEMORY_MB,
  ComposeLayersParamsSchema,
  blockMatchesPatterns,
  createComposeLayersNode,
  composeLayersNode,
  discoverBlockSources,
} from '../src/compose-layers.js';
import type { ComposeLayersParams } from '../src/compose-layers.js';
import { createCuesNode } from '../src/cues.js';
import type { CuesParams } from '../src/cues.js';

/**
 * The `compose-layers` node kind (task P5.04): wraps the graphics
 * layer generator, resolving cues and timeline from the `cues` and
 * `captions` assets (params win when supplied), discovering blocks
 * from the wired blocks folders, and stamping one `composition`
 * asset per layer (`back`, `front`, `wall`, `full`). These tests pin
 * the per-layer split, the asset contents, the params the compiler
 * already emits, and the cache-key file list.
 */

/** Repository root, resolved from this test file (`packages/nodes/test/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/** Scratch folders created by one test, removed after it. */
const scratchDirs: string[] = [];

/**
 * Creates one empty scratch folder for node inputs and outputs.
 *
 * @returns The folder path.
 */
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cutwright-compose-node-'));
  scratchDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The node copies the built runtime bundle into every layer page, so
// build it once here (the same build the runtime tests run).
beforeAll(() => {
  execFileSync('pnpm', ['--filter', '@cutwright/graphics', 'run', 'build:runtime'], {
    cwd: repoRoot,
    stdio: 'pipe',
    timeout: 120_000,
  });
}, 180_000);

/**
 * One recorded log call from the context logger stub.
 */
interface RecordedLog {
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
  meta: Record<string, unknown> | undefined;
}

/**
 * Builds a node context with recording log and findings sinks.
 *
 * @param params - Already-parsed node params.
 * @param inputs - Input assets by port name.
 * @returns The context plus recorded logs, findings, and folders.
 */
function makeContext(
  params: ComposeLayersParams,
  inputs: Record<string, Asset>,
): {
  ctx: NodeContext<ComposeLayersParams>;
  logs: RecordedLog[];
  findings: Finding[];
  tmpDir: string;
  outDir: string;
} {
  const root = scratchDir();
  const tmpDir = join(root, 'tmp');
  const outDir = join(root, 'out');
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const logs: RecordedLog[] = [];
  const findings: Finding[] = [];
  const record =
    (level: RecordedLog['level']) =>
    (message: string, meta?: Record<string, unknown>): void => {
      logs.push({ level, message, meta });
    };
  const lock = (): Promise<{ path: string; release: () => Promise<void> }> =>
    Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
  const ctx: NodeContext<ComposeLayersParams> = {
    params,
    inputs,
    tmpDir,
    outDir,
    rate: { num: 30, den: 1 },
    log: {
      debug: record('debug'),
      info: record('info'),
      warn: record('warn'),
      error: record('error'),
    },
    signal: new AbortController().signal,
    findings: {
      add: (finding: Finding): void => {
        findings.push(finding);
      },
    },
    locks: {
      acquireHeavy: lock,
      acquireGpu: lock,
      acquireRunLock: lock,
    },
  };
  return { ctx, logs, findings, tmpDir, outDir };
}

/**
 * Writes one JSON asset document and stamps it as an input asset.
 *
 * @param document - JSON document to write.
 * @param portType - Asset type the node declares for the port.
 * @param nodeName - Producing node name for provenance.
 * @returns The input asset.
 */
function jsonAsset(document: unknown, portType: Asset['type'], nodeName: string): Asset {
  const dir = scratchDir();
  const path = join(dir, `${nodeName}.json`);
  writeFileSync(path, `${JSON.stringify(document)}\n`, 'utf8');
  return {
    key: `${nodeName}-key`,
    type: portType,
    path,
    sha256: 'a'.repeat(64),
    bytes: 32,
    producedBy: { node: nodeName, kind: nodeName, kindVersion: '1', inputs: [] },
  };
}

/**
 * Writes one temporary block folder with a native-variables
 * composition, mirroring the discovery layout the generator reads.
 *
 * @param blocksRoot - Folder holding block groups.
 * @param blockName - Block name with segments joined by `/`.
 * @param layers - Layers the manifest allows.
 * @param compositionId - Composition id declared by the page.
 */
function writeBlock(
  blocksRoot: string,
  blockName: string,
  layers: readonly string[],
  compositionId: string,
): void {
  const directory = join(blocksRoot, ...blockName.split('/'));
  mkdirSync(directory, { recursive: true });
  const manifest = {
    version: 1,
    name: blockName,
    description: 'Temporary block written by the P5.04 compose tests.',
    layer: [...layers],
    duration: { min_s: 0.6, default: 2 },
    variables: [{ id: 'value', type: 'string', default: 'x' }],
    composition: 'index.html',
  };
  writeFileSync(join(directory, 'block.yaml'), stringifyYamlValue(manifest), 'utf8');
  writeFileSync(
    join(directory, 'index.html'),
    [
      '<!doctype html>',
      '<html lang="en">',
      '<head><meta charset="utf-8"></head>',
      '<body>',
      `<div id="root" data-composition-id="${compositionId}" data-start="0" data-duration="2" data-width="1080" data-height="1920">`,
      '<span data-var-text="value">x</span>',
      '</div>',
      '</html>',
      '',
    ].join('\n'),
    'utf8',
  );
}

/**
 * The resolved cues the `cues` asset carries: one back counter cue
 * and one front stat cue, both starting on the L04 spoken word.
 *
 * @returns The cues asset document.
 */
function cuesDocument(): unknown {
  return {
    rate: { num: 30, den: 1 },
    palette: { brand: '#ff8800' },
    cues: [
      {
        block: 'series/counter',
        layer: 'back',
        startFrame: 210,
        endFrame: 270,
        durationFrames: 60,
        vars: { value: '1400' },
        cueIndex: 0,
      },
      {
        block: 'starter/stat-counter',
        layer: 'front',
        startFrame: 210,
        endFrame: 330,
        durationFrames: 120,
        vars: { value: '۱۴۰۰' },
        cueIndex: 1,
      },
    ],
  };
}

/**
 * The captions asset document carrying the frame-space timeline the
 * generator writes into each layer's `data.js`.
 *
 * @returns The captions asset document.
 */
function captionsDocument(): unknown {
  return {
    segments: [{ id: 'L04', startFrame: 180, endFrame: 300 }],
    words: [{ segmentId: 'L04', text: '۱۴۰۰', startFrame: 210, endFrame: 225 }],
    captions: [{ seg: 'L04', text: 'caption group' }],
  };
}

/**
 * Builds the wired fixture: two blocks, a fonts folder holding the
 * real Vazirmatn regular font, and the params naming both roots.
 *
 * @returns The blocks root, fonts folder, and base params.
 */
function wiredFixture(): {
  blocksRoot: string;
  fontsDir: string;
  params: ComposeLayersParams;
} {
  const root = scratchDir();
  const blocksRoot = join(root, 'blocks');
  writeBlock(blocksRoot, 'series/counter', ['back', 'front'], 'series-counter');
  writeBlock(blocksRoot, 'starter/stat-counter', ['front'], 'starter-stat-counter');
  const fontsDir = join(root, 'fonts');
  mkdirSync(fontsDir, { recursive: true });
  copyFileSync(
    join(repoRoot, 'assets/fonts/Vazirmatn-Regular.ttf'),
    join(fontsDir, 'Vazirmatn-Regular.ttf'),
  );
  return {
    blocksRoot,
    fontsDir,
    params: {
      workspaceBlocksDir: blocksRoot,
      fontsDir,
      blocks: ['series/*', 'starter/*'],
      palette: { brand: '#ff8800' },
    },
  };
}

/**
 * Writes one block folder from an explicit manifest and composition
 * text, for the media-and-effects chain fixture.
 *
 * @param blocksRoot - Folder holding block groups.
 * @param manifest - Manifest to write as `block.yaml`.
 * @param compositionRelativePath - Composition path inside the folder.
 * @param compositionText - Composition source text.
 */
function writeManifestBlock(
  blocksRoot: string,
  manifest: BlockManifest,
  compositionRelativePath: string,
  compositionText: string,
): void {
  const directory = join(blocksRoot, ...manifest.name.split('/'));
  mkdirSync(join(directory, ...compositionRelativePath.split('/').slice(0, -1)), {
    recursive: true,
  });
  writeFileSync(join(directory, 'block.yaml'), stringifyYamlValue(manifest), 'utf8');
  writeFileSync(join(directory, ...compositionRelativePath.split('/')), compositionText, 'utf8');
}

describe('compose-layers node (P5.04)', () => {
  it('accepts the params shape the compiler already emits', () => {
    expect(ComposeLayersParamsSchema.parse({ blocks: ['series/*'], palette: {} })).toMatchObject({
      blocks: ['series/*'],
    });
    expect(COMPOSE_LAYERS_MEMORY_MB).toBe(512);
    expect(composeLayersNode.kind).toBe('compose-layers');
    // Output can now carry effects, sounds, and staged media, so
    // the kind version bumps past the pre-P5.13 '1' (fix round 11).
    expect(composeLayersNode.version).toBe('2');
    expect(createComposeLayersNode().outputs).toEqual({
      back: 'composition',
      front: 'composition',
      wall: 'composition',
      full: 'composition',
    });
  });

  it('generates one stamped composition per layer, split by cue layer', async () => {
    const { params } = wiredFixture();
    const cues = jsonAsset(cuesDocument(), 'cues', 'cues');
    const captions = jsonAsset(captionsDocument(), 'captions', 'captions');
    const { ctx, tmpDir } = makeContext(params, { cues, captions });
    const assets = await composeLayersNode.execute(ctx);
    expect(Object.keys(assets).sort()).toEqual(['back', 'front', 'full', 'wall']);
    for (const layer of ['back', 'front', 'wall', 'full'] as const) {
      const asset = assets[layer];
      expect(asset.type).toBe('composition');
      // The executor publishes only files inside tmpDir, so the node
      // stamps one bundled page per layer there (fix round, finding 1).
      expect(asset.path).toBe(join(tmpDir, 'stage', layer, `${layer}.html`));
      expect(existsSync(asset.path)).toBe(true);
      expect(asset.producedBy.kind).toBe('compose-layers');
      expect(asset.producedBy.inputs).toContain(cues.key);
      expect(asset.producedBy.inputs).toContain(captions.key);
      expect(asset.sha256).toMatch(/^[0-9a-f]{64}$/);
      // The page carries the whole project after a cache hit
      // materialises this one file: materializing restores the stage.
      const projectDir = join(scratchDir(), 'project', layer);
      materializeLayerProject(asset.path, projectDir);
      expect(existsSync(join(projectDir, 'data.js'))).toBe(true);
      expect(existsSync(join(projectDir, 'runtime.js'))).toBe(true);
      expect(existsSync(join(projectDir, 'index.html'))).toBe(true);
    }
    const backPage = readFileSync(assets.back.path, 'utf8');
    expect(backPage).toContain('data-composition-id="back-layer"');
    expect(backPage).toContain('series-counter');
    expect(backPage).not.toContain('starter-stat-counter');
    const frontPage = readFileSync(assets.front.path, 'utf8');
    expect(frontPage).toContain('starter-stat-counter');
    expect(frontPage).not.toContain('series-counter');
    // Empty layers still get valid pages with their own root ids.
    expect(readFileSync(assets.wall.path, 'utf8')).toContain('data-composition-id="wall-layer"');
    expect(readFileSync(assets.full.path, 'utf8')).toContain('data-composition-id="full-layer"');
    // The timeline and palette ride in the inlined data for block scripts.
    expect(backPage).toContain('#ff8800');
    expect(backPage).toContain('۱۴۰۰');
    expect(backPage).toContain('caption group');
    // The payload carries the copied blocks and fonts for P5.09.
    const backProject = join(scratchDir(), 'back-project');
    materializeLayerProject(assets.back.path, backProject);
    expect(existsSync(join(backProject, 'blocks', 'series', 'counter', 'index.html'))).toBe(true);
    expect(existsSync(join(backProject, 'fonts', 'Vazirmatn-Regular.ttf'))).toBe(true);
  });

  it('lets params cues and timeline win over the asset documents', async () => {
    const { params } = wiredFixture();
    const cues = jsonAsset({ cues: [] }, 'cues', 'cues');
    const captions = jsonAsset({ segments: [], words: [] }, 'captions', 'captions');
    const { ctx } = makeContext(
      {
        ...params,
        cues: [
          {
            block: 'series/counter',
            layer: 'back',
            startFrame: 30,
            endFrame: 90,
            vars: { value: 'from-params' },
          },
        ],
        segments: [{ id: 'L01', startFrame: 0, endFrame: 120 }],
        words: [{ segmentId: 'L01', text: 'params', startFrame: 30, endFrame: 45 }],
        totalFrames: 120,
      },
      { cues, captions },
    );
    const assets = await composeLayersNode.execute(ctx);
    const backPage = readFileSync(assets.back.path, 'utf8');
    expect(backPage).toContain('from-params');
    expect(backPage).toContain('data-start="1"');
  });

  it('reports a missing cues input instead of generating empty layers', async () => {
    const { params } = wiredFixture();
    const captions = jsonAsset(captionsDocument(), 'captions', 'captions');
    const { ctx } = makeContext(params, { captions });
    await expect(composeLayersNode.execute(ctx)).rejects.toBeInstanceOf(CutwrightError);
  });

  it('forwards an unknown-block generator finding to the sink and throws it', async () => {
    const cues = jsonAsset(
      {
        cues: [
          {
            block: 'series/missing',
            layer: 'back',
            startFrame: 0,
            endFrame: 60,
            vars: {},
          },
        ],
      },
      'cues',
      'cues',
    );
    const captions = jsonAsset(
      { segments: [{ id: 'L01', startFrame: 0, endFrame: 120 }], words: [] },
      'captions',
      'captions',
    );
    const { ctx, findings } = makeContext({}, { cues, captions });
    await expect(composeLayersNode.execute(ctx)).rejects.toBeInstanceOf(CutwrightError);
    expect(findings.some((finding) => finding.code === 'CR-E6110')).toBe(true);
  });

  it('lists block and font files for the cache key and tolerates bad params', () => {
    const { blocksRoot, fontsDir } = wiredFixture();
    const files = composeLayersNode.paramFilePaths?.({
      workspaceBlocksDir: blocksRoot,
      fontsDir,
    });
    expect(files).toContain(join(blocksRoot, 'series/counter/block.yaml'));
    expect(files).toContain(join(blocksRoot, 'series/counter/index.html'));
    expect(files).toContain(join(fontsDir, 'Vazirmatn-Regular.ttf'));
    // Generation copies the whole block folder, so an extra file (a
    // changed CSS, script, image, or font) joins the cache key
    // (fix round, finding 2).
    const extraFile = join(blocksRoot, 'series/counter/assets/note.txt');
    mkdirSync(dirname(extraFile), { recursive: true });
    writeFileSync(extraFile, 'block-version-1\n', 'utf8');
    expect(
      composeLayersNode.paramFilePaths?.({ workspaceBlocksDir: blocksRoot, fontsDir }),
    ).toContain(extraFile);
    // With no folders in params the built runtime bundle (built in
    // beforeAll above) still hashes; non-object params yield none.
    expect(composeLayersNode.paramFilePaths?.({})).toEqual([
      join(repoRoot, 'packages/graphics/runtime/dist/index.js'),
    ]);
    expect(composeLayersNode.paramFilePaths?.('garbage')).toEqual([]);
    expect(composeLayersNode.paramFilePaths?.(undefined)).toEqual([]);
  });

  it('re-executes after an extra block file changes and serves a cache hit as one bundled page', async () => {
    const { blocksRoot, params } = wiredFixture();
    const cues = jsonAsset(cuesDocument(), 'cues', 'cues');
    const captions = jsonAsset(captionsDocument(), 'captions', 'captions');
    const root = scratchDir();
    const editDir = join(root, 'edit');
    const cacheRootDir = join(root, 'cache');
    mkdirSync(editDir, { recursive: true });
    // Counting executions proves the second run is served from the
    // cache rather than regenerated.
    let executions = 0;
    const countingNode: typeof composeLayersNode = {
      ...composeLayersNode,
      execute: (ctx) => {
        executions += 1;
        return composeLayersNode.execute(ctx);
      },
    };
    const registry = new NodeKindRegistry([countingNode]);
    const plan = buildPlan(
      [
        {
          id: 'compose',
          kind: 'compose-layers',
          params,
          inputs: { cues: 'cues-ext', captions: 'captions-ext' },
        },
      ],
      registry,
      {
        externalAssets: [
          { key: 'cues-ext', type: 'cues', sha256: cues.sha256 },
          { key: 'captions-ext', type: 'captions', sha256: captions.sha256 },
        ],
      },
    );
    const inputAssets: Readonly<Record<string, Asset>> = {
      'cues-ext': { ...cues, key: 'cues-ext' },
      'captions-ext': { ...captions, key: 'captions-ext' },
    };
    const silentLogger = {
      debug: (): void => undefined,
      info: (): void => undefined,
      warn: (): void => undefined,
      error: (): void => undefined,
    };
    const runPlan = (workDirName: string, runId: string) =>
      executePlan(plan, {
        registry,
        editDir,
        workDir: join(root, workDirName),
        runId,
        cacheRootDir,
        jobs: 1,
        memoryBudgetMb: 1024,
        rate: { num: 30, den: 1 },
        log: silentLogger,
        now: () => '2026-12-14T00:00:00.000Z',
        inputAssets,
      });

    // An extra block file (not block.yaml, not the composition) the
    // generator copies with the block folder; the third run edits it.
    const blockStyle = join(blocksRoot, 'series/counter/assets/style.css');
    mkdirSync(dirname(blockStyle), { recursive: true });
    writeFileSync(blockStyle, '.counter { color: #111111; }\n', 'utf8');

    const first = await runPlan('work-1', 'compose-run-1');
    expect(first.exitCode).toBe(0);
    expect(executions).toBe(1);
    const firstKey = first.state.nodes.compose?.cacheKey;
    expect(firstKey).toMatch(/^[0-9a-f]{64}$/);
    const firstBack = first.assets['compose:back'];
    expect(firstBack).toBeDefined();
    if (firstBack === undefined) {
      return;
    }
    // A real execution publishes the bundled page inside the work
    // folder, which publishOutputs accepts (fix round, finding 1).
    expect(firstBack.path.startsWith(join(root, 'work-1'))).toBe(true);
    expect(readFileSync(firstBack.path, 'utf8')).toContain('cutwright-layer-project');

    // A second run in a fresh work folder is a cache hit: only the
    // bundled page materializes, and it must still carry the project.
    const second = await runPlan('work-2', 'compose-run-2');
    expect(second.exitCode).toBe(0);
    expect(executions).toBe(1);
    expect(second.state.nodes.compose?.cacheKey).toBe(firstKey);
    const secondBack = second.assets['compose:back'];
    expect(secondBack?.sha256).toBe(firstBack.sha256);
    if (secondBack !== undefined) {
      const projectDir = join(root, 'cache-hit-project');
      materializeLayerProject(secondBack.path, projectDir);
      expect(existsSync(join(projectDir, 'data.js'))).toBe(true);
      expect(existsSync(join(projectDir, 'runtime.js'))).toBe(true);
      expect(existsSync(join(projectDir, 'blocks', 'series', 'counter', 'index.html'))).toBe(true);
      expect(existsSync(join(projectDir, 'fonts', 'Vazirmatn-Regular.ttf'))).toBe(true);
      const frontDir = join(root, 'cache-hit-front-project');
      const secondFront = second.assets['compose:front'];
      expect(secondFront).toBeDefined();
      if (secondFront !== undefined) {
        materializeLayerProject(secondFront.path, frontDir);
        expect(existsSync(join(frontDir, 'blocks', 'starter', 'stat-counter', 'index.html'))).toBe(
          true,
        );
      }
    }

    // Editing the extra block file changes the cache key, so the third
    // run executes instead of reusing the stale stage (finding 2).
    writeFileSync(blockStyle, '.counter { color: #222222; }\n', 'utf8');
    const third = await runPlan('work-3', 'compose-run-3');
    expect(third.exitCode).toBe(0);
    expect(executions).toBe(2);
    const thirdKey = third.state.nodes.compose?.cacheKey;
    expect(thirdKey).toMatch(/^[0-9a-f]{64}$/);
    expect(thirdKey).not.toBe(firstKey);
    const thirdBack = third.assets['compose:back'];
    expect(thirdBack?.sha256).not.toBe(firstBack.sha256);
    if (thirdBack !== undefined) {
      const editedDir = join(root, 'edited-project');
      materializeLayerProject(thirdBack.path, editedDir);
      expect(
        readFileSync(join(editedDir, 'blocks', 'series', 'counter', 'assets', 'style.css'), 'utf8'),
      ).toContain('#222222');
    }
  });

  it('is deterministic: two runs stamp identical layer pages', async () => {
    const { params } = wiredFixture();
    const runOnce = async (): Promise<string> => {
      const cues = jsonAsset(cuesDocument(), 'cues', 'cues');
      const captions = jsonAsset(captionsDocument(), 'captions', 'captions');
      const { ctx } = makeContext(params, { cues, captions });
      const assets = await composeLayersNode.execute(ctx);
      return readFileSync(assets.front.path, 'utf8');
    };
    expect(await runOnce()).toBe(await runOnce());
  });

  it('stages cue media and mounts effects through the cues-to-compose chain (fix round findings 2, 3, 10)', async () => {
    const root = scratchDir();
    const blocksRoot = join(root, 'blocks');
    const brollBytes = 'fake-broll-bytes';
    const brollHash = createHash('sha256').update(brollBytes, 'utf8').digest('hex');
    const brollManifest: BlockManifest = {
      version: 1,
      name: 'series/broll-card',
      description: 'Shows a b-roll clip with a whoosh.',
      layer: ['full'],
      duration: { min_s: 0.6, default: 2 },
      variables: [{ id: 'brollClip', type: 'media' }],
      sounds: [{ id: 'whoosh', gain_db: -12 }],
      composition: 'index.html',
    };
    const shakeManifest: BlockManifest = {
      version: 1,
      name: 'registry/camera-shake',
      description: 'Shakes the scene.',
      layer: ['full'],
      duration: { min_s: 0.2, default: 1 },
      variables: [{ id: 'strength', type: 'number', default: 4 }],
      composition: 'compositions/components/camera-shake.html',
    };
    const brollComposition = [
      '<!doctype html>',
      '<html lang="en"><head><meta charset="utf-8"></head><body>',
      '<div id="root" data-composition-id="broll-card" data-start="0" data-duration="2" data-width="1080" data-height="1920">',
      '<video id="broll" data-var-src="brollClip"></video>',
      '<audio id="whoosh" src="whoosh.wav"></audio>',
      '</div>',
      '</body></html>',
      '',
    ].join('\n');
    const shakeComposition = [
      '<!doctype html>',
      '<html><head><style>#shake-layer { color: red; }</style></head><body>',
      '<div id="shake-root" data-composition-id="camera-shake" data-start="0" data-duration="2" data-width="1080" data-height="1920">',
      '<div id="shake-layer"></div>',
      '</div>',
      '</body></html>',
      '',
    ].join('\n');
    writeManifestBlock(blocksRoot, brollManifest, 'index.html', brollComposition);
    writeManifestBlock(blocksRoot, shakeManifest, shakeManifest.composition, shakeComposition);
    const mediaRoot = join(root, 'store');
    mkdirSync(join(mediaRoot, 'broll'), { recursive: true });
    writeFileSync(join(mediaRoot, 'broll/clip.mp4'), brollBytes, 'utf8');

    // The cues node resolves the cue (media hash, effect defaults)
    // and writes cues.json; compose-layers consumes that asset.
    const captions = jsonAsset({ segments: [], words: [], captions: [] }, 'captions', 'captions');
    const cuesRoot = scratchDir();
    const cuesTmpDir = join(cuesRoot, 'tmp');
    mkdirSync(cuesTmpDir, { recursive: true });
    const noopLock = (): Promise<{ path: string; release: () => Promise<void> }> =>
      Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
    const silentLog = {
      debug: (): void => undefined,
      info: (): void => undefined,
      warn: (): void => undefined,
      error: (): void => undefined,
    };
    const cuesParams: CuesParams = {
      cues: [
        {
          block: 'series/broll-card',
          at: { frame: 210 },
          layer: 'full',
          vars: { brollClip: brollHash },
          effects: [{ component: 'camera-shake', vars: { strength: 9 } }],
        },
      ],
      segments: [{ id: 'L04', startFrame: 180, endFrame: 300 }],
      words: [{ segmentId: 'L04', text: 'word', startFrame: 210, endFrame: 225 }],
      markers: [],
      manifests: [brollManifest, shakeManifest],
      rate: { num: 30, den: 1 },
    };
    const cuesCtx: NodeContext<CuesParams> = {
      params: cuesParams,
      inputs: { captions },
      tmpDir: cuesTmpDir,
      outDir: join(cuesRoot, 'out'),
      rate: { num: 30, den: 1 },
      log: silentLog,
      signal: new AbortController().signal,
      findings: {
        add: (): void => undefined,
      },
      locks: { acquireHeavy: noopLock, acquireGpu: noopLock, acquireRunLock: noopLock },
    };
    const cuesResult = await createCuesNode().execute(cuesCtx);
    const cuesDocumentText = readFileSync(cuesResult.cues.path, 'utf8');
    expect(cuesDocumentText).toContain('camera-shake');

    const composeParams: ComposeLayersParams = {
      workspaceBlocksDir: blocksRoot,
      mediaStore: { [brollHash]: { path: 'broll/clip.mp4' } },
      mediaRoot,
    };
    const { ctx } = makeContext(composeParams, { cues: cuesResult.cues, captions });
    const assets = await composeLayersNode.execute(ctx);
    const projectDir = join(root, 'project-full');
    materializeLayerProject(assets.full.path, projectDir);
    const page = readFileSync(join(projectDir, 'index.html'), 'utf8');
    expect(page).toContain(`media/${brollHash}/clip.mp4`);
    expect(page).not.toContain(`"brollClip":"${brollHash}"`);
    expect(page).toContain('id="cue-0-effect-0-camera-shake"');
    expect(readFileSync(join(projectDir, 'media', brollHash, 'clip.mp4'), 'utf8')).toBe(brollBytes);
    const dataText = readFileSync(join(projectDir, 'data.js'), 'utf8');
    expect(dataText).toContain('whoosh');
    expect(dataText).toContain('cue-0-effect-0-camera-shake');
  });

  it('shares one block filter where omitted patterns admit all and an empty list admits none', () => {
    expect(blockMatchesPatterns('series/counter', undefined)).toBe(true);
    expect(blockMatchesPatterns('series/counter', [])).toBe(false);
    expect(blockMatchesPatterns('series/counter', ['series/*'])).toBe(true);
    expect(blockMatchesPatterns('series/counter', ['starter/*'])).toBe(false);
    const root = scratchDir();
    const blocksRoot = join(root, 'blocks');
    writeBlock(blocksRoot, 'series/counter', ['back', 'front'], 'series-counter');
    expect([...discoverBlockSources({ workspaceBlocksDir: blocksRoot }).keys()]).toEqual([
      'series/counter',
    ]);
    expect([
      ...discoverBlockSources({ workspaceBlocksDir: blocksRoot, blocks: [] }).keys(),
    ]).toEqual([]);
    expect([
      ...discoverBlockSources({ workspaceBlocksDir: blocksRoot, blocks: ['series/*'] }).keys(),
    ]).toEqual(['series/counter']);
  });
});
