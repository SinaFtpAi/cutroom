import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Asset, Finding, NodeContext } from '@cutwright/core';
import { CutwrightError, toFrame } from '@cutwright/core';
import type { MediaProbe } from '@cutwright/media';
import { probeMedia } from '@cutwright/media';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  FINISH_DEFAULT_GRAIN_SEED,
  FINISH_MEMORY_MB,
  FinishParamsSchema,
  assertFinishOutput,
  buildFinishArgs,
  createFinishNode,
  finishNode,
} from '../src/finish.js';
import type { FinishParams } from '../src/finish.js';

/**
 * Tests for the `finish` node kind (task P6.11): seeded film grain,
 * vignette, regional blur, sharpen and halation on the base video,
 * after the grade and before the compositor. Builder tests pin the
 * exact ffmpeg arguments (the media package has no builders for
 * `noise`, `vignette`, `gblur` or `blend`, so the node spells those
 * filter texts itself and validates them here); execute tests run the
 * real ffmpeg on a synthetic clip and pin frame count, size, codec,
 * audio copy, per-treatment pixel behaviour, golden stills under
 * `tests/golden/finish/` (regenerate with `CUTWRIGHT_UPDATE_GOLDEN=1`),
 * and bit-identical outputs across two runs (constitution C3).
 */

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const GOLDEN_DIR = join(REPO_ROOT, 'tests', 'golden', 'finish');

/** Golden floor from `plan/testing.md` section 3 (browser-path PSNR). */
const MIN_GOLDEN_PSNR_DB = 45;
/** Largest committed golden still, in bytes (`plan/testing.md` section 3). */
const MAX_GOLDEN_BYTES = 200 * 1024;
/** Width and height of the synthetic source clip, in pixels. */
const CLIP_WIDTH = 320;
const CLIP_HEIGHT = 240;
/** Frames in the synthetic source clip (1 s at 30 fps). */
const CLIP_FRAMES = 30;

/** Scratch folder holding the generated clip, removed after the suite. */
let scratchDir = '';
/** Synthetic base-video clip the finish node runs over. */
let sourceClip = '';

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
 * Extracts the first frame of a video as an 8-bit luma plane.
 *
 * @param videoPath - Video file to read one frame from.
 * @returns The gray bytes of frame 0, row-major.
 */
function firstFrameLuma(videoPath: string): Uint8Array {
  const run = spawnSync(
    'ffmpeg',
    [
      '-nostdin',
      '-v',
      'error',
      '-i',
      videoPath,
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'gray',
      'pipe:1',
    ],
    { timeout: 120_000, maxBuffer: 64 * 1024 * 1024 },
  );
  expect(run.status, `frame extract failed for ${videoPath}`).toBe(0);
  return new Uint8Array(run.stdout);
}

/**
 * Extracts one still PNG from a video file.
 *
 * @param videoPath - Video file whose first frame is wanted.
 * @param pngPath - PNG file to write.
 */
function extractStill(videoPath: string, pngPath: string): void {
  const run = spawnSync(
    'ffmpeg',
    ['-nostdin', '-v', 'error', '-y', '-i', videoPath, '-frames:v', '1', pngPath],
    { encoding: 'utf8', timeout: 120_000 },
  );
  expect(run.status, `still extract failed for ${videoPath}`).toBe(0);
}

/**
 * Peak signal-to-noise ratio between two same-size luma planes.
 *
 * @param first - First luma plane.
 * @param second - Second luma plane.
 * @returns PSNR in decibels; infinite when the planes are identical.
 */
function lumaPsnrDb(first: Uint8Array, second: Uint8Array): number {
  expect(second.length).toBe(first.length);
  let squaredError = 0;
  for (let index = 0; index < first.length; index += 1) {
    const difference = (first[index] ?? 0) - (second[index] ?? 0);
    squaredError += difference * difference;
  }
  if (squaredError === 0) {
    return Number.POSITIVE_INFINITY;
  }
  const meanSquaredError = squaredError / first.length;
  return 10 * Math.log10((255 * 255) / meanSquaredError);
}

/**
 * Mean luma of one rectangle of a luma plane.
 *
 * @param luma - Luma plane bytes.
 * @param width - Plane width in pixels.
 * @param rectangle - Rectangle to average, in plane pixels.
 * @returns Mean luma value, 0 to 255.
 */
function meanLuma(
  luma: Uint8Array,
  width: number,
  rectangle: { x: number; y: number; width: number; height: number },
): number {
  let total = 0;
  let count = 0;
  for (let row = rectangle.y; row < rectangle.y + rectangle.height; row += 1) {
    for (let column = rectangle.x; column < rectangle.x + rectangle.width; column += 1) {
      total += luma[row * width + column] ?? 0;
      count += 1;
    }
  }
  return total / count;
}

/**
 * Population standard deviation of one rectangle of a luma plane:
 * blurred detail lowers it, sharpened detail raises it.
 *
 * @param luma - Luma plane bytes.
 * @param width - Plane width in pixels.
 * @param rectangle - Rectangle to measure, in plane pixels.
 * @returns Standard deviation of the rectangle luma values.
 */
function lumaStdDev(
  luma: Uint8Array,
  width: number,
  rectangle: { x: number; y: number; width: number; height: number },
): number {
  const mean = meanLuma(luma, width, rectangle);
  let squared = 0;
  let count = 0;
  for (let row = rectangle.y; row < rectangle.y + rectangle.height; row += 1) {
    for (let column = rectangle.x; column < rectangle.x + rectangle.width; column += 1) {
      const difference = (luma[row * width + column] ?? 0) - mean;
      squared += difference * difference;
      count += 1;
    }
  }
  return Math.sqrt(squared / count);
}

/**
 * SHA-256 of a file, for the bit-identical two-runs check.
 *
 * @param path - File to hash.
 * @returns The hex digest.
 */
function sha256OfFile(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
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
    producedBy: { node: 'base', kind: 'base', kindVersion: '1', inputs: [] },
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
 * Builds a fake probe of a finished file for the post-encode guard
 * tests: a 30 fps H.264 video at the clip size unless overridden.
 *
 * @param options - Frame count, width, height and codec to report.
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
    frameRate: { num: 30, den: 1 },
    durationSeconds: options.frames / 30,
    durationFrames: toFrame(options.frames),
    reportedFrameCount: options.frames,
    color: { primaries: 'bt709', transfer: 'bt709', space: 'bt709', range: 'tv' },
    hdr: 'none',
    appleLog: 'not-apple-log',
  };
  return {
    path: '/media/finished.mp4',
    formatName: 'mov,mp4,m4a,3gp,3g2,mj2',
    durationSeconds: options.frames / 30,
    durationFrames: toFrame(options.frames),
    frameRate: { num: 30, den: 1 },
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
 * @param params - Already-parsed finish params.
 * @param inputs - Input assets by port name.
 * @returns The context plus its tmp and out folders.
 */
function makeContext(
  params: FinishParams,
  inputs: Record<string, Asset>,
): { ctx: NodeContext<FinishParams>; findings: Finding[]; tmpDir: string; outDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'cutwright-finish-ctx-'));
  const tmpDir = join(root, 'tmp');
  const outDir = join(root, 'out');
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const findings: Finding[] = [];
  const silent = (): void => undefined;
  const lock = (): Promise<{ path: string; release: () => Promise<void> }> =>
    Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
  const ctx: NodeContext<FinishParams> = {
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

/**
 * Parses finish params from a partial object for one execute test.
 *
 * @param partial - Param overrides over the defaults.
 * @returns The parsed params.
 */
function finishParams(partial: Record<string, unknown>): FinishParams {
  return FinishParamsSchema.parse(partial);
}

/**
 * Whether this run regenerates goldens instead of comparing them.
 *
 * @returns True when `CUTWRIGHT_UPDATE_GOLDEN=1` or `--update-golden` was passed.
 */
function goldenUpdateMode(): boolean {
  return process.env.CUTWRIGHT_UPDATE_GOLDEN === '1' || process.argv.includes('--update-golden');
}

/** One golden case: a still name and the params that produce it. */
interface GoldenCase {
  /** Golden file name stem under `tests/golden/finish/`. */
  id: string;
  /** Partial finish params for the case. */
  params: Record<string, unknown>;
}

/** The golden stills: one per treatment, plus all treatments combined. */
const GOLDEN_CASES: GoldenCase[] = [
  { id: 'grain', params: { grainStrength: 0.5, grainSeed: 424242 } },
  { id: 'vignette', params: { vignetteStrength: 0.6 } },
  {
    id: 'regional-blur',
    params: {
      blurRegion: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
      blurSigmaPx: 12,
      blurFeatherPx: 8,
    },
  },
  { id: 'sharpen', params: { sharpenAmount: 0.7 } },
  { id: 'halation', params: { halationStrength: 0.6, halationRadiusPx: 18 } },
  {
    id: 'combined',
    params: {
      grainStrength: 0.35,
      grainSeed: 424242,
      vignetteStrength: 0.4,
      sharpenAmount: 0.5,
      halationStrength: 0.4,
      halationRadiusPx: 14,
      blurRegion: { x: 0.1, y: 0.1, width: 0.4, height: 0.3 },
      blurSigmaPx: 10,
      blurFeatherPx: 6,
    },
  },
];

beforeAll(() => {
  scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-finish-'));
  sourceClip = join(scratchDir, 'base.mp4');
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
      `testsrc2=size=${String(CLIP_WIDTH)}x${String(CLIP_HEIGHT)}:rate=30:duration=1`,
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=1:sample_rate=48000',
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '18',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      sourceClip,
    ],
    'base',
  );
}, 180_000);

afterAll(() => {
  if (scratchDir !== '') {
    rmSync(scratchDir, { recursive: true, force: true });
  }
});

describe('finish node kind (P6.11)', () => {
  it('declares the kind shape with heavy 4K resources and deterministic output', () => {
    expect(finishNode.kind).toBe('finish');
    expect(finishNode.inputs).toEqual({ video: 'video' });
    expect(finishNode.outputs).toEqual({ video: 'video' });
    expect(finishNode.deterministic).toBe(true);
    expect(finishNode.resources).toEqual({
      heavy: true,
      memoryMb: FINISH_MEMORY_MB,
      decoders4k: 1,
    });
    expect(createFinishNode().kind).toBe('finish');
    expect(FINISH_DEFAULT_GRAIN_SEED).toBe(424242);
  });

  it('defaults every treatment off with the fixed grain seed, and rejects bad params', () => {
    expect(FinishParamsSchema.parse({})).toEqual({
      grainStrength: 0,
      grainSeed: 424242,
      vignetteStrength: 0,
      sharpenAmount: 0,
      halationStrength: 0,
      halationRadiusPx: 24,
      blurRegion: null,
      blurSigmaPx: 12,
      blurFeatherPx: 8,
    });
    expect(() => FinishParamsSchema.parse({ grainStrength: 1.5 })).toThrow();
    expect(() => FinishParamsSchema.parse({ grainSeed: -1 })).toThrow();
    expect(() => FinishParamsSchema.parse({ grainSeed: 1.5 })).toThrow();
    expect(() => FinishParamsSchema.parse({ vignetteStrength: -0.1 })).toThrow();
    expect(() => FinishParamsSchema.parse({ sharpenAmount: 2 })).toThrow();
    expect(() => FinishParamsSchema.parse({ halationStrength: 1.1 })).toThrow();
    expect(() => FinishParamsSchema.parse({ halationRadiusPx: -1 })).toThrow();
    // The pixel caps match the blur sigma cap: a halation radius past
    // the cap (and past ffmpeg gblur's 1024 sigma ceiling) must fail at
    // the schema, never inside ffmpeg.
    expect(FinishParamsSchema.parse({ halationRadiusPx: 150 }).halationRadiusPx).toBe(150);
    expect(() => FinishParamsSchema.parse({ halationRadiusPx: 151 })).toThrow();
    expect(() => FinishParamsSchema.parse({ halationRadiusPx: 1025 })).toThrow();
    expect(() => FinishParamsSchema.parse({ blurSigmaPx: 0 })).toThrow();
    expect(() => FinishParamsSchema.parse({ blurFeatherPx: -1 })).toThrow();
    expect(FinishParamsSchema.parse({ blurFeatherPx: 150 }).blurFeatherPx).toBe(150);
    expect(() => FinishParamsSchema.parse({ blurFeatherPx: 151 })).toThrow();
    expect(() =>
      FinishParamsSchema.parse({ blurRegion: { x: 0.6, y: 0, width: 0.5, height: 0.5 } }),
    ).toThrow();
    expect(() =>
      FinishParamsSchema.parse({ blurRegion: { x: 0, y: 0, width: 0, height: 0.5 } }),
    ).toThrow();
    expect(() => FinishParamsSchema.parse({ bogus: true })).toThrow();
  });

  it('builds seeded temporal grain, vignette, unsharp, screen halation and masked blur in finish order', () => {
    const args = buildFinishArgs({
      inputPath: '/media/base.mp4',
      outputPath: '/media/finished.mp4',
      params: finishParams({
        grainStrength: 0.5,
        grainSeed: 424242,
        vignetteStrength: 0.6,
        sharpenAmount: 0.7,
        halationStrength: 0.6,
        halationRadiusPx: 18,
        blurRegion: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
        blurSigmaPx: 12,
        blurFeatherPx: 8,
      }),
      sourceWidth: CLIP_WIDTH,
      sourceHeight: CLIP_HEIGHT,
      frameCount: toFrame(CLIP_FRAMES),
      frameRate: { num: 30, den: 1 },
      hasAudio: true,
      inputWidth: CLIP_WIDTH,
      inputHeight: CLIP_HEIGHT,
    });
    const graph = args[args.indexOf('-filter_complex') + 1] ?? '';
    expect(graph).toContain('noise=');
    expect(graph).toContain('c0s=25');
    expect(graph).toContain('c0f=t');
    expect(graph).toContain('c0_seed=424242');
    expect(graph).toContain('vignette=');
    expect(graph).toContain('unsharp=');
    expect(graph).toContain('blend=all_mode=screen');
    expect(graph).toContain('gblur=sigma=18');
    expect(graph).toContain('gblur=sigma=12');
    expect(graph).toContain('alphamerge');
    expect(graph).toContain('boxblur=luma_radius=8');
    expect(graph).toContain('drawbox=x=80:y=60:w=160:h=120');
    // Finish order: regional blur, halation, sharpen, vignette, grain.
    const blurAt = graph.indexOf('gblur=sigma=12');
    const halationAt = graph.indexOf('blend=all_mode=screen');
    const sharpenAt = graph.indexOf('unsharp=');
    const vignetteAt = graph.indexOf('vignette=');
    const grainAt = graph.indexOf('noise=');
    expect(blurAt).toBeGreaterThan(-1);
    expect(blurAt).toBeLessThan(halationAt);
    expect(halationAt).toBeLessThan(sharpenAt);
    expect(sharpenAt).toBeLessThan(vignetteAt);
    expect(vignetteAt).toBeLessThan(grainAt);
    expect(graph).toContain('setpts=PTS-STARTPTS');
    expect(args).toContain('libx264');
    expect(args[args.indexOf('-crf') + 1]).toBe('12');
    expect(args[args.indexOf('-frames:v') + 1]).toBe('30');
    expect(args[args.indexOf('-t') + 1]).toBe('1.000000');
    expect(args).toContain('-map_metadata');
    expect(args).toContain('copy');
    expect(args).not.toContain('-an');
    expect(args).not.toContain('-threads');
  });

  it('omits every treatment filter when all strengths are zero', () => {
    const args = buildFinishArgs({
      inputPath: '/media/base.mp4',
      outputPath: '/media/finished.mp4',
      params: finishParams({}),
      sourceWidth: CLIP_WIDTH,
      sourceHeight: CLIP_HEIGHT,
      frameCount: toFrame(CLIP_FRAMES),
      frameRate: { num: 30, den: 1 },
      hasAudio: false,
      inputWidth: CLIP_WIDTH,
      inputHeight: CLIP_HEIGHT,
    });
    const graph = args[args.indexOf('-filter_complex') + 1] ?? '';
    expect(graph).not.toContain('noise=');
    expect(graph).not.toContain('vignette=');
    expect(graph).not.toContain('unsharp=');
    expect(graph).not.toContain('blend=');
    expect(graph).not.toContain('gblur=');
    expect(args).toContain('-an');
  });

  it('rejects a blur region below two pixels and zero frames with registered codes', () => {
    const base = {
      inputPath: '/media/base.mp4',
      outputPath: '/media/finished.mp4',
      params: finishParams({
        blurRegion: { x: 0, y: 0, width: 0.001, height: 0.5 },
      }),
      sourceWidth: CLIP_WIDTH,
      sourceHeight: CLIP_HEIGHT,
      frameCount: toFrame(CLIP_FRAMES),
      frameRate: { num: 30, den: 1 },
      hasAudio: false,
      inputWidth: CLIP_WIDTH,
      inputHeight: CLIP_HEIGHT,
    };
    expect(thrownFindingCode(() => buildFinishArgs(base))).toBe('CR-E3003');
    expect(thrownFindingCode(() => buildFinishArgs({ ...base, frameCount: toFrame(0) }))).toBe(
      'CR-E3101',
    );
  });

  it('re-validates direct-caller params in the builder with CR-E3003', () => {
    const base = {
      inputPath: '/media/base.mp4',
      outputPath: '/media/finished.mp4',
      params: finishParams({}),
      sourceWidth: CLIP_WIDTH,
      sourceHeight: CLIP_HEIGHT,
      frameCount: toFrame(CLIP_FRAMES),
      frameRate: { num: 30, den: 1 },
      hasAudio: false,
      inputWidth: CLIP_WIDTH,
      inputHeight: CLIP_HEIGHT,
    };
    const withParams = (override: Partial<FinishParams>) => ({
      ...base,
      params: { ...base.params, ...override },
    });
    expect(thrownFindingCode(() => buildFinishArgs(withParams({ grainStrength: 1.5 })))).toBe(
      'CR-E3003',
    );
    expect(thrownFindingCode(() => buildFinishArgs(withParams({ grainSeed: 2147483646 })))).toBe(
      'CR-E3003',
    );
    expect(thrownFindingCode(() => buildFinishArgs(withParams({ halationRadiusPx: -1 })))).toBe(
      'CR-E3003',
    );
    // Direct callers bypass the schema, so the builder enforces the
    // cap itself, including past ffmpeg gblur's 1024 sigma ceiling.
    expect(thrownFindingCode(() => buildFinishArgs(withParams({ halationRadiusPx: 151 })))).toBe(
      'CR-E3003',
    );
    expect(thrownFindingCode(() => buildFinishArgs(withParams({ halationRadiusPx: 1025 })))).toBe(
      'CR-E3003',
    );
    expect(thrownFindingCode(() => buildFinishArgs(withParams({ blurSigmaPx: 0 })))).toBe(
      'CR-E3003',
    );
    expect(thrownFindingCode(() => buildFinishArgs(withParams({ blurSigmaPx: 151 })))).toBe(
      'CR-E3003',
    );
    expect(thrownFindingCode(() => buildFinishArgs(withParams({ blurFeatherPx: -1 })))).toBe(
      'CR-E3003',
    );
    expect(thrownFindingCode(() => buildFinishArgs(withParams({ blurFeatherPx: 151 })))).toBe(
      'CR-E3003',
    );
    expect(thrownFindingCode(() => buildFinishArgs({ ...base, sourceWidth: 0 }))).toBe('CR-E3003');
    expect(
      thrownFindingCode(() =>
        buildFinishArgs(withParams({ blurRegion: { x: 0.6, y: 0, width: 0.5, height: 0.5 } })),
      ),
    ).toBe('CR-E3003');
    expect(
      thrownFindingCode(() =>
        buildFinishArgs(withParams({ blurRegion: { x: -0.1, y: 0, width: 0.5, height: 0.5 } })),
      ),
    ).toBe('CR-E3003');
  });

  it('refuses halation and feather past the frame in the builder with CR-E3003', () => {
    // A value under the 150 px schema cap can still be past a small
    // frame: the builder compares against the probed frame, so a bad
    // param fails with CR-E3003 here instead of inside ffmpeg. The
    // halation ceiling is the frame's widest side and the feather
    // ceiling is its narrowest side, and the boundary itself passes.
    const smallFrameBase = {
      inputPath: '/media/base.mp4',
      outputPath: '/media/finished.mp4',
      params: finishParams({}),
      sourceWidth: 100,
      sourceHeight: 80,
      frameCount: toFrame(CLIP_FRAMES),
      frameRate: { num: 30, den: 1 },
      hasAudio: false,
      inputWidth: 100,
      inputHeight: 80,
    };
    const withSmallFrameParams = (override: Partial<FinishParams>) => ({
      ...smallFrameBase,
      params: { ...smallFrameBase.params, ...override },
    });
    const halationError = thrownError(() =>
      buildFinishArgs(withSmallFrameParams({ halationRadiusPx: 101 })),
    );
    expect(halationError.finding.code).toBe('CR-E3003');
    expect(halationError.finding.data).toMatchObject({
      field: 'halationRadiusPx',
      value: 101,
      sourceWidth: 100,
      sourceHeight: 80,
      maxPx: 100,
    });
    expect(() => buildFinishArgs(withSmallFrameParams({ halationRadiusPx: 100 }))).not.toThrow();

    const featherError = thrownError(() =>
      buildFinishArgs(withSmallFrameParams({ blurFeatherPx: 81 })),
    );
    expect(featherError.finding.code).toBe('CR-E3003');
    expect(featherError.finding.data).toMatchObject({
      field: 'blurFeatherPx',
      value: 81,
      sourceWidth: 100,
      sourceHeight: 80,
      maxPx: 80,
    });
    expect(() => buildFinishArgs(withSmallFrameParams({ blurFeatherPx: 80 }))).not.toThrow();
  });

  it('asserts finished frames, size and codec post-encode, throwing CR-E3101', () => {
    const guardBase = { outputPath: '/media/finished.mp4', sourcePath: '/media/base.mp4' };
    expect(() => {
      assertFinishOutput({
        ...guardBase,
        expectedFrameCount: CLIP_FRAMES,
        expectedWidth: CLIP_WIDTH,
        expectedHeight: CLIP_HEIGHT,
        outputProbe: probeOf({
          frames: CLIP_FRAMES,
          width: CLIP_WIDTH,
          height: CLIP_HEIGHT,
          codecName: 'h264',
        }),
      });
    }).not.toThrow();

    const shortByOne = thrownError(() => {
      assertFinishOutput({
        ...guardBase,
        expectedFrameCount: CLIP_FRAMES,
        expectedWidth: CLIP_WIDTH,
        expectedHeight: CLIP_HEIGHT,
        outputProbe: probeOf({
          frames: CLIP_FRAMES - 1,
          width: CLIP_WIDTH,
          height: CLIP_HEIGHT,
          codecName: 'h264',
        }),
      });
    });
    expect(shortByOne.finding.code).toBe('CR-E3101');
    expect(shortByOne.finding.message).toContain('expected 30 frames');
    expect(shortByOne.finding.message).toContain('got 29');

    const wrongSize = thrownError(() => {
      assertFinishOutput({
        ...guardBase,
        expectedFrameCount: CLIP_FRAMES,
        expectedWidth: CLIP_WIDTH,
        expectedHeight: CLIP_HEIGHT,
        outputProbe: probeOf({
          frames: CLIP_FRAMES,
          width: CLIP_WIDTH + 2,
          height: CLIP_HEIGHT,
          codecName: 'h264',
        }),
      });
    });
    expect(wrongSize.finding.code).toBe('CR-E3101');
    expect(wrongSize.finding.message).toContain('expected h264 at 320x240');
  });

  it('finishes a real clip keeping frames, size, codec and audio, stamps its asset', async () => {
    const { ctx } = makeContext(finishParams({ grainStrength: 0.4, vignetteStrength: 0.5 }), {
      video: fileAsset(sourceClip),
    });
    const outputs = await finishNode.execute(ctx);
    const finished = outputs.video;
    expect(finished.type).toBe('video');
    expect(finished.producedBy.kind).toBe('finish');
    const probe = await probeMedia(finished.path, { signal: ctx.signal });
    expect(probe.video?.codecName).toBe('h264');
    expect(Number(probe.durationFrames)).toBe(CLIP_FRAMES);
    expect(probe.width).toBe(CLIP_WIDTH);
    expect(probe.height).toBe(CLIP_HEIGHT);
    expect(probe.audio).not.toBeNull();
  }, 180_000);

  it('fails with CR-E2001 when the video input is missing', async () => {
    const { ctx } = makeContext(finishParams({}), {});
    await expect(finishNode.execute(ctx)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
  }, 60_000);

  it('is bit-identical across two runs with the same seeded grain', async () => {
    const params = finishParams({ grainStrength: 0.5, grainSeed: 424242 });
    const first = makeContext(params, { video: fileAsset(sourceClip) });
    const second = makeContext(params, { video: fileAsset(sourceClip) });
    const firstOut = await finishNode.execute(first.ctx);
    const secondOut = await finishNode.execute(second.ctx);
    expect(sha256OfFile(firstOut.video.path)).toBe(sha256OfFile(secondOut.video.path));
    expect(firstOut.video.sha256).toBe(secondOut.video.sha256);
  }, 240_000);

  it('changes pixels per treatment: vignette darkens corners, blur smooths its region', async () => {
    const sourceLuma = firstFrameLuma(sourceClip);
    const center = { x: 150, y: 110, width: 20, height: 20 };
    const corner = { x: 2, y: 2, width: 18, height: 18 };

    const vignetteCtx = makeContext(finishParams({ vignetteStrength: 0.8 }), {
      video: fileAsset(sourceClip),
    });
    const vignetted = await finishNode.execute(vignetteCtx.ctx);
    const vignetteLuma = firstFrameLuma(vignetted.video.path);
    expect(meanLuma(vignetteLuma, CLIP_WIDTH, corner)).toBeLessThan(
      meanLuma(sourceLuma, CLIP_WIDTH, corner),
    );
    expect(meanLuma(vignetteLuma, CLIP_WIDTH, center)).toBeGreaterThan(
      meanLuma(vignetteLuma, CLIP_WIDTH, corner),
    );

    const blurCtx = makeContext(
      finishParams({
        blurRegion: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
        blurSigmaPx: 12,
        blurFeatherPx: 8,
      }),
      { video: fileAsset(sourceClip) },
    );
    const blurred = await finishNode.execute(blurCtx.ctx);
    const blurLuma = firstFrameLuma(blurred.video.path);
    expect(lumaStdDev(blurLuma, CLIP_WIDTH, center)).toBeLessThan(
      lumaStdDev(sourceLuma, CLIP_WIDTH, center),
    );
  }, 240_000);

  it('matches a committed golden still for every treatment and the combined look', async () => {
    mkdirSync(GOLDEN_DIR, { recursive: true });
    const rendered = new Map<string, string>();
    for (const goldenCase of GOLDEN_CASES) {
      const { ctx } = makeContext(finishParams(goldenCase.params), {
        video: fileAsset(sourceClip),
      });
      const outputs = await finishNode.execute(ctx);
      const stillPath = join(ctx.tmpDir, `${goldenCase.id}.png`);
      extractStill(outputs.video.path, stillPath);
      rendered.set(goldenCase.id, stillPath);
    }
    const update = goldenUpdateMode();
    for (const goldenCase of GOLDEN_CASES) {
      const still = rendered.get(goldenCase.id) ?? '';
      const golden = join(GOLDEN_DIR, `${goldenCase.id}.png`);
      if (update) {
        copyFileSync(still, golden);
      }
      expect(existsSync(golden), `missing golden still for ${goldenCase.id}`).toBe(true);
      const goldenBytes = statSync(golden).size;
      expect(goldenBytes, `golden ${goldenCase.id} size`).toBeGreaterThan(0);
      expect(goldenBytes, `golden ${goldenCase.id} size`).toBeLessThan(MAX_GOLDEN_BYTES);
      const psnr = lumaPsnrDb(firstFrameLuma(still), firstFrameLuma(golden));
      expect(psnr, `golden ${goldenCase.id} PSNR`).toBeGreaterThanOrEqual(MIN_GOLDEN_PSNR_DB);
    }
  }, 600_000);
});
