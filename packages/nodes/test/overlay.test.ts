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
  OVERLAY_MEMORY_MB as INDEX_OVERLAY_MEMORY_MB,
  OverlayParamsSchema as IndexOverlayParamsSchema,
  assertOverlayOutput as indexAssertOverlayOutput,
  buildOverlayArgs as indexBuildOverlayArgs,
  createOverlayNode as indexCreateOverlayNode,
  overlayNode as indexOverlayNode,
  scaledCardSize as indexScaledCardSize,
} from '../src/index.js';
import type {
  AssertOverlayOutputOptions as IndexAssertOverlayOutputOptions,
  BuildOverlayArgsOptions as IndexBuildOverlayArgsOptions,
  OverlayParams as IndexOverlayParams,
} from '../src/index.js';
import { displayedSize } from '../src/internal/media-helpers.js';
import {
  OVERLAY_MEMORY_MB,
  OverlayParamsSchema,
  assertOverlayOutput,
  buildCardPrepareArgs,
  buildOverlayArgs,
  createOverlayNode,
  overlayNode,
  scaledCardSize,
} from '../src/overlay.js';
import type { BuildOverlayArgsOptions, OverlayParams } from '../src/overlay.js';

/**
 * Tests for the `overlay` node kind (task P3.07): an image card composited
 * over a video with crop, lanczos scale, an optional border ring, explicit
 * pixel position, frame-timed visibility with optional alpha fades, and an
 * optional scrim behind the card (off by default). Builder tests pin the
 * exact ffmpeg arguments; execute tests use synthetic clips (a solid blue
 * video and solid/two-tone PNG cards made with ffmpeg here) and read pixels
 * back out of named frames, so the card window is proven frame by frame.
 */

/** Synthetic video size: 320x240 at 30 fps for 2 seconds (60 frames). */
const VIDEO_WIDTH = 320;
const VIDEO_HEIGHT = 240;
const VIDEO_FPS = 30;
const VIDEO_FRAME_COUNT = 60;

/** Scratch folder holding generated media, removed after the suite. */
let scratchDir = '';
/** Blue 320x240 video with a tone, 60 frames. */
let backgroundVideo = '';
/** Solid red 200x100 card PNG. */
let redCard = '';
/** 200x100 card PNG: red left half, lime right half. */
let twoToneCard = '';
/** Blue 320x240 video with no audio stream, 60 frames at 30 fps. */
let silentVideo = '';
/** Blue 320x240 video with a tone at 25 fps (50 frames), for rate mismatch. */
let mismatchedRateVideo = '';

/**
 * Runs one synthetic-media generation command, failing setup loudly.
 *
 * @param args - ffmpeg arguments, never a shell string.
 * @param label - Short clip name for failure messages.
 */
function generateMedia(args: readonly string[], label: string): void {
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
 * Reads the first video stream's codec and the audio codec with ffprobe.
 *
 * @param path - Media file to inspect.
 * @returns Video and audio codec names (audio null when silent).
 */
function streamCodecs(path: string): { video: string; audio: string | null } {
  const run = spawnSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-show_entries',
      'stream=codec_type,codec_name,width,height',
      '-of',
      'json',
      path,
    ],
    { encoding: 'utf8', timeout: 120_000 },
  );
  expect(run.status, `ffprobe failed: ${run.stderr.slice(-1000)}`).toBe(0);
  const document = JSON.parse(run.stdout) as {
    streams?: { codec_type?: string; codec_name?: string; width?: number; height?: number }[];
  };
  const video = document.streams?.find((stream) => stream.codec_type === 'video');
  const audio = document.streams?.find((stream) => stream.codec_type === 'audio');
  expect(video?.width).toBe(VIDEO_WIDTH);
  expect(video?.height).toBe(VIDEO_HEIGHT);
  return { video: video?.codec_name ?? '', audio: audio?.codec_name ?? null };
}

/**
 * One pixel of one frame, decoded from a rawvideo pipe.
 */
interface RgbPixel {
  /** Red channel, 0 to 255. */
  red: number;
  /** Green channel, 0 to 255. */
  green: number;
  /** Blue channel, 0 to 255. */
  blue: number;
}

/**
 * Renders one frame of a video as raw rgb24 bytes.
 *
 * @param path - Video file to sample.
 * @param frameNumber - Zero-based frame to render.
 * @returns The frame's raw pixels, width times height times 3 bytes.
 */
function frameRgbBytes(path: string, frameNumber: number): Buffer {
  const run = spawnSync(
    'ffmpeg',
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      path,
      '-vf',
      `select='eq(n,${String(frameNumber)})'`,
      '-fps_mode',
      'vfr',
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      '-',
    ],
    { timeout: 120_000, maxBuffer: VIDEO_WIDTH * VIDEO_HEIGHT * 3 + 1024 },
  );
  expect(run.status, `ffmpeg pixel read failed: ${String(run.stderr).slice(-1000)}`).toBe(0);
  expect(run.stdout.byteLength).toBe(VIDEO_WIDTH * VIDEO_HEIGHT * 3);
  return run.stdout;
}

/**
 * Reads one pixel out of a frame rendered by {@link frameRgbBytes}.
 *
 * @param frameBytes - Raw rgb24 frame bytes.
 * @param x - Pixel x inside the frame.
 * @param y - Pixel y inside the frame.
 * @returns The pixel's channels.
 */
function pixelAt(frameBytes: Buffer, x: number, y: number): RgbPixel {
  const offset = (y * VIDEO_WIDTH + x) * 3;
  // The byte length was asserted by frameRgbBytes, so a missing byte here
  // would be a test bug; -1 keeps the failure visible in assertions.
  return {
    red: frameBytes[offset] ?? -1,
    green: frameBytes[offset + 1] ?? -1,
    blue: frameBytes[offset + 2] ?? -1,
  };
}

/**
 * Whether a pixel reads as the red card colour.
 *
 * @param pixel - Pixel to classify.
 * @returns True when red dominates the other channels by a wide margin.
 */
function isRedDominant(pixel: RgbPixel): boolean {
  return pixel.red > 180 && pixel.red > pixel.green + 80 && pixel.red > pixel.blue + 80;
}

/**
 * Whether a pixel reads as the blue background colour.
 *
 * @param pixel - Pixel to classify.
 * @returns True when blue dominates the other channels by a wide margin.
 */
function isBlueDominant(pixel: RgbPixel): boolean {
  return pixel.blue > 180 && pixel.blue > pixel.red + 80 && pixel.blue > pixel.green + 80;
}

/**
 * Whether a pixel reads as the lime half of the two-tone card.
 *
 * @param pixel - Pixel to classify.
 * @returns True when green dominates by a wide margin.
 */
function isGreenDominant(pixel: RgbPixel): boolean {
  return pixel.green > 100 && pixel.green > pixel.red + 80 && pixel.green > pixel.blue + 80;
}

/**
 * Whether a pixel reads as the white border colour.
 *
 * @param pixel - Pixel to classify.
 * @returns True when every channel is bright.
 */
function isNearWhite(pixel: RgbPixel): boolean {
  return pixel.red > 200 && pixel.green > 200 && pixel.blue > 200;
}

/**
 * Builds one input asset pointing at a real file.
 *
 * @param path - File the asset carries.
 * @param type - Port type of the asset.
 * @returns The asset.
 */
function fileAsset(path: string, type: Asset['type']): Asset {
  return {
    key: `${type}-key`,
    type,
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
 * Runs a call expected to throw and returns its finding code.
 *
 * @param run - Call expected to throw a `CutwrightError`.
 * @returns The finding code on the thrown error.
 */
function thrownFindingCode(run: () => unknown): string {
  return thrownError(run).finding.code;
}

/**
 * Builds a fake probe of a finished overlay output for the post-encode
 * guard tests: a 30 fps H.264 video at the synthetic size unless the case
 * overrides a field.
 *
 * @param options - Frame count, size and codec the fake probe reports.
 * @returns The probe result.
 */
function probeOf(options: {
  frames: number;
  width: number;
  height: number;
  codecName: string | null;
}): MediaProbe {
  const video: MediaProbe['video'] = {
    index: 0,
    codecName: options.codecName,
    pixelFormat: 'yuv420p',
    width: options.width,
    height: options.height,
    rotation: 0,
    frameRate: { num: VIDEO_FPS, den: 1 },
    durationSeconds: options.frames / VIDEO_FPS,
    durationFrames: toFrame(options.frames),
    reportedFrameCount: options.frames,
    color: { primaries: 'bt709', transfer: 'bt709', space: 'bt709', range: 'tv' },
    hdr: 'none',
    appleLog: 'not-apple-log',
  };
  return {
    path: '/media/overlay.mp4',
    formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
    durationSeconds: options.frames / VIDEO_FPS,
    durationFrames: toFrame(options.frames),
    frameRate: { num: VIDEO_FPS, den: 1 },
    rotation: 0,
    width: options.width,
    height: options.height,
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
 * @param params - Already-parsed overlay params.
 * @param inputs - Input assets by port name.
 * @returns The context plus its recording findings and folders.
 */
function makeContext(
  params: OverlayParams,
  inputs: Record<string, Asset>,
): { ctx: NodeContext<OverlayParams>; findings: Finding[]; tmpDir: string; outDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'cutwright-overlay-ctx-'));
  const tmpDir = join(root, 'tmp');
  const outDir = join(root, 'out');
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const findings: Finding[] = [];
  const silent = (): void => undefined;
  const lock = (): Promise<{ path: string; release: () => Promise<void> }> =>
    Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
  const ctx: NodeContext<OverlayParams> = {
    params,
    inputs,
    tmpDir,
    outDir,
    rate: { num: VIDEO_FPS, den: 1 },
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

/**
 * The builder options of the representative full-feature case, with any
 * field overridden for the case at hand.
 *
 * @param overrides - Builder fields to replace.
 * @returns Complete builder options for a 320x240 video and a 200x100 card.
 */
function builderOptions(overrides: Partial<BuildOverlayArgsOptions> = {}): BuildOverlayArgsOptions {
  return {
    videoPath: '/media/background.mp4',
    cardPath: '/media/card.png',
    outputPath: '/media/overlay.mp4',
    params: OverlayParamsSchema.parse({
      startFrame: 10,
      endFrame: 20,
      crop: { width: 100, height: 50, x: 10, y: 5 },
      width: 80,
      height: 40,
      borderWidth: 4,
      borderColor: 'white',
      x: 20,
      y: 30,
      fadeInFrames: 5,
      fadeOutFrames: 5,
      scrim: { color: 'black', opacity: 0.5, padding: 8 },
    }),
    videoWidth: VIDEO_WIDTH,
    videoHeight: VIDEO_HEIGHT,
    cardWidth: 200,
    cardHeight: 100,
    frameCount: toFrame(VIDEO_FRAME_COUNT),
    frameRate: { num: VIDEO_FPS, den: 1 },
    hasAudio: true,
    inputWidth: VIDEO_WIDTH,
    inputHeight: VIDEO_HEIGHT,
    ...overrides,
  };
}

beforeAll(() => {
  scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-overlay-'));
  backgroundVideo = join(scratchDir, 'background.mp4');
  generateMedia(
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      `color=c=blue:size=${String(VIDEO_WIDTH)}x${String(VIDEO_HEIGHT)}:rate=${String(VIDEO_FPS)}:duration=2`,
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
      backgroundVideo,
    ],
    'background video',
  );
  redCard = join(scratchDir, 'card-red.png');
  generateMedia(
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=red:size=200x100',
      '-frames:v',
      '1',
      redCard,
    ],
    'red card',
  );
  twoToneCard = join(scratchDir, 'card-two-tone.png');
  generateMedia(
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=red:size=100x100',
      '-f',
      'lavfi',
      '-i',
      'color=c=lime:size=100x100',
      '-filter_complex',
      'hstack=inputs=2',
      '-frames:v',
      '1',
      twoToneCard,
    ],
    'two-tone card',
  );
  silentVideo = join(scratchDir, 'silent.mp4');
  generateMedia(
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      `color=c=blue:size=${String(VIDEO_WIDTH)}x${String(VIDEO_HEIGHT)}:rate=${String(VIDEO_FPS)}:duration=2`,
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '28',
      '-pix_fmt',
      'yuv420p',
      silentVideo,
    ],
    'silent video',
  );
  mismatchedRateVideo = join(scratchDir, 'mismatched-rate.mp4');
  generateMedia(
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      `color=c=blue:size=${String(VIDEO_WIDTH)}x${String(VIDEO_HEIGHT)}:rate=25:duration=2`,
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
      mismatchedRateVideo,
    ],
    'mismatched-rate video',
  );
}, 180_000);

afterAll(() => {
  if (scratchDir !== '') {
    rmSync(scratchDir, { recursive: true, force: true });
  }
});

describe('overlay node kind (P3.07)', () => {
  it('declares the kind shape with heavy 4K resources', () => {
    expect(overlayNode.kind).toBe('overlay');
    expect(overlayNode.inputs).toEqual({ video: 'video', card: 'image' });
    expect(overlayNode.outputs).toEqual({ video: 'video' });
    expect(overlayNode.deterministic).toBe(true);
    expect(overlayNode.resources).toEqual({
      heavy: true,
      memoryMb: OVERLAY_MEMORY_MB,
      decoders4k: 1,
    });
    expect(createOverlayNode().kind).toBe('overlay');
  });

  it('is reachable from the package entry point', () => {
    expect(indexOverlayNode).toBe(overlayNode);
    expect(indexCreateOverlayNode().kind).toBe('overlay');
    expect(INDEX_OVERLAY_MEMORY_MB).toBe(OVERLAY_MEMORY_MB);
    expect(IndexOverlayParamsSchema).toBe(OverlayParamsSchema);
    const params: IndexOverlayParams = IndexOverlayParamsSchema.parse({
      startFrame: 10,
      endFrame: 20,
    });
    const options: IndexBuildOverlayArgsOptions = { ...builderOptions(), params };
    expect(indexBuildOverlayArgs(options)).toEqual(buildOverlayArgs(options));
    expect(indexScaledCardSize(params, 200, 100)).toEqual(scaledCardSize(params, 200, 100));
    const guardOptions: IndexAssertOverlayOutputOptions = {
      outputPath: '/media/overlay.mp4',
      sourcePath: '/media/background.mp4',
      expectedFrameCount: VIDEO_FRAME_COUNT,
      expectedWidth: VIDEO_WIDTH,
      expectedHeight: VIDEO_HEIGHT,
      outputProbe: probeOf({
        frames: VIDEO_FRAME_COUNT,
        width: VIDEO_WIDTH,
        height: VIDEO_HEIGHT,
        codecName: 'h264',
      }),
    };
    expect(() => {
      indexAssertOverlayOutput(guardOptions);
    }).not.toThrow();
  });

  it('swaps the displayed size for quarter-turn rotations only', () => {
    expect(displayedSize(320, 240, 90)).toEqual({ width: 240, height: 320 });
    expect(displayedSize(320, 240, 270)).toEqual({ width: 240, height: 320 });
    expect(displayedSize(320, 240, -90)).toEqual({ width: 240, height: 320 });
    expect(displayedSize(320, 240, 0)).toEqual({ width: 320, height: 240 });
    expect(displayedSize(320, 240, 180)).toEqual({ width: 320, height: 240 });
    expect(displayedSize(null, 240, 90)).toBeNull();
    expect(displayedSize(320, null, 0)).toBeNull();
    expect(displayedSize(0, 240, 90)).toBeNull();
  });

  it('defaults border, position and fades, and leaves the scrim off', () => {
    const params = OverlayParamsSchema.parse({ startFrame: 10, endFrame: 20 });
    expect(params).toEqual({
      startFrame: 10,
      endFrame: 20,
      borderWidth: 0,
      borderColor: 'white',
      x: 0,
      y: 0,
      fadeInFrames: 0,
      fadeOutFrames: 0,
    });
    expect(params.scrim).toBeUndefined();
    expect(params.crop).toBeUndefined();
    expect(params.width).toBeUndefined();
    expect(params.height).toBeUndefined();
  });

  it('rejects malformed params at the schema boundary', () => {
    expect(() => OverlayParamsSchema.parse({})).toThrow();
    expect(() => OverlayParamsSchema.parse({ startFrame: 10 })).toThrow();
    expect(() => OverlayParamsSchema.parse({ startFrame: -1, endFrame: 20 })).toThrow();
    expect(() => OverlayParamsSchema.parse({ startFrame: 10, endFrame: 0 })).toThrow();
    expect(() => OverlayParamsSchema.parse({ startFrame: 10.5, endFrame: 20 })).toThrow();
    expect(() => OverlayParamsSchema.parse({ startFrame: 10, endFrame: 20, width: 0 })).toThrow();
    expect(() => OverlayParamsSchema.parse({ startFrame: 10, endFrame: 20, x: -1 })).toThrow();
    expect(() =>
      OverlayParamsSchema.parse({
        startFrame: 10,
        endFrame: 20,
        borderWidth: -1,
      }),
    ).toThrow();
    expect(() =>
      OverlayParamsSchema.parse({ startFrame: 10, endFrame: 20, fadeInFrames: -1 }),
    ).toThrow();
    expect(() =>
      OverlayParamsSchema.parse({ startFrame: 10, endFrame: 20, crop: { width: 100 } }),
    ).toThrow();
    expect(() =>
      OverlayParamsSchema.parse({
        startFrame: 10,
        endFrame: 20,
        scrim: { opacity: 1.5 },
      }),
    ).toThrow();
    expect(() =>
      OverlayParamsSchema.parse({ startFrame: 10, endFrame: 20, bogus: true }),
    ).toThrow();
  });

  it('builds the full crop, scale, border, fade and scrim graph exactly', () => {
    const args = buildOverlayArgs(builderOptions());
    const graphText = args[args.indexOf('-filter_complex') + 1] ?? '';
    expect(graphText).toBe(
      "[0:v]setpts=N/(30*TB),drawbox=x=12:y=22:w=104:h=64:color=black@0.5:t=fill:enable='between(n,10,19)'[base];" +
        '[1:v]crop=100:50:10:5,scale=80:40:flags=lanczos,pad=88:48:4:4:white,format=rgba,' +
        'setpts=N/(30*TB),fade=t=in:alpha=1:s=10:n=5,fade=t=out:alpha=1:s=15:n=5[card];' +
        "[base][card]overlay=x=20:y=30:shortest=1:enable='between(n,10,19)'[vout]",
    );
    // The card input is looped at the timeline rate before its -i, so the
    // card stream carries the same frame numbers as the video stream.
    expect(args[args.indexOf('-loop') + 1]).toBe('1');
    expect(args[args.indexOf('-framerate') + 1]).toBe('30');
    expect(args[args.indexOf('-frames:v') + 1]).toBe('60');
    expect(args[args.indexOf('-t') + 1]).toBe('2.000000');
    expect(args[args.indexOf('-c:a') + 1]).toBe('copy');
    expect(args).not.toContain('-an');
    expect(args).not.toContain('-threads');
  });

  it('builds a bare card graph when no crop, scale, border, fade or scrim is set', () => {
    const args = buildOverlayArgs(
      builderOptions({
        params: OverlayParamsSchema.parse({ startFrame: 10, endFrame: 20, x: 5, y: 6 }),
      }),
    );
    const graphText = args[args.indexOf('-filter_complex') + 1] ?? '';
    expect(graphText).toBe(
      '[0:v]setpts=N/(30*TB)[base];' +
        '[1:v]format=rgba,setpts=N/(30*TB)[card];' +
        "[base][card]overlay=x=5:y=6:shortest=1:enable='between(n,10,19)'[vout]",
    );
  });

  it('preserves the card aspect when only one scale dimension is given', () => {
    const widthOnly = buildOverlayArgs(
      builderOptions({
        params: OverlayParamsSchema.parse({ startFrame: 10, endFrame: 20, width: 50 }),
      }),
    );
    const widthGraph = widthOnly[widthOnly.indexOf('-filter_complex') + 1] ?? '';
    // 200x100 card scaled to width 50 keeps its 2:1 aspect at height 25.
    expect(widthGraph).toContain('scale=50:25:flags=lanczos');

    const heightOnly = buildOverlayArgs(
      builderOptions({
        params: OverlayParamsSchema.parse({ startFrame: 10, endFrame: 20, height: 25 }),
      }),
    );
    const heightGraph = heightOnly[heightOnly.indexOf('-filter_complex') + 1] ?? '';
    expect(heightGraph).toContain('scale=50:25:flags=lanczos');
  });

  it('omits the scrim drawbox at zero opacity and caps 4K threads', () => {
    const transparent = builderOptions();
    transparent.params = {
      ...transparent.params,
      scrim: { color: 'black', opacity: 0, padding: 8 },
    };
    const args = buildOverlayArgs({ ...transparent, inputWidth: 3840, inputHeight: 2160 });
    const graphText = args[args.indexOf('-filter_complex') + 1] ?? '';
    expect(graphText).not.toContain('drawbox');
    expect(args).toContain('-threads');
    expect(args[args.indexOf('-threads') + 1]).toBe('2');
  });

  it('refuses a single-pass composite of a 4K card over a 4K base (finding 2)', () => {
    // Regression (constitution C9, decoders4k: 1): one ffmpeg pass
    // decoding both 4K inputs at once violates the decoder budget.
    // The builder refuses before anything spawns; execute prepares
    // the card in a separate capped step first (below).
    const fourKBase = builderOptions({
      videoWidth: 3840,
      videoHeight: 2160,
      cardWidth: 3840,
      cardHeight: 2160,
      inputWidth: 3840,
      inputHeight: 2160,
    });
    expect(thrownFindingCode(() => buildOverlayArgs(fourKBase))).toBe('CR-E3003');
  });

  it('builds the separate card prepare step at the scaled size (finding 2)', () => {
    const args = buildCardPrepareArgs({
      cardPath: '/media/card-4k.png',
      outputPath: '/media/prepared.png',
      params: OverlayParamsSchema.parse({
        startFrame: 0,
        endFrame: VIDEO_FRAME_COUNT,
        crop: { width: 1920, height: 1080, x: 100, y: 50 },
        width: 800,
        height: 450,
        x: 20,
        y: 30,
      }),
      cardWidth: 3840,
      cardHeight: 2160,
    });
    const joined = args.join(' ');
    // One capped decode of the card alone: crop then lanczos scale
    // to the on-screen size, one frame out, threads capped for 4K.
    expect(joined).toContain('crop=1920:1080:100:50');
    expect(joined).toContain('scale=800:450:flags=lanczos');
    expect(args[args.indexOf('-frames:v') + 1]).toBe('1');
    expect(args[args.indexOf('-threads') + 1]).toBe('2');
    expect(args.at(-1)).toBe('/media/prepared.png');
    expect(joined).not.toContain('/media/background.mp4');
  });

  it('builds -an and no audio map for a silent source', () => {
    const args = buildOverlayArgs(builderOptions({ hasAudio: false }));
    expect(args).toContain('-an');
    expect(args).not.toContain('-c:a');
    expect(args).not.toContain('0:a:0');
    expect(args).not.toContain('-map_metadata:s:a');
  });

  it('clamps the scrim rectangle at the frame edges', () => {
    // Card in the top-left corner: the padding cannot leave the frame.
    const topLeft = buildOverlayArgs(
      builderOptions({
        params: OverlayParamsSchema.parse({
          startFrame: 10,
          endFrame: 20,
          width: 80,
          height: 40,
          x: 0,
          y: 0,
          scrim: { color: 'black', opacity: 0.5, padding: 8 },
        }),
      }),
    );
    const topLeftGraph = topLeft[topLeft.indexOf('-filter_complex') + 1] ?? '';
    expect(topLeftGraph).toContain('drawbox=x=0:y=0:w=88:h=48:color=black@0.5:t=fill');

    // Card ending exactly at the bottom-right edge: the far padding is cut.
    const bottomRight = buildOverlayArgs(
      builderOptions({
        params: OverlayParamsSchema.parse({
          startFrame: 10,
          endFrame: 20,
          width: 80,
          height: 40,
          x: 240,
          y: 200,
          scrim: { color: 'black', opacity: 0.5, padding: 8 },
        }),
      }),
    );
    const bottomRightGraph = bottomRight[bottomRight.indexOf('-filter_complex') + 1] ?? '';
    expect(bottomRightGraph).toContain('drawbox=x=232:y=192:w=88:h=48:color=black@0.5:t=fill');
  });

  it('shows the card on the final frame when endFrame equals the frame count', () => {
    const args = buildOverlayArgs(
      builderOptions({
        params: OverlayParamsSchema.parse({ startFrame: 50, endFrame: 60, x: 5, y: 6 }),
      }),
    );
    const graphText = args[args.indexOf('-filter_complex') + 1] ?? '';
    // endFrame is exclusive, so frame 59 (the last of 60) is the last shown.
    expect(graphText).toContain("overlay=x=5:y=6:shortest=1:enable='between(n,50,59)'");
  });

  it('rejects invalid timing, geometry and colours with CR-E3003', () => {
    const base = builderOptions();
    const withParams = (params: OverlayParams): BuildOverlayArgsOptions => ({
      ...base,
      params,
    });
    const parsed = (extra: Record<string, unknown>): OverlayParams =>
      OverlayParamsSchema.parse({ startFrame: 10, endFrame: 20, ...extra });

    // Empty or reversed windows never show the card.
    expect(thrownFindingCode(() => buildOverlayArgs(withParams(parsed({ endFrame: 10 }))))).toBe(
      'CR-E3003',
    );
    // Overlapping fades would multiply two alpha ramps over one frame span.
    expect(
      thrownFindingCode(() =>
        buildOverlayArgs(withParams(parsed({ fadeInFrames: 7, fadeOutFrames: 7, endFrame: 20 }))),
      ),
    ).toBe('CR-E3003');
    // A window past the last source frame can never be shown.
    expect(thrownFindingCode(() => buildOverlayArgs(withParams(parsed({ endFrame: 61 }))))).toBe(
      'CR-E3003',
    );
    // The crop rectangle must lie inside the card image.
    expect(
      thrownFindingCode(() =>
        buildOverlayArgs(withParams(parsed({ crop: { width: 150, height: 50, x: 100, y: 0 } }))),
      ),
    ).toBe('CR-E3003');
    // The bordered card must lie inside the video frame.
    expect(
      thrownFindingCode(() =>
        buildOverlayArgs(
          withParams(parsed({ width: 200, height: 100, borderWidth: 10, x: 200, y: 0 })),
        ),
      ),
    ).toBe('CR-E3003');
    // Colour tokens go into filter text verbatim, so they are validated.
    expect(
      thrownFindingCode(() => buildOverlayArgs(withParams(parsed({ borderColor: 'white;x=0' })))),
    ).toBe('CR-E3003');
    expect(
      thrownFindingCode(() =>
        buildOverlayArgs(withParams(parsed({ scrim: { color: 'black@1;x=0', opacity: 0.5 } }))),
      ),
    ).toBe('CR-E3003');
    expect(
      thrownFindingCode(() =>
        buildOverlayArgs({
          ...base,
          params: { ...base.params, scrim: { color: 'black', opacity: 1.5, padding: 0 } },
        }),
      ),
    ).toBe('CR-E3003');
  });

  it('rejects a zero frame count with CR-E3101', () => {
    expect(
      thrownFindingCode(() => buildOverlayArgs(builderOptions({ frameCount: toFrame(0) }))),
    ).toBe('CR-E3101');
  });

  it('asserts output frames, size and codec post-encode, throwing CR-E3101', () => {
    const base = { outputPath: '/media/overlay.mp4', sourcePath: '/media/background.mp4' };
    expect(() => {
      assertOverlayOutput({
        ...base,
        expectedFrameCount: 60,
        expectedWidth: VIDEO_WIDTH,
        expectedHeight: VIDEO_HEIGHT,
        outputProbe: probeOf({
          frames: 60,
          width: VIDEO_WIDTH,
          height: VIDEO_HEIGHT,
          codecName: 'h264',
        }),
      });
    }).not.toThrow();

    const shortByOne = thrownError(() => {
      assertOverlayOutput({
        ...base,
        expectedFrameCount: 60,
        expectedWidth: VIDEO_WIDTH,
        expectedHeight: VIDEO_HEIGHT,
        outputProbe: probeOf({
          frames: 59,
          width: VIDEO_WIDTH,
          height: VIDEO_HEIGHT,
          codecName: 'h264',
        }),
      });
    });
    expect(shortByOne.finding.code).toBe('CR-E3101');
    expect(shortByOne.finding.message).toContain('expected 60 frames');
    expect(shortByOne.finding.message).toContain('got 59');

    const wrongSize = thrownError(() => {
      assertOverlayOutput({
        ...base,
        expectedFrameCount: 60,
        expectedWidth: VIDEO_WIDTH,
        expectedHeight: VIDEO_HEIGHT,
        outputProbe: probeOf({ frames: 60, width: 640, height: VIDEO_HEIGHT, codecName: 'h264' }),
      });
    });
    expect(wrongSize.finding.code).toBe('CR-E3101');
    expect(wrongSize.finding.data).toMatchObject({
      expectedWidth: VIDEO_WIDTH,
      expectedHeight: VIDEO_HEIGHT,
      actualWidth: 640,
      actualHeight: VIDEO_HEIGHT,
    });

    const wrongCodec = thrownError(() => {
      assertOverlayOutput({
        ...base,
        expectedFrameCount: 60,
        expectedWidth: VIDEO_WIDTH,
        expectedHeight: VIDEO_HEIGHT,
        outputProbe: probeOf({
          frames: 60,
          width: VIDEO_WIDTH,
          height: VIDEO_HEIGHT,
          codecName: null,
        }),
      });
    });
    expect(wrongCodec.finding.code).toBe('CR-E3101');
    expect(wrongCodec.finding.data).toMatchObject({ actualCodec: null });
  });

  it('shows the card exactly from its start frame to its end frame', async () => {
    const params = OverlayParamsSchema.parse({
      startFrame: 15,
      endFrame: 45,
      width: 100,
      height: 50,
      x: 110,
      y: 95,
    });
    const { ctx, tmpDir, outDir } = makeContext(params, {
      video: fileAsset(backgroundVideo, 'video'),
      card: fileAsset(redCard, 'image'),
    });

    const assets = await overlayNode.execute(ctx);

    expect(assets.video.type).toBe('video');
    expect(assets.video.path).toBe(join(tmpDir, 'overlay.mp4'));
    // Nodes write under tmpDir; the executor publishes into outDir.
    expect(existsSync(join(outDir, 'overlay.mp4'))).toBe(false);
    expect(countVideoFrames(assets.video.path)).toBe(countVideoFrames(backgroundVideo));
    expect(streamCodecs(assets.video.path)).toEqual({ video: 'h264', audio: 'aac' });

    // The card centre: background before frame 15, the card on frames
    // 15..44, and the background again from frame 45 (the end is exclusive).
    const cases: { frame: number; visible: boolean }[] = [
      { frame: 14, visible: false },
      { frame: 15, visible: true },
      { frame: 44, visible: true },
      { frame: 45, visible: false },
    ];
    for (const testCase of cases) {
      const pixel = pixelAt(frameRgbBytes(assets.video.path, testCase.frame), 160, 120);
      const label = `frame ${String(testCase.frame)} pixel ${JSON.stringify(pixel)}`;
      if (testCase.visible) {
        expect(isRedDominant(pixel), label).toBe(true);
      } else {
        expect(isBlueDominant(pixel), label).toBe(true);
      }
    }

    const content = readFileSync(assets.video.path);
    expect(assets.video.bytes).toBe(content.byteLength);
    expect(assets.video.sha256).toBe(createHash('sha256').update(content).digest('hex'));
    expect(assets.video.producedBy).toEqual({
      node: 'overlay',
      kind: 'overlay',
      kindVersion: overlayNode.version,
      inputs: ['video-key', 'image-key'],
    });
  }, 180_000);

  it('applies the crop before the border ring', async () => {
    const params = OverlayParamsSchema.parse({
      startFrame: 10,
      endFrame: 20,
      crop: { width: 100, height: 100, x: 0, y: 0 },
      borderWidth: 4,
      x: 10,
      y: 10,
    });
    const { ctx } = makeContext(params, {
      video: fileAsset(backgroundVideo, 'video'),
      card: fileAsset(twoToneCard, 'image'),
    });

    const assets = await overlayNode.execute(ctx);
    const pixel = pixelAt(frameRgbBytes(assets.video.path, 15), 12, 12);
    expect(isNearWhite(pixel), `border pixel ${JSON.stringify(pixel)}`).toBe(true);
    const centre = pixelAt(frameRgbBytes(assets.video.path, 15), 64, 64);
    // The cropped left half is red; the lime right half never appears.
    expect(isRedDominant(centre), `centre pixel ${JSON.stringify(centre)}`).toBe(true);
  }, 180_000);

  it('crops the offset half of the card when the crop x moves', async () => {
    const params = OverlayParamsSchema.parse({
      startFrame: 10,
      endFrame: 20,
      crop: { width: 100, height: 100, x: 100, y: 0 },
      x: 10,
      y: 10,
    });
    const { ctx } = makeContext(params, {
      video: fileAsset(backgroundVideo, 'video'),
      card: fileAsset(twoToneCard, 'image'),
    });

    const assets = await overlayNode.execute(ctx);
    const centre = pixelAt(frameRgbBytes(assets.video.path, 15), 60, 60);
    expect(isGreenDominant(centre), `centre pixel ${JSON.stringify(centre)}`).toBe(true);
  }, 180_000);

  it('fades the card alpha in and out across the frame windows', async () => {
    const params = OverlayParamsSchema.parse({
      startFrame: 10,
      endFrame: 50,
      width: 100,
      height: 50,
      x: 110,
      y: 95,
      fadeInFrames: 15,
      fadeOutFrames: 15,
    });
    const { ctx } = makeContext(params, {
      video: fileAsset(backgroundVideo, 'video'),
      card: fileAsset(redCard, 'image'),
    });

    const assets = await overlayNode.execute(ctx);
    const centreAt = (frame: number): RgbPixel =>
      pixelAt(frameRgbBytes(assets.video.path, frame), 160, 120);

    // The first fade-in frame is still transparent.
    expect(isBlueDominant(centreAt(10)), 'frame 10').toBe(true);
    // Mid fade-in the pixel blends red over blue: both channels present.
    const midIn = centreAt(17);
    expect(midIn.red, `frame 17 ${JSON.stringify(midIn)}`).toBeGreaterThan(60);
    expect(midIn.red).toBeLessThan(200);
    expect(midIn.blue).toBeGreaterThan(60);
    expect(midIn.blue).toBeLessThan(200);
    // After the 15-frame fade-in the card is fully opaque.
    expect(isRedDominant(centreAt(26)), 'frame 26').toBe(true);
    // Mid fade-out blends again.
    const midOut = centreAt(42);
    expect(midOut.red, `frame 42 ${JSON.stringify(midOut)}`).toBeGreaterThan(60);
    expect(midOut.red).toBeLessThan(200);
    // The last window frame is almost fully faded out.
    expect(isBlueDominant(centreAt(49)), 'frame 49').toBe(true);
  }, 180_000);

  it('darkens only the scrim padding zone and only inside the window', async () => {
    const params = OverlayParamsSchema.parse({
      startFrame: 15,
      endFrame: 45,
      width: 100,
      height: 50,
      x: 110,
      y: 95,
      scrim: { color: 'black', opacity: 0.5, padding: 10 },
    });
    const { ctx } = makeContext(params, {
      video: fileAsset(backgroundVideo, 'video'),
      card: fileAsset(redCard, 'image'),
    });

    const assets = await overlayNode.execute(ctx);
    // Well outside the scrim rect the background is untouched.
    const outside = pixelAt(frameRgbBytes(assets.video.path, 30), 50, 120);
    expect(isBlueDominant(outside), `outside pixel ${JSON.stringify(outside)}`).toBe(true);
    // 5 px left of the card: inside the scrim padding. The blend happens
    // in limited-range YUV (where pure blue carries little luma), so the
    // darkened pixel is measured against the untouched one: at opacity
    // 0.5 its blue channel drops below half but stays above black.
    const scrimPixel = pixelAt(frameRgbBytes(assets.video.path, 30), 105, 120);
    expect(scrimPixel.blue, `scrim pixel ${JSON.stringify(scrimPixel)}`).toBeLessThan(
      outside.blue / 2,
    );
    expect(scrimPixel.blue).toBeGreaterThan(8);
    expect(scrimPixel.red).toBeLessThan(60);
    // Before the window the scrim is off too.
    const before = pixelAt(frameRgbBytes(assets.video.path, 14), 105, 120);
    expect(isBlueDominant(before), `before pixel ${JSON.stringify(before)}`).toBe(true);
  }, 180_000);

  it('throws CR-E2001 when the video input asset is missing', async () => {
    const params = OverlayParamsSchema.parse({ startFrame: 10, endFrame: 20 });
    const { ctx } = makeContext(params, { card: fileAsset(redCard, 'image') });

    await expect(overlayNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
  }, 60_000);

  it('throws CR-E2001 when the card input asset is missing', async () => {
    const params = OverlayParamsSchema.parse({ startFrame: 10, endFrame: 20 });
    const { ctx } = makeContext(params, { video: fileAsset(backgroundVideo, 'video') });

    await expect(overlayNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
  }, 60_000);

  it('throws CR-E3002 for a corrupt card file and leaves no output behind', async () => {
    const corrupt = join(scratchDir, 'corrupt-card.png');
    writeFileSync(corrupt, 'this is not a png');
    const params = OverlayParamsSchema.parse({ startFrame: 10, endFrame: 20 });
    const { ctx, tmpDir } = makeContext(params, {
      video: fileAsset(backgroundVideo, 'video'),
      card: fileAsset(corrupt, 'image'),
    });

    await expect(overlayNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3002' },
    });
    expect(existsSync(join(tmpDir, 'overlay.mp4'))).toBe(false);
  }, 60_000);

  it('throws CR-E3001 for a missing video file and leaves no output behind', async () => {
    const missing = join(scratchDir, 'does-not-exist.mp4');
    const params = OverlayParamsSchema.parse({ startFrame: 10, endFrame: 20 });
    const { ctx, tmpDir } = makeContext(params, {
      video: fileAsset(missing, 'video'),
      card: fileAsset(redCard, 'image'),
    });

    await expect(overlayNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3001' },
    });
    expect(existsSync(join(tmpDir, 'overlay.mp4'))).toBe(false);
  }, 60_000);

  it('throws CR-E3003 when the window runs past the source frames', async () => {
    const params = OverlayParamsSchema.parse({
      startFrame: 50,
      endFrame: 90,
      width: 100,
      height: 50,
      x: 110,
      y: 95,
    });
    const { ctx, tmpDir } = makeContext(params, {
      video: fileAsset(backgroundVideo, 'video'),
      card: fileAsset(redCard, 'image'),
    });

    await expect(overlayNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3003' },
    });
    expect(existsSync(join(tmpDir, 'overlay.mp4'))).toBe(false);
  }, 60_000);

  it('composites over a silent video and writes no audio stream', async () => {
    const params = OverlayParamsSchema.parse({
      startFrame: 15,
      endFrame: 45,
      width: 100,
      height: 50,
      x: 110,
      y: 95,
    });
    const { ctx } = makeContext(params, {
      video: fileAsset(silentVideo, 'video'),
      card: fileAsset(redCard, 'image'),
    });

    const assets = await overlayNode.execute(ctx);

    expect(streamCodecs(assets.video.path)).toEqual({ video: 'h264', audio: null });
    const pixel = pixelAt(frameRgbBytes(assets.video.path, 30), 160, 120);
    expect(isRedDominant(pixel), `frame 30 pixel ${JSON.stringify(pixel)}`).toBe(true);
  }, 180_000);

  it('throws CR-E3002 when the video rate differs from the timeline rate', async () => {
    const params = OverlayParamsSchema.parse({
      startFrame: 10,
      endFrame: 20,
      width: 100,
      height: 50,
      x: 110,
      y: 95,
    });
    const { ctx, tmpDir } = makeContext(params, {
      video: fileAsset(mismatchedRateVideo, 'video'),
      card: fileAsset(redCard, 'image'),
    });

    // The timeline runs at 30 fps (makeContext) and the fixture at 25 fps:
    // retiming it silently would desync the copied audio from the picture.
    const thrown = await overlayNode.execute(ctx).catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(CutwrightError);
    if (thrown instanceof CutwrightError) {
      expect(thrown.finding.code).toBe('CR-E3002');
      expect(thrown.finding.data).toMatchObject({ reason: 'frame-rate-mismatch' });
    }
    expect(existsSync(join(tmpDir, 'overlay.mp4'))).toBe(false);
  }, 180_000);

  it('prepares a 4K card separately under a 4K base and composites it (finding 2)', async () => {
    // A 3840x2160 base (3 frames) and a 3840x2160 card scaled to
    // 800x450: execute must decode/resize the card in its own capped
    // step first, then loop the prepared image, so the composite
    // pass never decodes two 4K streams at once (C9).
    const fourKVideo = join(scratchDir, 'base-4k.mp4');
    generateMedia(
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=blue:size=3840x2160:rate=30:duration=0.1',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-preset',
        'ultrafast',
        '-crf',
        '28',
        '-threads',
        '2',
        fourKVideo,
      ],
      '4k base',
    );
    const fourKCard = join(scratchDir, 'card-4k.png');
    generateMedia(
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=red:size=3840x2160',
        '-frames:v',
        '1',
        fourKCard,
      ],
      '4k card',
    );
    const params = OverlayParamsSchema.parse({
      startFrame: 0,
      endFrame: 3,
      width: 800,
      height: 450,
      x: 100,
      y: 100,
    });
    const { ctx } = makeContext(params, {
      video: fileAsset(fourKVideo, 'video'),
      card: fileAsset(fourKCard, 'image'),
    });

    const assets = await overlayNode.execute(ctx);

    expect(countVideoFrames(assets.video.path)).toBe(3);
  }, 180_000);

  it('refuses two 4K inputs that stay 4K after scaling (finding 2)', async () => {
    // No scale params: the prepared card would still be 4K, so the
    // separate step cannot help and execute refuses before spawning.
    const fourKVideo = join(scratchDir, 'base-4k.mp4');
    const fourKCard = join(scratchDir, 'card-4k.png');
    if (!existsSync(fourKVideo)) {
      generateMedia(
        [
          '-nostdin',
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-f',
          'lavfi',
          '-i',
          'color=c=blue:size=3840x2160:rate=30:duration=0.1',
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          '-preset',
          'ultrafast',
          '-crf',
          '28',
          '-threads',
          '2',
          fourKVideo,
        ],
        '4k base',
      );
    }
    if (!existsSync(fourKCard)) {
      generateMedia(
        [
          '-nostdin',
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-f',
          'lavfi',
          '-i',
          'color=c=red:size=3840x2160',
          '-frames:v',
          '1',
          fourKCard,
        ],
        '4k card',
      );
    }
    const params = OverlayParamsSchema.parse({
      startFrame: 0,
      endFrame: 3,
      x: 0,
      y: 0,
    });
    const { ctx, tmpDir } = makeContext(params, {
      video: fileAsset(fourKVideo, 'video'),
      card: fileAsset(fourKCard, 'image'),
    });

    await expect(overlayNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E3003' },
    });
    expect(existsSync(join(tmpDir, 'overlay.mp4'))).toBe(false);
  }, 180_000);
});
