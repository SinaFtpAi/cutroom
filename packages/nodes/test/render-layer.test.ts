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

import type { Asset, Finding, NodeContext } from '@cutwright/core';
import { CutwrightError } from '@cutwright/core';
import type { HyperframesRunner } from '@cutwright/render';
import { stringifyYamlValue } from '@cutwright/schema';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import { createComposeLayersNode } from '../src/compose-layers.js';
import type { ComposeLayersParams } from '../src/compose-layers.js';
import {
  RENDER_LAYER_MEMORY_MB,
  RenderLayerParamsSchema,
  createRenderLayerNode,
  renderLayerNode,
} from '../src/render-layer.js';
import type { RenderLayerParams } from '../src/render-layer.js';

/**
 * The `render-layer` node kind (task P5.09): consumes one bundled
 * layer composition from `compose-layers`, materialises its
 * HyperFrames project, checks it, renders the layer with the
 * parent's rate and frame range, and stamps the movie as a
 * `video` asset. The HyperFrames runner is injected here, so
 * these tests fake it with tiny real media and pin the wiring:
 * params over the data file, `--start`/`--end` seconds, the front
 * keyframe path, and the missing-input failures.
 */

/** Repository root, resolved from this test file (`packages/nodes/test/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/** Scratch folders created by one test, removed after it. */
const scratchDirs: string[] = [];

/**
 * Creates one empty scratch folder.
 *
 * @returns The folder path.
 */
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cutwright-render-node-'));
  scratchDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The compose fixture copies the built runtime bundle into the
// layer page, so build it once here (the same build its tests run).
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
  partial: Partial<RenderLayerParams>,
  inputs: Record<string, Asset>,
): {
  ctx: NodeContext<RenderLayerParams>;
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
  // The executor parses params through the schema, whose
  // defaults fill profile, format, hdr, and useKeyframes; mirror that.
  const params: RenderLayerParams = {
    profile: 'final',
    format: 'prores4444',
    hdr: false,
    useKeyframes: true,
    ...partial,
  };
  const ctx: NodeContext<RenderLayerParams> = {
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
 * Writes one temporary block folder with a native-variables
 * composition for the compose fixture.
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
    description: 'Temporary block written by the P5.09 render tests.',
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
 * Composes one real layer page per layer through the
 * `compose-layers` node, the fixture shape the renderer consumes.
 *
 * @returns The four bundled composition assets plus the tmp folder.
 */
async function composedLayers(): Promise<Record<'back' | 'front' | 'wall' | 'full', Asset>> {
  const root = scratchDir();
  const blocksRoot = join(root, 'blocks');
  writeBlock(blocksRoot, 'series/counter', ['back', 'front'], 'series-counter');
  const fontsDir = join(root, 'fonts');
  mkdirSync(fontsDir, { recursive: true });
  copyFileSync(
    join(repoRoot, 'assets/fonts/Vazirmatn-Regular.ttf'),
    join(fontsDir, 'Vazirmatn-Regular.ttf'),
  );
  const cues = jsonAsset(
    {
      rate: { num: 30, den: 1 },
      palette: { brand: '#ff8800' },
      cues: [
        {
          block: 'series/counter',
          layer: 'back',
          startFrame: 30,
          endFrame: 90,
          vars: { value: '1400' },
          cueIndex: 0,
        },
        {
          block: 'series/counter',
          layer: 'front',
          startFrame: 210,
          endFrame: 270,
          vars: { value: 'front' },
          cueIndex: 1,
        },
      ],
    },
    'cues',
    'cues',
  );
  const captions = jsonAsset(
    {
      segments: [{ id: 'L04', startFrame: 180, endFrame: 300 }],
      words: [
        { segmentId: 'L04', text: '۱۴۰۰', startFrame: 210, endFrame: 225 },
        { segmentId: 'L04', text: 'word', startFrame: 225, endFrame: 240 },
      ],
      captions: [],
    },
    'captions',
    'captions',
  );
  const tmpDir = join(root, 'compose-tmp');
  mkdirSync(tmpDir, { recursive: true });
  const lock = (): Promise<{ path: string; release: () => Promise<void> }> =>
    Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
  const silent = (): void => undefined;
  const ctx = {
    params: { workspaceBlocksDir: blocksRoot, fontsDir, blocks: ['series/*'] },
    inputs: { cues, captions },
    tmpDir,
    outDir: join(root, 'compose-out'),
    rate: { num: 30, den: 1 },
    log: { debug: silent, info: silent, warn: silent, error: silent },
    signal: new AbortController().signal,
    findings: { add: silent },
    locks: { acquireHeavy: lock, acquireGpu: lock, acquireRunLock: lock },
  } as unknown as NodeContext<ComposeLayersParams>;
  return createComposeLayersNode().execute(ctx);
}

/**
 * One recorded runner call.
 */
interface RecordedCall {
  args: readonly string[];
}

/**
 * Builds a fake runner writing real tiny media: `check` passes,
 * `render` writes one ProRes movie with `renderFrames` frames,
 * and `snapshot` writes one PNG per requested time.
 *
 * @param renderFrames - Frames the fake render writes.
 * @returns The runner and its recorded calls.
 */
function fakeRunner(renderFrames: number): {
  runner: HyperframesRunner;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const movie = (outputPath: string, frames: number): void => {
    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=black:s=64x64:r=30',
        '-frames:v',
        String(frames),
        '-c:v',
        'prores_ks',
        '-profile:v',
        '4444',
        '-pix_fmt',
        'yuva444p10le',
        '-an',
        outputPath,
      ],
      { stdio: 'pipe', timeout: 60_000 },
    );
  };
  const runner: HyperframesRunner = (_executable, args, runOptions) => {
    calls.push({ args });
    const command = args[0];
    if (command === 'check') {
      return Promise.resolve({
        exitCode: 0,
        stdout: '{"ok":true}\n',
        stderrTail: [],
        timedOut: false,
        memoryExceeded: false,
        signal: null,
      });
    }
    if (command === 'render') {
      const output = args[args.indexOf('--output') + 1];
      if (output !== undefined) {
        movie(output, renderFrames);
      }
      return Promise.resolve({
        exitCode: 0,
        stdout: '',
        stderrTail: [],
        timedOut: false,
        memoryExceeded: false,
        signal: null,
      });
    }
    if (command === 'snapshot') {
      const times = (args[args.indexOf('--at') + 1] ?? '').split(',');
      const outDir = args[args.indexOf('-o') + 1] ?? runOptions.cwd;
      mkdirSync(outDir, { recursive: true });
      for (const time of times) {
        const still = join(outDir, `at-${time}s.png`);
        execFileSync(
          'ffmpeg',
          [
            '-y',
            '-f',
            'lavfi',
            '-i',
            'color=c=white:s=64x64:r=30',
            '-frames:v',
            '1',
            '-pix_fmt',
            'rgba',
            still,
          ],
          { stdio: 'pipe', timeout: 60_000 },
        );
      }
      return Promise.resolve({
        exitCode: 0,
        stdout: '',
        stderrTail: [],
        timedOut: false,
        memoryExceeded: false,
        signal: null,
      });
    }
    return Promise.resolve({
      exitCode: 1,
      stdout: '',
      stderrTail: [`unexpected ${command ?? ''}`],
      timedOut: false,
      memoryExceeded: false,
      signal: null,
    });
  };
  return { runner, calls };
}

describe('render-layer node (P5.09)', () => {
  it('accepts the compiler rate param and declares the heavy render budget', () => {
    expect(RenderLayerParamsSchema.parse({ rate: { num: 30, den: 1 } })).toBeDefined();
    expect(RENDER_LAYER_MEMORY_MB).toBe(2048);
    expect(renderLayerNode.kind).toBe('render-layer');
    expect(renderLayerNode.resources).toMatchObject({ heavy: true, memoryMb: 2048 });
    expect(renderLayerNode.outputs).toEqual({ video: 'video' });
    expect(renderLayerNode.inputs).toEqual({ composition: 'composition' });
  });

  it('renders the named layer from the bundled composition asset', async () => {
    const layers = await composedLayers();
    const { runner, calls } = fakeRunner(300);
    const node = createRenderLayerNode({ runner });
    const { ctx, tmpDir } = makeContext({ layer: 'back' }, { composition: layers.back });
    const assets = await node.execute(ctx);
    expect(calls.map((call) => call.args[0])).toEqual(['check', 'render']);
    const renderArgs = calls[1]?.args ?? [];
    expect(renderArgs).toContain('--strict');
    expect(renderArgs).toContain('--format');
    expect(renderArgs[renderArgs.indexOf('--format') + 1]).toBe('mov');
    // The materialised project carries the generator's index page.
    const projectDir = renderArgs[1];
    expect(projectDir).toBe(join(tmpDir, 'project', 'back'));
    expect(readFileSync(join(projectDir ?? '', 'index.html'), 'utf8')).toContain('back-layer');
    expect(assets.video.type).toBe('video');
    expect(assets.video.path).toBe(join(tmpDir, 'back.mov'));
    expect(existsSync(assets.video.path)).toBe(true);
    expect(assets.video.producedBy.inputs).toEqual([layers.back.key]);
    expect(assets.video.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('honours a frame range param as exact start and end seconds', async () => {
    const layers = await composedLayers();
    const { runner, calls } = fakeRunner(60);
    const node = createRenderLayerNode({ runner });
    const { ctx } = makeContext(
      { layer: 'back', frameRange: { startFrame: 30, endFrame: 90 } },
      { composition: layers.back },
    );
    const assets = await node.execute(ctx);
    const renderArgs = calls[1]?.args ?? [];
    expect(renderArgs[renderArgs.indexOf('--start') + 1]).toBe('1');
    expect(renderArgs[renderArgs.indexOf('--end') + 1]).toBe('3');
    expect(existsSync(assets.video.path)).toBe(true);
  });

  it('renders front keyframes only, then holds them to exact frames', async () => {
    const layers = await composedLayers();
    const { runner, calls } = fakeRunner(300);
    const node = createRenderLayerNode({ runner });
    const { ctx } = makeContext({ layer: 'front' }, { composition: layers.front });
    const assets = await node.execute(ctx);
    expect(calls.map((call) => call.args[0])).toEqual(['check', 'snapshot']);
    const snapshotArgs = calls[1]?.args ?? [];
    const times = snapshotArgs[snapshotArgs.indexOf('--at') + 1] ?? '';
    // Word edges at 210/225/240 plus the cue mount 210..270 and 0.
    expect(times.split(',')).toEqual(['0', '7', '7.5', '8', '9']);
    expect(existsSync(assets.video.path)).toBe(true);
  });

  it('reports a missing composition input and a missing layer param', async () => {
    const node = createRenderLayerNode({ runner: fakeRunner(30).runner });
    const missing = makeContext({ layer: 'back' }, {});
    await expect(node.execute(missing.ctx)).rejects.toBeInstanceOf(CutwrightError);
    const layers = await composedLayers();
    const noLayer = makeContext({}, { composition: layers.back });
    await expect(node.execute(noLayer.ctx)).rejects.toBeInstanceOf(CutwrightError);
  });
});
