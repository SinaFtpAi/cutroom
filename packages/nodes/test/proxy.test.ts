import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Finding, NodeContext } from '@cutwright/core';
import { CutwrightError, toFrame } from '@cutwright/core';
import type { MediaProbe } from '@cutwright/media';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  PROXY_MEMORY_MB,
  PROXY_WIDTH,
  ProxyParamsSchema,
  assertProxyOutput,
  buildProxyArgs,
  createProxyNode,
  proxyGopForRate,
  proxyNode,
} from '../src/proxy.js';
import type { ProxyParams } from '../src/proxy.js';

/**
 * Tests for the `proxy` node kind (task P2.12): a 720 px wide H.264 copy
 * for the picks page and review, with dense keyframes and metadata
 * stripped. Synthetic clips are generated with ffmpeg here; builder
 * tests pin the exact arguments and execute tests verify width, codec,
 * counted frames and keyframe density on the produced file directly.
 */

/** GPS-ish values planted in the wide clip; proxy output must drop them. */
const GPS_MARKER = '35.6892';
const TITLE_MARKER = 'secret-title';

/** Scratch folder holding generated clips, removed after the suite. */
let scratchDir = '';
/** 1280x720 clip: 60 frames with tone and planted metadata. */
let wideClip = '';
/** 320x240 clip: 30 frames, no audio, below the proxy width. */
let smallClip = '';

/**
 * Runs one synthetic-media generation command, failing setup loudly.
 *
 * @param args - ffmpeg arguments, never a shell string.
 * @param label - Short clip name for failure messages.
 */
function generateClip(args: readonly string[], label: string): void {
  const run = spawnSync('ffmpeg', [...args], { encoding: 'utf8', timeout: 120_000 });
  expect(run.status, `${label} generation failed: ${run.stderr.slice(-1000)}`).toBe(0);
}

/**
 * Counts decoded video frames with ffprobe's counted-frames entry.
 *
 * @param path - Media file to count.
 * @returns Number of video frames read.
 */
function countVideoFrames(path: string): number {
  const run = spawnSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-count_frames',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=nb_read_frames',
      '-of',
      'csv=p=0',
      path,
    ],
    { encoding: 'utf8', timeout: 120_000 },
  );
  expect(run.status, `ffprobe failed: ${run.stderr.slice(-1000)}`).toBe(0);
  return Number.parseInt(run.stdout.trim(), 10);
}

/**
 * Counts keyframe packets (`K` flag) so keyframe density is proven on
 * the file itself, without decoding frames.
 *
 * @param path - Media file to inspect.
 * @returns Number of keyframe packets in the video stream.
 */
function countKeyframePackets(path: string): number {
  const run = spawnSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'packet=flags',
      '-of',
      'csv=p=0',
      path,
    ],
    { encoding: 'utf8', timeout: 120_000 },
  );
  expect(run.status, `ffprobe failed: ${run.stderr.slice(-1000)}`).toBe(0);
  return run.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('K')).length;
}

/**
 * Reads the first video stream's codec and coded size with ffprobe.
 *
 * @param path - Media file to inspect.
 * @returns Codec name and dimensions.
 */
function videoStreamInfo(path: string): { codec: string; width: number; height: number } {
  const run = spawnSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=codec_name,width,height',
      '-of',
      'json',
      path,
    ],
    { encoding: 'utf8', timeout: 120_000 },
  );
  expect(run.status, `ffprobe failed: ${run.stderr.slice(-1000)}`).toBe(0);
  const document = JSON.parse(run.stdout) as {
    streams?: { codec_name?: string; width?: number; height?: number }[];
  };
  const stream = document.streams?.[0];
  expect(stream, `no video stream in ${path}`).toBeDefined();
  return {
    codec: stream?.codec_name ?? '',
    width: stream?.width ?? 0,
    height: stream?.height ?? 0,
  };
}

/**
 * Builds one input asset pointing at a real file.
 *
 * @param path - File the asset carries.
 * @returns The asset.
 */
function fileAsset(path: string): Asset {
  return {
    key: 'video-key',
    type: 'video',
    path,
    sha256: 'b'.repeat(64),
    bytes: 1,
    producedBy: { node: 'ingest', kind: 'ingest', kindVersion: '1', inputs: [] },
  };
}

/**
 * Runs a builder expected to throw and returns the thrown error.
 *
 * @param run - Call expected to throw a `CutwrightError`.
 * @returns The thrown error.
 */
function thrownError(run: () => unknown): CutwrightError {
  try {
    run();
  } catch (error) {
    if (error instanceof CutwrightError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the call to throw, but it returned');
}

/**
 * Runs a builder expected to throw and returns its finding code.
 *
 * @param run - Builder call expected to throw a `CutwrightError`.
 * @returns The finding code on the thrown error.
 */
function thrownFindingCode(run: () => unknown): string {
  return thrownError(run).finding.code;
}

/**
 * Builds a fake probe of a finished proxy for the post-encode guard
 * tests: a 30 fps H.264 proxy unless the case overrides a field.
 *
 * @param options - Frame count, width and codec the fake probe reports.
 * @returns The probe result.
 */
function probeOf(options: { frames: number; width: number; codecName: string | null }): MediaProbe {
  const video: MediaProbe['video'] = {
    index: 0,
    codecName: options.codecName,
    pixelFormat: 'yuv420p',
    width: options.width,
    height: 406,
    rotation: 0,
    frameRate: { num: 30, den: 1 },
    durationSeconds: options.frames / 30,
    durationFrames: toFrame(options.frames),
    reportedFrameCount: options.frames,
    color: { primaries: 'bt709', transfer: 'bt709', space: 'bt709', range: 'tv' },
    hdr: 'none',
    appleLog: 'not-apple-log',
  };
  return {
    path: '/media/proxy.mp4',
    formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
    durationSeconds: options.frames / 30,
    durationFrames: toFrame(options.frames),
    frameRate: { num: 30, den: 1 },
    rotation: 0,
    width: options.width,
    height: 406,
    color: video.color,
    hdr: 'none',
    appleLog: 'not-apple-log',
    video,
    audio: null,
    findings: [],
  };
}

/**
 * Builds a node context with recording findings and fresh folders.
 *
 * @param params - Already-parsed proxy params.
 * @param inputs - Input assets by port name.
 * @returns The context plus its tmp and out folders.
 */
function makeContext(
  params: ProxyParams,
  inputs: Record<string, Asset>,
): { ctx: NodeContext<ProxyParams>; findings: Finding[]; tmpDir: string; outDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'cutwright-proxy-ctx-'));
  const tmpDir = join(root, 'tmp');
  const outDir = join(root, 'out');
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const findings: Finding[] = [];
  const silent = (): void => undefined;
  const lock = (): Promise<{ path: string; release: () => Promise<void> }> =>
    Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
  const ctx: NodeContext<ProxyParams> = {
    params,
    inputs,
    tmpDir,
    outDir,
    rate: { num: 30, den: 1 },
    log: { debug: silent, info: silent, warn: silent, error: silent },
    signal: new AbortController().signal,
    findings: {
      add: (finding: Finding): void => {
        findings.push(finding);
      },
    },
    locks: { acquireHeavy: lock, acquireGpu: lock, acquireRunLock: lock },
  };
  return { ctx, findings, tmpDir, outDir };
}

beforeAll(() => {
  scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-proxy-'));
  wideClip = join(scratchDir, 'wide.mp4');
  generateClip(
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=1280x720:rate=30:duration=2',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=2:sample_rate=48000',
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '28',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-metadata',
      `location=+${GPS_MARKER}+051.3890/`,
      '-metadata:s:v:0',
      `title=${TITLE_MARKER}`,
      wideClip,
    ],
    'wide',
  );
  smallClip = join(scratchDir, 'small.mp4');
  generateClip(
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=320x240:rate=30:duration=1',
      '-an',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '28',
      '-pix_fmt',
      'yuv420p',
      smallClip,
    ],
    'small',
  );
}, 180_000);

afterAll(() => {
  if (scratchDir !== '') {
    rmSync(scratchDir, { recursive: true, force: true });
  }
});

describe('proxy node kind (P2.12)', () => {
  it('declares the kind shape with heavy 4K resources', () => {
    expect(proxyNode.kind).toBe('proxy');
    expect(proxyNode.inputs).toEqual({ video: 'video' });
    expect(proxyNode.outputs).toEqual({ video: 'video' });
    expect(proxyNode.deterministic).toBe(true);
    expect(proxyNode.resources).toEqual({
      heavy: true,
      memoryMb: PROXY_MEMORY_MB,
      decoders4k: 1,
    });
    expect(createProxyNode().kind).toBe('proxy');
    expect(PROXY_WIDTH).toBe(720);
  });

  it('defaults to 720 px wide at CRF 23 and rejects malformed params', () => {
    expect(ProxyParamsSchema.parse({})).toEqual({ width: 720, crf: 23 });
    expect(() => ProxyParamsSchema.parse({ width: 0 })).toThrow();
    expect(() => ProxyParamsSchema.parse({ width: 720.5 })).toThrow();
    expect(() => ProxyParamsSchema.parse({ crf: 52 })).toThrow();
    expect(() => ProxyParamsSchema.parse({ crf: -1 })).toThrow();
    expect(() => ProxyParamsSchema.parse({ bogus: true })).toThrow();
  });

  it('puts a keyframe at least every half second at any rate', () => {
    expect(proxyGopForRate({ num: 30, den: 1 })).toBe(15);
    expect(proxyGopForRate({ num: 30000, den: 1001 })).toBe(15);
    expect(proxyGopForRate({ num: 24, den: 1 })).toBe(12);
    expect(proxyGopForRate({ num: 60, den: 1 })).toBe(30);
  });

  it('builds 720 px H.264 args with dense keyframes and stripped metadata', () => {
    const args = buildProxyArgs({
      inputPath: '/media/in.mp4',
      outputPath: '/media/proxy.mp4',
      width: 720,
      crf: 23,
      frameCount: toFrame(60),
      frameRate: { num: 30, den: 1 },
      hasAudio: true,
      inputWidth: 3840,
      inputHeight: 2160,
    });
    const scaleArg = args[args.indexOf('-vf') + 1] ?? '';
    expect(scaleArg).toContain('min(720,iw)');
    expect(scaleArg).toContain('lanczos');
    expect(args).toContain('libx264');
    expect(args[args.indexOf('-g') + 1]).toBe('15');
    expect(args[args.indexOf('-keyint_min') + 1]).toBe('15');
    expect(args[args.indexOf('-frames:v') + 1]).toBe('60');
    expect(args[args.indexOf('-t') + 1]).toBe('2.000000');
    expect(args).toContain('-map_metadata');
    expect(args).toContain('aac');
    expect(args).toContain('-threads');
    expect(args).not.toContain('-an');

    const silent = buildProxyArgs({
      inputPath: '/media/in.mp4',
      outputPath: '/media/proxy.mp4',
      width: 720,
      crf: 23,
      frameCount: toFrame(30),
      frameRate: { num: 30, den: 1 },
      hasAudio: false,
      inputWidth: 320,
      inputHeight: 240,
    });
    expect(silent).toContain('-an');
    expect(silent).not.toContain('-threads');
  });

  it('rejects invalid width, CRF and zero frames with registered codes', () => {
    const base = {
      inputPath: '/media/in.mp4',
      outputPath: '/media/proxy.mp4',
      width: 720,
      crf: 23,
      frameCount: toFrame(60),
      frameRate: { num: 30, den: 1 },
      hasAudio: false,
      inputWidth: 1280,
      inputHeight: 720,
    };
    expect(thrownFindingCode(() => buildProxyArgs({ ...base, width: 0 }))).toBe('CR-E3003');
    expect(thrownFindingCode(() => buildProxyArgs({ ...base, crf: 52 }))).toBe('CR-E3003');
    expect(thrownFindingCode(() => buildProxyArgs({ ...base, frameCount: toFrame(0) }))).toBe(
      'CR-E3101',
    );
  });

  it('asserts proxy frames, width and codec post-encode, throwing CR-E3101', () => {
    const base = { outputPath: '/media/proxy.mp4', sourcePath: '/media/source.mov' };
    expect(() => {
      assertProxyOutput({
        ...base,
        expectedFrameCount: 60,
        expectedWidth: 720,
        outputProbe: probeOf({ frames: 60, width: 720, codecName: 'h264' }),
      });
    }).not.toThrow();

    const shortByOne = thrownError(() => {
      assertProxyOutput({
        ...base,
        expectedFrameCount: 60,
        expectedWidth: 720,
        outputProbe: probeOf({ frames: 59, width: 720, codecName: 'h264' }),
      });
    });
    expect(shortByOne.finding.code).toBe('CR-E3101');
    expect(shortByOne.finding.message).toContain('expected 60 frames');
    expect(shortByOne.finding.message).toContain('got 59');
    expect(shortByOne.finding.data).toMatchObject({
      outputPath: '/media/proxy.mp4',
      expectedFrameCount: 60,
      actualFrameCount: 59,
    });

    const wrongWidth = thrownError(() => {
      assertProxyOutput({
        ...base,
        expectedFrameCount: 60,
        expectedWidth: 720,
        outputProbe: probeOf({ frames: 60, width: 1280, codecName: 'h264' }),
      });
    });
    expect(wrongWidth.finding.code).toBe('CR-E3101');
    expect(wrongWidth.finding.message).toContain('expected h264 at 720 px wide');
    expect(wrongWidth.finding.data).toMatchObject({ expectedWidth: 720, actualWidth: 1280 });

    const wrongCodec = thrownError(() => {
      assertProxyOutput({
        ...base,
        expectedFrameCount: 60,
        expectedWidth: 720,
        outputProbe: probeOf({ frames: 60, width: 720, codecName: 'hevc' }),
      });
    });
    expect(wrongCodec.finding.code).toBe('CR-E3101');
    expect(wrongCodec.finding.data).toMatchObject({ actualCodec: 'hevc' });
  });

  it('proxies a wide clip to 720 px H.264 with exact frames and dense keyframes', async () => {
    const params = ProxyParamsSchema.parse({});
    const { ctx, tmpDir, outDir } = makeContext(params, { video: fileAsset(wideClip) });

    const assets = await proxyNode.execute(ctx);

    expect(assets.video.type).toBe('video');
    expect(assets.video.path).toBe(join(tmpDir, 'proxy.mp4'));
    // Nodes write under tmpDir; the executor publishes into outDir.
    expect(existsSync(join(outDir, 'proxy.mp4'))).toBe(false);
    const info = videoStreamInfo(assets.video.path);
    expect(info.codec).toBe('h264');
    expect(info.width).toBe(720);
    // 720 * 720 / 1280 = 405, and the `-2` height rounds 405 up to the
    // next even value ffmpeg's yuv420p requires.
    expect(info.height).toBe(406);
    expect(countVideoFrames(assets.video.path)).toBe(60);
    expect(countVideoFrames(assets.video.path)).toBe(countVideoFrames(wideClip));
    // 60 frames at a 15-frame GOP means keyframes at 0, 15, 30, 45.
    expect(countKeyframePackets(assets.video.path)).toBeGreaterThanOrEqual(4);

    const run = spawnSync(
      'ffprobe',
      ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', assets.video.path],
      { encoding: 'utf8', timeout: 120_000 },
    );
    expect(run.status).toBe(0);
    expect(run.stdout).not.toContain(GPS_MARKER);
    expect(run.stdout).not.toContain(TITLE_MARKER);
    expect(run.stdout).not.toContain('"location"');

    const content = readFileSync(assets.video.path);
    expect(assets.video.bytes).toBe(content.byteLength);
    expect(assets.video.sha256).toBe(createHash('sha256').update(content).digest('hex'));
    expect(assets.video.producedBy).toEqual({
      node: 'proxy',
      kind: 'proxy',
      kindVersion: proxyNode.version,
      inputs: ['video-key'],
    });
  }, 180_000);

  it('never upscales a clip that is already narrower than the proxy width', async () => {
    const params = ProxyParamsSchema.parse({});
    const { ctx } = makeContext(params, { video: fileAsset(smallClip) });

    const assets = await proxyNode.execute(ctx);

    const info = videoStreamInfo(assets.video.path);
    expect(info.width).toBe(320);
    expect(countVideoFrames(assets.video.path)).toBe(30);
  }, 180_000);

  it('throws CR-E2001 when the video input asset is missing', async () => {
    const params = ProxyParamsSchema.parse({});
    const { ctx } = makeContext(params, {});

    await expect(proxyNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
  }, 60_000);

  it('throws CR-E3001 for a missing input file and leaves no output behind', async () => {
    const missing = join(scratchDir, 'does-not-exist.mp4');
    const params = ProxyParamsSchema.parse({});
    const { ctx, tmpDir, outDir } = makeContext(params, { video: fileAsset(missing) });

    await expect(proxyNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3001' },
    });
    expect(existsSync(join(tmpDir, 'proxy.mp4'))).toBe(false);
    expect(existsSync(join(outDir, 'proxy.mp4'))).toBe(false);
  }, 60_000);

  it('throws CR-E3002 for a corrupt input file and leaves no output behind', async () => {
    const corrupt = join(scratchDir, 'corrupt.mp4');
    writeFileSync(corrupt, 'this is not media');
    const params = ProxyParamsSchema.parse({});
    const { ctx, tmpDir, outDir } = makeContext(params, { video: fileAsset(corrupt) });

    await expect(proxyNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3002' },
    });
    expect(existsSync(join(tmpDir, 'proxy.mp4'))).toBe(false);
    expect(existsSync(join(outDir, 'proxy.mp4'))).toBe(false);
  }, 60_000);
});
