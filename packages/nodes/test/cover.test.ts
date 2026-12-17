import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { spawnSync } from 'node:child_process';

import { CutwrightError } from '@cutwright/core';
import type { Asset, Finding, NodeContext } from '@cutwright/core';
import { discoverBlocks, lintBlock } from '@cutwright/graphics';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  COVER_MEMORY_MB,
  COVER_SNAPSHOT_ENV,
  CoverParamsSchema,
  DEFAULT_COVER_BLOCKS_DIR,
  buildCoverSnapshotEnv,
  createCoverNode,
  injectCoverVars,
  resolveCoverBlock,
  resolveCoverVars,
} from '../src/cover.js';
import type { CoverParams, CoverSnapshotRequest } from '../src/cover.js';

/**
 * Tests for the `cover` node (task P6.07, F-56): resolving the preset's
 * cover block under blocks/covers, validating variables, extracting the
 * chosen frame, building the temp project, running the snapshot (faked
 * here) and publishing the PNG atomically.
 */

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const scratchDirs: string[] = [];
let sharedScratch = '';
let clip = '';

/** Minimal valid 1x1 PNG written by the fake snapshot runner. */
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

beforeAll(() => {
  sharedScratch = mkdtempSync(join(tmpdir(), 'cutwright-cover-node-'));
  clip = join(sharedScratch, 'video.mp4');
  const generated = spawnSync(
    'ffmpeg',
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=160x120:rate=30:duration=0.2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-preset',
      'veryfast',
      '-threads',
      '2',
      clip,
    ],
    { encoding: 'utf8', timeout: 60_000 },
  );
  if (generated.status !== 0) {
    throw new Error(`ffmpeg failed building cover test clip: ${generated.stderr}`);
  }
}, 120_000);

afterAll(() => {
  for (const directory of scratchDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
  rmSync(sharedScratch, { recursive: true, force: true });
});

afterEach(() => {
  for (const directory of scratchDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * Creates a fresh scratch folder tracked for cleanup.
 *
 * @param label - Folder prefix.
 * @returns The folder path.
 */
function makeScratch(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `cutwright-cover-${label}-`));
  scratchDirs.push(dir);
  return dir;
}

/**
 * Builds one video asset pointing at the synthetic clip.
 *
 * @returns The asset.
 */
function videoAsset(): Asset {
  return {
    key: 'video-key',
    type: 'video',
    path: clip,
    sha256: 'a'.repeat(64),
    bytes: 1,
    producedBy: { node: 'encode', kind: 'encode', kindVersion: '1', inputs: [] },
  };
}

/**
 * Builds a node context with silent logs and recording findings.
 *
 * @param params - Raw node params parsed at the node boundary.
 * @param inputs - Input assets by port name.
 * @returns Context, folders and findings.
 */
function makeContext(
  params: unknown,
  inputs: Record<string, Asset>,
): { ctx: NodeContext<CoverParams>; tmpDir: string; findings: Finding[] } {
  const root = makeScratch('ctx');
  const tmpDir = join(root, 'tmp');
  const outDir = join(root, 'out');
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const findings: Finding[] = [];
  const silent = (): void => undefined;
  const lock = (): Promise<{ path: string; release: () => Promise<void> }> =>
    Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
  return {
    findings,
    tmpDir,
    ctx: {
      params: CoverParamsSchema.parse(params),
      inputs,
      tmpDir,
      outDir,
      rate: { num: 30, den: 1 },
      log: { debug: silent, info: silent, warn: silent, error: silent },
      signal: new AbortController().signal,
      findings: { add: (item: Finding) => findings.push(item) },
      locks: { acquireHeavy: lock, acquireGpu: lock, acquireRunLock: lock },
    },
  };
}

/**
 * Captures a CutwrightError thrown by an async action.
 *
 * @param action - Call expected to throw.
 * @returns The thrown CutwrightError.
 */
async function expectCutwrightError(
  action: Promise<unknown> | (() => unknown),
): Promise<CutwrightError> {
  try {
    await (typeof action === 'function' ? action() : action);
  } catch (error) {
    if (error instanceof CutwrightError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected a CutwrightError to be thrown');
}

describe('cover block covers/title', () => {
  it('is discovered and passes Cutwright block lint', async () => {
    const discovered = discoverBlocks({ builtinBlocksDir: join(REPO_ROOT, 'blocks') }, {});
    expect(discovered.findings).toEqual([]);
    const cover = discovered.blocks.find((block) => block.name === 'covers/title');
    expect(cover).toBeDefined();
    if (cover === undefined) {
      return;
    }
    expect(await lintBlock(cover)).toEqual([]);
    expect(cover.manifest?.variables.map((variable) => variable.id)).toEqual([
      'background',
      'title_line1',
      'title_line2',
      'highlight',
      'accent',
    ]);
    const html = readFileSync(join(cover.directory, 'index.html'), 'utf8');
    expect(html).not.toMatch(/[\u2013\u2014]/);
    expect(html).toContain('dir="rtl"');
    expect(html).toContain('data-composition-variables');
  });
});

describe('resolveCoverBlock', () => {
  it('resolves the built-in cover block', () => {
    const block = resolveCoverBlock(DEFAULT_COVER_BLOCKS_DIR, 'covers/title');
    expect(block.name).toBe('covers/title');
    expect(existsSync(block.manifestFile)).toBe(true);
    expect(existsSync(block.compositionFile)).toBe(true);
    expect(block.manifest.layer).toEqual(['full']);
  });

  it('refuses non-cover names and missing blocks', async () => {
    const wrongGroup = await expectCutwrightError(() =>
      resolveCoverBlock(DEFAULT_COVER_BLOCKS_DIR, 'starter/quote-card'),
    );
    expect(wrongGroup.finding.code).toBe('CR-E1104');

    const badName = await expectCutwrightError(() =>
      resolveCoverBlock(DEFAULT_COVER_BLOCKS_DIR, '../escape'),
    );
    expect(badName.finding.code).toBe('CR-E1104');

    const missing = await expectCutwrightError(() =>
      resolveCoverBlock(DEFAULT_COVER_BLOCKS_DIR, 'covers/missing'),
    );
    expect(missing.finding.code).toBe('CR-E8002');
  });

  it('reports invalid manifest and missing composition', async () => {
    const dir = makeScratch('bad-block');
    const blockDir = join(dir, 'blocks', 'covers', 'broken');
    mkdirSync(blockDir, { recursive: true });
    writeFileSync(
      join(blockDir, 'block.yaml'),
      'version: 1\nname: covers/broken\ndescription: x\nlayer: [full]\nduration: {min_s: 0.6, default: 1}\nvariables: []\ncomposition: index.html\n',
    );
    const missingComposition = await expectCutwrightError(() =>
      resolveCoverBlock(join(dir, 'blocks'), 'covers/broken'),
    );
    expect(missingComposition.finding.code).toBe('CR-E8002');

    writeFileSync(join(blockDir, 'block.yaml'), 'version: 1\nname: wrong/name\n');
    const invalidManifest = await expectCutwrightError(() =>
      resolveCoverBlock(join(dir, 'blocks'), 'covers/broken'),
    );
    expect(invalidManifest.finding.code).toBe('CR-E1103');
  });
});

describe('resolveCoverVars and injectCoverVars', () => {
  it('merges manifest defaults, overrides and the chosen background', () => {
    const block = resolveCoverBlock(DEFAULT_COVER_BLOCKS_DIR, 'covers/title');
    const vars = resolveCoverVars(block.manifest, {
      title_line1: 'عنوان',
      title_line2: 'زیرعنوان',
      highlight: 'عنوان',
      accent: '#112233',
      background: 'ignored.png',
    });
    expect(vars).toEqual({
      background: 'background.png',
      title_line1: 'عنوان',
      title_line2: 'زیرعنوان',
      highlight: 'عنوان',
      accent: '#112233',
    });
  });

  it('refuses unknown variables and wrong types with CR-E1104', async () => {
    const block = resolveCoverBlock(DEFAULT_COVER_BLOCKS_DIR, 'covers/title');
    const unknown = expectCutwrightError(() => resolveCoverVars(block.manifest, { nope: 'x' }));
    const unknownError = await unknown;
    expect(unknownError.finding.code).toBe('CR-E1104');
    expect(unknownError.finding.message).toContain('Cover variable');

    const wrongType = await expectCutwrightError(() =>
      resolveCoverVars(block.manifest, { accent: 42 }),
    );
    expect(wrongType.finding.code).toBe('CR-E1104');
  });

  it('supplies the node-owned background before validating a required variable', () => {
    const dir = makeScratch('required-bg');
    const blockDir = join(dir, 'blocks', 'covers', 'req-bg');
    mkdirSync(blockDir, { recursive: true });
    writeFileSync(join(blockDir, 'index.html'), '<!doctype html><html></html>\n');
    writeFileSync(
      join(blockDir, 'block.yaml'),
      'version: 1\nname: covers/req-bg\ndescription: x\nlayer: [full]\nduration: {min_s: 0.6, default: 1}\nvariables:\n  - {id: background, type: string, description: Background}\n  - {id: title, type: string, default: "T", description: Title}\ncomposition: index.html\n',
    );
    const block = resolveCoverBlock(join(dir, 'blocks'), 'covers/req-bg');
    expect(resolveCoverVars(block.manifest, {})).toEqual({
      background: 'background.png',
      title: 'T',
    });
    // A caller background override is replaced before validation, not validated and discarded.
    expect(resolveCoverVars(block.manifest, { background: 42 })).toEqual({
      background: 'background.png',
      title: 'T',
    });
  });

  it('refuses a missing required variable and non-primitive values', async () => {
    const dir = makeScratch('manifest');
    const blockDir = join(dir, 'blocks', 'covers', 'req');
    mkdirSync(blockDir, { recursive: true });
    writeFileSync(join(blockDir, 'index.html'), '<!doctype html><html></html>\n');
    writeFileSync(
      join(blockDir, 'block.yaml'),
      'version: 1\nname: covers/req\ndescription: x\nlayer: [full]\nduration: {min_s: 0.6, default: 1}\nvariables:\n  - {id: title, type: string, description: Title}\n  - {id: color, type: color, default: "#ffffff", description: Color}\ncomposition: index.html\n',
    );
    const block = resolveCoverBlock(join(dir, 'blocks'), 'covers/req');
    const missing = await expectCutwrightError(() => resolveCoverVars(block.manifest, {}));
    expect(missing.finding.code).toBe('CR-E1104');

    const nonPrimitive = await expectCutwrightError(() =>
      resolveCoverVars(block.manifest, { title: 'ok', extra: 1 }),
    );
    expect(nonPrimitive.finding.code).toBe('CR-E1104');
  });

  it('injects variables into head and escapes script-terminating text', () => {
    const html = '<html><head><title>x</title></head><body></body></html>';
    const injected = injectCoverVars(html, {
      title_line1: '</script><b>',
      background: 'background.png',
    });
    expect(injected).toContain('window.__CUTWRIGHT__ = { vars:');
    expect(injected).toContain('\\u003c/script>');
    expect(injected.indexOf('window.__CUTWRIGHT__')).toBeLessThan(injected.indexOf('</head>'));

    const noHead = injectCoverVars('<html><body>x</body></html>', { background: 'background.png' });
    expect(noHead.startsWith('<script>')).toBe(true);
  });
});

describe('cover snapshot environment', () => {
  it('disables GPU and HyperFrames telemetry even when the host sets them', () => {
    expect(COVER_SNAPSHOT_ENV).toMatchObject({
      PRODUCER_DISABLE_GPU: '1',
      HYPERFRAMES_NO_TELEMETRY: '1',
      DO_NOT_TRACK: '1',
    });
    const env = buildCoverSnapshotEnv({
      PATH: '/usr/bin',
      HYPERFRAMES_NO_TELEMETRY: '0',
      DO_NOT_TRACK: '0',
    });
    expect(env.PATH).toBe('/usr/bin');
    expect(env.PRODUCER_DISABLE_GPU).toBe('1');
    expect(env.HYPERFRAMES_NO_TELEMETRY).toBe('1');
    expect(env.DO_NOT_TRACK).toBe('1');
  });
});

describe('cover node execution', () => {
  it('extracts the frame, stages the block project and stamps the PNG asset', async () => {
    const rendersDir = join(makeScratch('renders'), 'renders');
    const requests: CoverSnapshotRequest[] = [];
    const node = createCoverNode((request) => {
      requests.push(request);
      const outputPath = join(request.outputDir, 'at-0.5s.png');
      writeFileSync(outputPath, Buffer.from(TINY_PNG_BASE64, 'base64'));
      return Promise.resolve(outputPath);
    });
    const { ctx } = makeContext(
      {
        frame: 2,
        vars: {
          title_line1: 'بیست برابر سریع‌تر،',
          title_line2: 'همون سرور',
          highlight: 'بیست برابر',
          accent: '#34D399',
        },
        rendersDir,
      },
      { video: videoAsset() },
    );
    const result = await node.execute(ctx);
    expect(result.cover.type).toBe('image');
    expect(result.cover.producedBy).toMatchObject({
      node: 'cover',
      kind: 'cover',
      inputs: ['video-key'],
    });
    expect(result.cover.bytes).toBeGreaterThan(0);
    expect(result.cover.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(existsSync(result.cover.path)).toBe(true);
    expect(existsSync(join(rendersDir, 'cover.png'))).toBe(true);
    expect(requests).toHaveLength(1);
    const request = requests[0];
    expect(request?.memoryMb).toBe(COVER_MEMORY_MB);
    const projectDir = request?.projectDir ?? '';
    expect(existsSync(join(projectDir, 'background.png'))).toBe(true);
    expect(existsSync(join(projectDir, 'assets', 'fonts', 'Vazirmatn-ExtraBold.ttf'))).toBe(true);
    const patched = readFileSync(join(projectDir, 'index.html'), 'utf8');
    expect(patched).toContain('"background":"background.png"');
    expect(patched).toContain('بیست برابر سریع‌تر،');
  });

  it('patches the manifest composition file and stages it as the project index.html', async () => {
    const dir = makeScratch('composition');
    const blockDir = join(dir, 'blocks', 'covers', 'alt');
    mkdirSync(blockDir, { recursive: true });
    writeFileSync(
      join(blockDir, 'block.yaml'),
      'version: 1\nname: covers/alt\ndescription: x\nlayer: [full]\nduration: {min_s: 0.6, default: 1}\nvariables:\n  - {id: background, type: string, default: "", description: Background}\n  - {id: title, type: string, default: "Default title", description: Title}\ncomposition: cover.html\n',
    );
    writeFileSync(
      join(blockDir, 'cover.html'),
      '<!doctype html><html><head><title>alt</title></head><body><div id="cover"></div></body></html>\n',
    );
    const requests: CoverSnapshotRequest[] = [];
    const node = createCoverNode((request) => {
      requests.push(request);
      const outputPath = join(request.outputDir, 'at-0.5s.png');
      writeFileSync(outputPath, Buffer.from(TINY_PNG_BASE64, 'base64'));
      return Promise.resolve(outputPath);
    });
    const { ctx } = makeContext(
      {
        frame: 0,
        block: 'covers/alt',
        blocksDir: join(dir, 'blocks'),
        vars: { title: 'Alt title' },
      },
      { video: videoAsset() },
    );
    const result = await node.execute(ctx);
    expect(existsSync(result.cover.path)).toBe(true);
    const projectDir = requests[0]?.projectDir ?? '';
    const staged = readFileSync(join(projectDir, 'index.html'), 'utf8');
    expect(staged).toContain('window.__CUTWRIGHT__ = { vars:');
    expect(staged).toContain('"title":"Alt title"');
    expect(staged).toContain('"background":"background.png"');
    expect(existsSync(join(projectDir, 'background.png'))).toBe(true);
  });

  it('stages without rendersDir and uses the default cover block', async () => {
    const node = createCoverNode((request) => {
      const outputPath = join(request.outputDir, 'at-0.5s.png');
      writeFileSync(outputPath, Buffer.from(TINY_PNG_BASE64, 'base64'));
      return Promise.resolve(outputPath);
    });
    const { ctx } = makeContext({ frame: 0 }, { video: videoAsset() });
    const result = await node.execute(ctx);
    expect(existsSync(result.cover.path)).toBe(true);
    expect(result.cover.path.endsWith('cover.png')).toBe(true);
  });

  it('refuses a missing video input with CR-E2001', async () => {
    const node = createCoverNode(() => Promise.resolve(''));
    const { ctx } = makeContext({ frame: 0 }, {});
    const error = await expectCutwrightError(node.execute(ctx));
    expect(error.finding.code).toBe('CR-E2001');
  });

  it('refuses a non-PNG snapshot output and wraps snapshot failures', async () => {
    const notPng = createCoverNode((request) => {
      const outputPath = join(request.outputDir, 'at-0.5s.png');
      writeFileSync(outputPath, 'plain text');
      return Promise.resolve(outputPath);
    });
    const { ctx: notPngCtx } = makeContext({ frame: 0 }, { video: videoAsset() });
    const badPng = await expectCutwrightError(notPng.execute(notPngCtx));
    expect(badPng.finding.code).toBe('CR-E4303');

    const failing = createCoverNode(() => Promise.reject(new Error('browser crashed')));
    const { ctx: failingCtx } = makeContext({ frame: 0 }, { video: videoAsset() });
    const failed = await expectCutwrightError(failing.execute(failingCtx));
    expect(failed.finding.code).toBe('CR-E2001');

    const oom = createCoverNode(() =>
      Promise.reject(
        new CutwrightError({ code: 'CR-E9101', severity: 'error', message: 'oom', hint: 'raise' }),
      ),
    );
    const { ctx: oomCtx } = makeContext({ frame: 0 }, { video: videoAsset() });
    const kept = await expectCutwrightError(oom.execute(oomCtx));
    expect(kept.finding.code).toBe('CR-E9101');
  });

  it('propagates frame errors from still extraction', async () => {
    const node = createCoverNode(() => Promise.resolve(''));
    const { ctx } = makeContext({ frame: 99 }, { video: videoAsset() });
    const error = await expectCutwrightError(node.execute(ctx));
    expect(error.finding.code).toBe('CR-E1104');
  });
});
