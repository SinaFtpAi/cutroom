import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Finding, NodeContext, Rate } from '@cutwright/core';
import { CutwrightError } from '@cutwright/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  THUMBNAIL_DEFAULT_HEIGHT,
  THUMBNAIL_DEFAULT_WIDTH,
  THUMBNAIL_MEMORY_MB,
  ThumbnailParamsSchema,
  assertThumbnailOutput,
  buildThumbnailArgs,
  createThumbnailNode,
  thumbnailNode,
} from '../src/thumbnail.js';
import type { ThumbnailParams } from '../src/thumbnail.js';

/**
 * Tests for the `thumbnail` node kind (task P14.01, feature F-140):
 * one frame of the finished YouTube video at the preset thumbnail
 * time, scaled and padded to the exact thumbnail size (1280x720 by
 * default) as a PNG the final station can show.
 */

/** Scratch folder holding generated clips, removed after the suite. */
let scratchDir = '';
/** 64x36 16:9 clip: 60 frames at 30 fps, so thumbnails must upscale. */
let tinyClip = '';
/** 64x48 4:3 red clip, so a thumbnail must pad instead of crop. */
let tallClip = '';
/** 64x36 clip with one solid colour per second (red, lime, blue), so a thumbnail seek must land on the requested frame, not a keyframe. */
let colourClip = '';

/** Timeline rate of the generated clip. */
const TEST_RATE: Rate = { num: 30, den: 1 };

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
 * Reads the first video stream size of a file with ffprobe.
 *
 * @param path - Media file to inspect.
 * @returns Coded width and height of the first video stream.
 */
function videoSize(path: string): { width: number; height: number } {
  const run = spawnSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=width,height',
      '-of',
      'json',
      path,
    ],
    { encoding: 'utf8', timeout: 120_000 },
  );
  expect(run.status, `ffprobe failed: ${run.stderr.slice(-1000)}`).toBe(0);
  const document = JSON.parse(run.stdout) as {
    streams?: { width?: number; height?: number }[];
  };
  const stream = document.streams?.[0];
  expect(stream, `no video stream in ${path}`).toBeDefined();
  return { width: stream?.width ?? 0, height: stream?.height ?? 0 };
}

/**
 * Reads one RGB pixel of an image file with ffmpeg.
 *
 * @param path - Image file to inspect.
 * @param x - Pixel column from the left.
 * @param y - Pixel row from the top.
 * @returns The red, green and blue channels.
 */
function pixelAt(path: string, x: number, y: number): [number, number, number] {
  const run = spawnSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      path,
      '-vf',
      `crop=1:1:${String(x)}:${String(y)}`,
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      '-',
    ],
    { timeout: 120_000, maxBuffer: 1024 },
  );
  expect(run.status, `ffmpeg pixel read failed: ${run.stderr.toString().slice(-1000)}`).toBe(0);
  expect(run.stdout.length).toBe(3);
  return [run.stdout.readUInt8(0), run.stdout.readUInt8(1), run.stdout.readUInt8(2)];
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
    producedBy: { node: 'encode-final', kind: 'encode', kindVersion: '1', inputs: [] },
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
 * Builds a node context with recording findings and fresh folders.
 *
 * @param params - Already-parsed thumbnail params.
 * @param inputs - Input assets by port name.
 * @returns The context plus its folders.
 */
function makeContext(
  params: ThumbnailParams,
  inputs: Record<string, Asset>,
): { ctx: NodeContext<ThumbnailParams>; tmpDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'cutwright-thumbnail-ctx-'));
  const tmpDir = join(root, 'tmp');
  mkdirSync(tmpDir, { recursive: true });
  const findings: Finding[] = [];
  const silent = (): void => undefined;
  const lock = (): Promise<{ path: string; release: () => Promise<void> }> =>
    Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
  const ctx: NodeContext<ThumbnailParams> = {
    params,
    inputs,
    tmpDir,
    outDir: join(root, 'out'),
    rate: TEST_RATE,
    log: { debug: silent, info: silent, warn: silent, error: silent },
    signal: new AbortController().signal,
    findings: {
      add: (finding: Finding): void => {
        findings.push(finding);
      },
    },
    locks: { acquireHeavy: lock, acquireGpu: lock, acquireRunLock: lock },
  };
  return { ctx, tmpDir };
}

beforeAll(() => {
  scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-thumbnail-'));
  tinyClip = join(scratchDir, 'tiny.mp4');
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
      'testsrc2=size=64x36:rate=30:duration=2',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-pix_fmt',
      'yuv420p',
      tinyClip,
    ],
    'tiny clip',
  );
  tallClip = join(scratchDir, 'tall.mp4');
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
      'color=c=red:size=64x48:rate=30:duration=2',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-pix_fmt',
      'yuv420p',
      tallClip,
    ],
    'tall clip',
  );
  colourClip = join(scratchDir, 'colours.mp4');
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
      'color=c=red:size=64x36:rate=30:duration=1',
      '-f',
      'lavfi',
      '-i',
      'color=c=lime:size=64x36:rate=30:duration=1',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:size=64x36:rate=30:duration=1',
      '-filter_complex',
      '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]',
      '-map',
      '[v]',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      // One keyframe for the whole clip: a seek that only lands on
      // keyframes would return the red opening for every frame.
      '-g',
      '300',
      '-pix_fmt',
      'yuv420p',
      colourClip,
    ],
    'colour clip',
  );
}, 120_000);

afterAll(() => {
  rmSync(scratchDir, { recursive: true, force: true });
});

describe('buildThumbnailArgs', () => {
  it('seeks to the frame time and pads to the exact size', () => {
    const args = buildThumbnailArgs({
      inputPath: '/in.mp4',
      outputPath: '/thumb.png',
      width: 1280,
      height: 720,
      atFrame: 30,
      frameRate: TEST_RATE,
      inputWidth: 1920,
      inputHeight: 1080,
    });
    expect(args).toContain('-ss');
    expect(args).toContain('1.000000');
    expect(args.join(' ')).toContain('scale=1280:720:force_original_aspect_ratio=decrease');
    expect(args.join(' ')).toContain('pad=1280:720:(ow-iw)/2:(oh-ih)/2');
    expect(args.at(-1)).toBe('/thumb.png');
  });

  it('caps the decoder threads on a 4K source', () => {
    const args = buildThumbnailArgs({
      inputPath: '/in.mp4',
      outputPath: '/thumb.png',
      width: 1280,
      height: 720,
      atFrame: 0,
      frameRate: TEST_RATE,
      inputWidth: 3840,
      inputHeight: 2160,
    });
    const threadsIndex = args.indexOf('-threads');
    expect(threadsIndex).toBeGreaterThanOrEqual(0);
    expect(args[threadsIndex + 1]).toBe('2');
  });

  it('rejects a non-positive size', () => {
    const error = thrownError(() =>
      buildThumbnailArgs({
        inputPath: '/in.mp4',
        outputPath: '/thumb.png',
        width: 0,
        height: 720,
        atFrame: 0,
        frameRate: TEST_RATE,
        inputWidth: null,
        inputHeight: null,
      }),
    );
    expect(error.finding.code).toBe('CR-E3003');
  });
});

describe('assertThumbnailOutput', () => {
  it('throws CR-E3101 when the probed size disagrees', () => {
    const error = thrownError(() => {
      assertThumbnailOutput({
        outputPath: '/thumb.png',
        sourcePath: '/in.mp4',
        expectedWidth: 1280,
        expectedHeight: 720,
        actualWidth: 640,
        actualHeight: 360,
      });
    });
    expect(error.finding.code).toBe('CR-E3101');
    expect(error.finding.message).toContain('1280x720');
  });
});

describe('thumbnail node params', () => {
  it('defaults to the 1280x720 thumbnail at frame zero', () => {
    expect(ThumbnailParamsSchema.parse({})).toEqual({
      width: THUMBNAIL_DEFAULT_WIDTH,
      height: THUMBNAIL_DEFAULT_HEIGHT,
      atFrame: 0,
    });
    expect(THUMBNAIL_DEFAULT_WIDTH).toBe(1280);
    expect(THUMBNAIL_DEFAULT_HEIGHT).toBe(720);
  });
});

describe('thumbnail node', () => {
  it('has the thumbnail kind contract', () => {
    expect(thumbnailNode.kind).toBe('thumbnail');
    expect(thumbnailNode.inputs).toEqual({ video: 'video' });
    expect(thumbnailNode.outputs).toEqual({ thumbnail: 'image' });
    expect(thumbnailNode.resources.memoryMb).toBe(THUMBNAIL_MEMORY_MB);
    expect(createThumbnailNode().kind).toBe('thumbnail');
  }, 60_000);

  it('extracts one exact-size PNG at the requested frame', async () => {
    const params = ThumbnailParamsSchema.parse({ atFrame: 30 });
    const { ctx } = makeContext(params, { video: fileAsset(tinyClip) });
    const assets = await thumbnailNode.execute(ctx);
    expect(assets.thumbnail.type).toBe('image');
    expect(assets.thumbnail.path.endsWith('.png')).toBe(true);
    expect(videoSize(assets.thumbnail.path)).toEqual({ width: 1280, height: 720 });
    expect(assets.thumbnail.producedBy.kind).toBe('thumbnail');
  }, 180_000);

  it('pads a 4:3 source to 16:9 without cropping it', async () => {
    const params = ThumbnailParamsSchema.parse({ width: 1280, height: 720, atFrame: 0 });
    const { ctx } = makeContext(params, { video: fileAsset(tallClip) });
    const assets = await thumbnailNode.execute(ctx);
    expect(videoSize(assets.thumbnail.path)).toEqual({ width: 1280, height: 720 });
    // The picture is centred with black bars, so the left edge stays
    // black while the centre keeps the source red: a crop would lose
    // one edge and a stretch would fill both.
    const corner = pixelAt(assets.thumbnail.path, 0, 360);
    const centre = pixelAt(assets.thumbnail.path, 640, 360);
    expect(corner.every((channel) => channel <= 16)).toBe(true);
    expect(centre[0]).toBeGreaterThan(200);
    expect(centre[1]).toBeLessThan(60);
    expect(centre[2]).toBeLessThan(60);
  }, 180_000);

  it('takes the requested frame, not the nearest keyframe', async () => {
    // Frame 45 sits mid-lime and frame 75 mid-blue in the colour
    // clip, whose only keyframe is frame 0 (red). A keyframe-only
    // seek would return red for both.
    const limeParams = ThumbnailParamsSchema.parse({ atFrame: 45 });
    const limeCtx = makeContext(limeParams, { video: fileAsset(colourClip) });
    const limeAssets = await thumbnailNode.execute(limeCtx.ctx);
    const limePixel = pixelAt(limeAssets.thumbnail.path, 640, 360);
    expect(limePixel[1]).toBeGreaterThan(200);
    expect(limePixel[0]).toBeLessThan(60);
    expect(limePixel[2]).toBeLessThan(60);

    const blueParams = ThumbnailParamsSchema.parse({ atFrame: 75 });
    const blueCtx = makeContext(blueParams, { video: fileAsset(colourClip) });
    const blueAssets = await thumbnailNode.execute(blueCtx.ctx);
    const bluePixel = pixelAt(blueAssets.thumbnail.path, 640, 360);
    expect(bluePixel[2]).toBeGreaterThan(150);
    expect(bluePixel[0]).toBeLessThan(80);
    expect(bluePixel[1]).toBeLessThan(80);
  }, 180_000);

  it('throws CR-E2001 when the video input asset is missing', async () => {
    const params = ThumbnailParamsSchema.parse({});
    const { ctx } = makeContext(params, {});
    await expect(thumbnailNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
  }, 60_000);

  it('throws CR-E3003 when the frame is past the end of the video', async () => {
    const params = ThumbnailParamsSchema.parse({ atFrame: 6000 });
    const { ctx, tmpDir } = makeContext(params, { video: fileAsset(tinyClip) });
    await expect(thumbnailNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3003' },
    });
    expect(existsSync(join(tmpDir, 'thumbnail.png'))).toBe(false);
  }, 60_000);

  it('throws CR-E3002 for a corrupt input file', async () => {
    const corrupt = join(scratchDir, 'corrupt.mp4');
    writeFileSync(corrupt, 'this is not media');
    const params = ThumbnailParamsSchema.parse({});
    const { ctx } = makeContext(params, { video: fileAsset(corrupt) });
    await expect(thumbnailNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3002' },
    });
  }, 60_000);
});
