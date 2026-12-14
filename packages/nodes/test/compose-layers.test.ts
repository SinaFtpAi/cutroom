import { execFileSync } from 'node:child_process';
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

import type { Asset, Finding, NodeContext } from '@cutroom/core';
import { CutroomError } from '@cutroom/core';
import { stringifyYamlValue } from '@cutroom/schema';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  COMPOSE_LAYERS_MEMORY_MB,
  ComposeLayersParamsSchema,
  createComposeLayersNode,
  composeLayersNode,
} from '../src/compose-layers.js';
import type { ComposeLayersParams } from '../src/compose-layers.js';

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
  const dir = mkdtempSync(join(tmpdir(), 'cutroom-compose-node-'));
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
  execFileSync('pnpm', ['--filter', '@cutroom/graphics', 'run', 'build:runtime'], {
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

describe('compose-layers node (P5.04)', () => {
  it('accepts the params shape the compiler already emits', () => {
    expect(ComposeLayersParamsSchema.parse({ blocks: ['series/*'], palette: {} })).toMatchObject({
      blocks: ['series/*'],
    });
    expect(COMPOSE_LAYERS_MEMORY_MB).toBe(512);
    expect(composeLayersNode.kind).toBe('compose-layers');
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
    const { ctx, outDir } = makeContext(params, { cues, captions });
    const assets = await composeLayersNode.execute(ctx);
    expect(Object.keys(assets).sort()).toEqual(['back', 'front', 'full', 'wall']);
    for (const layer of ['back', 'front', 'wall', 'full'] as const) {
      const asset = assets[layer];
      expect(asset.type).toBe('composition');
      expect(asset.path).toBe(join(outDir, 'stage', layer, 'index.html'));
      expect(existsSync(asset.path)).toBe(true);
      expect(asset.producedBy.kind).toBe('compose-layers');
      expect(asset.producedBy.inputs).toContain(cues.key);
      expect(asset.producedBy.inputs).toContain(captions.key);
      expect(asset.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(existsSync(join(outDir, 'stage', layer, 'data.js'))).toBe(true);
      expect(existsSync(join(outDir, 'stage', layer, 'runtime.js'))).toBe(true);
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
    // The timeline and palette ride in data.js for block scripts.
    const backData = readFileSync(join(outDir, 'stage/back/data.js'), 'utf8');
    expect(backData).toContain('#ff8800');
    expect(backData).toContain('۱۴۰۰');
    expect(backData).toContain('caption group');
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
    await expect(composeLayersNode.execute(ctx)).rejects.toBeInstanceOf(CutroomError);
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
    await expect(composeLayersNode.execute(ctx)).rejects.toBeInstanceOf(CutroomError);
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
    // With no folders in params the built runtime bundle (built in
    // beforeAll above) still hashes; non-object params yield none.
    expect(composeLayersNode.paramFilePaths?.({})).toEqual([
      join(repoRoot, 'packages/graphics/runtime/dist/index.js'),
    ]);
    expect(composeLayersNode.paramFilePaths?.('garbage')).toEqual([]);
    expect(composeLayersNode.paramFilePaths?.(undefined)).toEqual([]);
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
});
