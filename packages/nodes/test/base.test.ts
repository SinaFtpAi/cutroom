import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Locks, NodeContext } from '@cutwright/core';
import { CutwrightError } from '@cutwright/core';
import { probeMedia, run as runMedia } from '@cutwright/media';
import type { MemoryCapKind } from '@cutwright/media';
import { afterAll, describe, expect, it } from 'vitest';

import {
  BASE_ALPHA_DECODER_MEMORY_MB,
  BASE_DECODER_MEMORY_MB,
  BASE_ENCODER_MEMORY_MB,
  BASE_MEMORY_MB,
  BaseParamsSchema,
  applySplitGrade,
  baseChildFailure,
  blurAlphaMask,
  buildBaseAlphaDecodeArgs,
  buildBaseDecodeArgs,
  buildBaseEncodeArgs,
  createBaseNode,
  validateBaseCameraRows,
  warpAlphaFrame,
  warpRgbFrame,
} from '../src/base.js';
import type { CameraDocument } from '../src/camera.js';

/**
 * Tests for the `base` node kind (task P4.07): rendering `base.mp4`
 * from P4.06 camera rows the way the Studio series kit `build.py`
 * `base` command does: area-downscale the source to the `work`
 * share, warp every frame sub-pixel onto the output grid with its
 * camera row (border replicate for layouts `F`/`P`, black for `S`),
 * apply the matte-split grade when an alpha is wired (person
 * contrast on the person, saturation and exposure on the
 * background, feathered between), and master-encode with dense
 * keyframes at exactly the timeline frame count.
 */

/** Scratch folder for synthetic media, removed after the suite. */
const scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-base-test-'));

/** Silent logger type matching `NodeContext['log']`. */
type TestLogger = NodeContext<ReturnType<typeof BaseParamsSchema.parse>>['log'];

/** Logger that drops every line; output assertions read files instead. */
const silentLogger: TestLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

afterAll(() => {
  rmSync(scratchDir, { recursive: true, force: true });
});

/** Fake locks that never block a unit test (the camera suite pattern). */
const fakeLocks: Locks = {
  acquireHeavy: () => Promise.resolve({ path: 'heavy.lock', release: () => Promise.resolve() }),
  acquireGpu: () => Promise.resolve({ path: 'gpu.lock', release: () => Promise.resolve() }),
  acquireRunLock: () => Promise.resolve({ path: 'run.lock', release: () => Promise.resolve() }),
};

/**
 * Runs one ffmpeg command through the capped media runner.
 *
 * @param args - ffmpeg arguments without the executable.
 */
async function ffmpeg(args: readonly string[]): Promise<void> {
  await runMedia('ffmpeg', [...args], { memoryMb: 1024 });
}

/**
 * Builds one camera row for the warp helpers and synthetic executes.
 *
 * @param overrides - Row fields to replace.
 * @returns The row.
 */
function cameraRow(
  overrides: Partial<CameraDocument['rows'][number]> = {},
): CameraDocument['rows'][number] {
  return {
    f: 0,
    seg: 'L01',
    line: 'L01',
    layout: 'F',
    shot: 0,
    shot_f0: 0,
    zoom: 1,
    x0: 0,
    y0: 0,
    scale: 0.5,
    eye: [0, 0],
    head_top: null,
    head_cx: null,
    shoulder: null,
    personFree: false,
    ...overrides,
  };
}

/**
 * Builds a synthetic graded-size input clip and its camera document
 * in the scratch folder: a `testsrc2` portrait clip of the given
 * size and frame count.
 *
 * @param options - Clip size, frame count and output width.
 * @returns Paths of the clip and camera document.
 */
async function syntheticClip(options: {
  width: number;
  height: number;
  frames: number;
  outputWidth: number;
  outputHeight: number;
  /** Clip frame rate; the camera document stays at 30 fps. */
  rate?: number;
}): Promise<{ videoPath: string; cameraPath: string }> {
  const rate = options.rate ?? 30;
  const name = `clip-${String(options.width)}x${String(options.height)}-${String(options.frames)}f-${String(rate)}fps`;
  const videoPath = join(scratchDir, `${name}.mp4`);
  const cameraPath = join(scratchDir, `${name}-camera.json`);
  await ffmpeg([
    '-v',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `testsrc2=size=${String(options.width)}x${String(options.height)}:rate=${String(rate)}:duration=${String(options.frames / rate)}`,
    '-frames:v',
    String(options.frames),
    '-c:v',
    'libx264',
    '-crf',
    '12',
    videoPath,
  ]);
  const scale = options.outputWidth / options.width;
  const document: CameraDocument = {
    fps: 30,
    frames: options.frames,
    rows: Array.from({ length: options.frames }, (_, index) =>
      cameraRow({ f: index, scale, zoom: 1 }),
    ),
  };
  writeFileSync(cameraPath, JSON.stringify(document), 'utf8');
  return { videoPath, cameraPath };
}

/**
 * Runs the base node execute step directly against synthetic assets.
 *
 * @param options - Input clip, camera document and extra execute inputs.
 * @returns The stamped base asset.
 */
async function executeBase(options: {
  videoPath: string;
  cameraPath: string;
  alphaPath?: string;
  params?: Record<string, unknown>;
  dir: string;
  /** Memory-cap detection override for the cap-refusal test. */
  detectMemoryCap?: (() => Promise<MemoryCapKind>) | undefined;
}): Promise<Asset> {
  const directory = mkdtempSync(join(scratchDir, 'exec-'));
  const video: Asset = {
    key: 'base-video-key',
    type: 'video',
    path: options.videoPath,
    sha256: 'a'.repeat(64),
    bytes: 1,
    producedBy: { node: 'tighten', kind: 'tighten', kindVersion: '1', inputs: [] },
  };
  const camera: Asset = {
    key: 'base-camera-key',
    type: 'json',
    path: options.cameraPath,
    sha256: 'b'.repeat(64),
    bytes: 1,
    producedBy: { node: 'camera', kind: 'camera', kindVersion: '1', inputs: [] },
  };
  const inputs: Record<string, Asset> = { video, camera };
  if (options.alphaPath !== undefined) {
    inputs.alpha = {
      key: 'base-alpha-key',
      type: 'matte',
      path: options.alphaPath,
      sha256: 'c'.repeat(64),
      bytes: 1,
      producedBy: { node: 'matte', kind: 'matte', kindVersion: '2', inputs: [] },
    };
  }
  const context: NodeContext<ReturnType<typeof BaseParamsSchema.parse>> = {
    params: BaseParamsSchema.parse(
      options.params ?? {
        format: { width: 32, height: 48, fps: 30 },
        work: 1,
        cameraOutputWidth: 32,
      },
    ),
    inputs,
    tmpDir: options.dir,
    outDir: join(directory, 'out'),
    rate: { num: 30, den: 1 },
    log: silentLogger,
    signal: new AbortController().signal,
    findings: { add: () => undefined },
    locks: fakeLocks,
  };
  const node =
    options.detectMemoryCap === undefined
      ? createBaseNode()
      : createBaseNode({ detectMemoryCap: options.detectMemoryCap });
  const { base } = await node.execute(context);
  return base;
}

describe('BaseParamsSchema', () => {
  it('parses the compiler base params (format) and fills the kit defaults', () => {
    const params = BaseParamsSchema.parse({ format: { width: 1080, height: 1920, fps: 30 } });
    expect(params.format.width).toBe(1080);
    expect(params.format.height).toBe(1920);
    // Kit WORK share (build.py: 4K frames area-downscaled to 0.6).
    expect(params.work).toBe(0.6);
    expect(params.alphaScale).toBe(0.5);
    expect(params.cameraOutputWidth).toBe(1080);
    // Identity split-grade defaults: a plain warp of already graded
    // footage when no alpha and no split values are wired.
    expect(params.personContrast).toBe(1);
    expect(params.bgSaturation).toBe(1);
    expect(params.bgExposureStops).toBe(0);
    expect(params.bgFeatherPx).toBe(0);
  });

  it('refuses a work share outside (0, 1] and odd output sizes (yuv420p)', () => {
    expect(() =>
      BaseParamsSchema.parse({ format: { width: 1080, height: 1920, fps: 30 }, work: 1.5 }),
    ).toThrow();
    expect(() =>
      BaseParamsSchema.parse({ format: { width: 1081, height: 1920, fps: 30 } }),
    ).toThrow();
  });

  it('declares the sum of the three concurrent child caps as its memory', () => {
    // Each child keeps its measured 2048 MB cap; the declaration
    // is their sum so executor admission reserves all three.
    expect(BASE_DECODER_MEMORY_MB).toBe(2048);
    expect(BASE_ALPHA_DECODER_MEMORY_MB).toBe(2048);
    expect(BASE_ENCODER_MEMORY_MB).toBe(2048);
    expect(BASE_MEMORY_MB).toBe(
      BASE_DECODER_MEMORY_MB + BASE_ALPHA_DECODER_MEMORY_MB + BASE_ENCODER_MEMORY_MB,
    );
    const node = createBaseNode();
    expect(node.kind).toBe('base');
    expect(node.resources).toMatchObject({ heavy: true, memoryMb: BASE_MEMORY_MB, decoders4k: 1 });
    expect(node.inputs).toEqual({ video: 'video', camera: 'json' });
    expect(node.optionalInputs).toEqual({ alpha: 'matte' });
    expect(node.outputs).toEqual({ base: 'video' });
    expect(node.deterministic).toBe(true);
  });
});

describe('buildBaseDecodeArgs and buildBaseEncodeArgs', () => {
  it('decodes area-scaled to the work size in rgb24, capped at the timeline frames', () => {
    const args = buildBaseDecodeArgs({
      inputPath: 'in.mp4',
      workWidth: 1296,
      workHeight: 2304,
      frameCount: 2967,
    });
    expect(args.join(' ')).toContain('scale=1296:2304:flags=area');
    expect(args.join(' ')).toContain('format=rgb24');
    expect(args).toContain('2967');
    expect(args).toContain('in.mp4');
  });

  it('master-encodes rgb24 with dense keyframes (CRF 12, GOP one second), bt709 tv', () => {
    const args = buildBaseEncodeArgs({
      outputPath: 'base.mp4',
      width: 1080,
      height: 1920,
      rate: { num: 30, den: 1 },
    });
    const joined = args.join(' ');
    expect(joined).toContain('libx264');
    expect(joined).toContain('-crf');
    expect(args[args.indexOf('-crf') + 1]).toBe('12');
    expect(args[args.indexOf('-g') + 1]).toBe('30');
    expect(args[args.indexOf('-s') + 1]).toBe('1080x1920');
    expect(joined).toContain('yuv420p');
    expect(joined).toContain('bt709');
    expect(joined).toContain('faststart');
  });

  it('caps encoder threads at 2 only for a 4K-class output', () => {
    const fourKOut = buildBaseEncodeArgs({
      outputPath: 'base.mp4',
      width: 1440,
      height: 2560,
      rate: { num: 30, den: 1 },
      fourK: true,
    });
    expect(fourKOut[fourKOut.indexOf('-threads') + 1]).toBe('2');
    const reelOut = buildBaseEncodeArgs({
      outputPath: 'base.mp4',
      width: 1080,
      height: 1920,
      rate: { num: 30, den: 1 },
    });
    expect(reelOut).not.toContain('-threads');
  });

  it('caps alpha decoder threads at 2 only for a 4K-class alpha', () => {
    const fourKAlpha = buildBaseAlphaDecodeArgs({
      inputPath: 'alpha.mp4',
      alphaWidth: 2160,
      alphaHeight: 3840,
      frameCount: 10,
      fourK: true,
    });
    // Input-side option: threads comes before -i.
    expect(fourKAlpha.indexOf('-threads')).toBeLessThan(fourKAlpha.indexOf('-i'));
    expect(fourKAlpha[fourKAlpha.indexOf('-threads') + 1]).toBe('2');
    expect(fourKAlpha.join(' ')).toContain('scale=2160:3840:flags=area');
    const smallAlpha = buildBaseAlphaDecodeArgs({
      inputPath: 'alpha.mp4',
      alphaWidth: 1080,
      alphaHeight: 1920,
      frameCount: 10,
    });
    expect(smallAlpha).not.toContain('-threads');
  });
});

describe('baseChildFailure', () => {
  const options = {
    label: 'decode',
    capMb: BASE_DECODER_MEMORY_MB,
    reason: 'decode-failed',
    hint: 'Check the input video decodes cleanly.',
  };

  it('maps a cap-killed child to CR-E9101 with the cap named', () => {
    const failure = baseChildFailure(
      { code: null, signal: 'SIGKILL', stderrTail: [], spawnError: null },
      options,
    );
    expect(failure?.finding.code).toBe('CR-E9101');
    expect(failure?.finding.message).toContain('2048 MB');
    expect(failure?.finding.hint).toContain('2048 MB');
    expect(failure?.finding.data).toMatchObject({ memoryMb: 2048, reason: 'memory-cap-exceeded' });
  });

  it('keeps the spawn error message in the data and its error as the cause', () => {
    const cause = new Error('spawn ffmpeg ENOENT');
    const failure = baseChildFailure(
      {
        code: null,
        signal: null,
        stderrTail: [],
        spawnError: cause.message,
        spawnErrorCause: cause,
      },
      options,
    );
    expect(failure?.finding.code).toBe('CR-E2001');
    expect(failure?.finding.data).toMatchObject({ spawnError: 'spawn ffmpeg ENOENT' });
    expect(failure?.finding.message).toContain('spawn ffmpeg ENOENT');
    expect(failure?.cause).toBe(cause);
  });

  it('returns null on a clean exit and the generic failure otherwise', () => {
    expect(
      baseChildFailure({ code: 0, signal: null, stderrTail: [], spawnError: null }, options),
    ).toBeNull();
    const failure = baseChildFailure(
      { code: 1, signal: null, stderrTail: ['boom'], spawnError: null },
      options,
    );
    expect(failure?.finding.code).toBe('CR-E2001');
    expect(failure?.finding.data).toMatchObject({ reason: 'decode-failed' });
  });
});

describe('validateBaseCameraRows', () => {
  it('accepts contiguous rows whose frames field matches the row count', () => {
    const document: CameraDocument = {
      fps: 30,
      frames: 2,
      rows: [cameraRow({ f: 0 }), cameraRow({ f: 1 })],
    };
    expect(() => {
      validateBaseCameraRows(document);
    }).not.toThrow();
  });

  it('refuses a frames field that disagrees with the rows (CR-E3503)', () => {
    const document: CameraDocument = { fps: 30, frames: 3, rows: [cameraRow({ f: 0 })] };
    let caught: unknown;
    try {
      validateBaseCameraRows(document);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CutwrightError);
    expect((caught as CutwrightError).finding.code).toBe('CR-E3503');
  });

  it('refuses a gap in the per-frame row numbering (CR-E3503)', () => {
    const document: CameraDocument = {
      fps: 30,
      frames: 2,
      rows: [cameraRow({ f: 0 }), cameraRow({ f: 2 })],
    };
    let caught: unknown;
    try {
      validateBaseCameraRows(document);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CutwrightError);
    expect((caught as CutwrightError).finding.code).toBe('CR-E3503');
  });

  it('refuses an unknown layout and a non-positive scale (CR-E3503)', () => {
    const badLayout = {
      fps: 30,
      frames: 1,
      rows: [cameraRow({ layout: 'X' as CameraDocument['rows'][number]['layout'] })],
    };
    let caughtLayout: unknown;
    try {
      validateBaseCameraRows(badLayout);
    } catch (error) {
      caughtLayout = error;
    }
    expect(caughtLayout).toBeInstanceOf(CutwrightError);
    expect((caughtLayout as CutwrightError).finding.code).toBe('CR-E3503');
    const badScale = { fps: 30, frames: 1, rows: [cameraRow({ scale: 0 })] };
    let caughtScale: unknown;
    try {
      validateBaseCameraRows(badScale);
    } catch (error) {
      caughtScale = error;
    }
    expect(caughtScale).toBeInstanceOf(CutwrightError);
    expect((caughtScale as CutwrightError).finding.code).toBe('CR-E3503');
  });
});

describe('warpRgbFrame', () => {
  it('reproduces the source at integer-aligned zoom-1 samples (bicubic interpolates)', () => {
    // 4x4 source with distinct values; work 1, row scale maps output
    // 1:1 onto source pixels (referenceWidth = outputWidth).
    const source = new Uint8Array([
      10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 160, 170, 180, 190, 200,
      210, 220, 230, 240, 15, 25, 35, 45, 55, 65, 75, 85, 95, 105, 115, 125, 135, 145, 155, 165,
      175, 185, 195, 205, 215, 225, 235, 245,
    ]);
    const out = warpRgbFrame({
      source,
      sourceWidth: 4,
      sourceHeight: 4,
      outputWidth: 4,
      outputHeight: 4,
      x0: 0,
      y0: 0,
      scale: 1,
      work: 1,
      referenceWidth: 4,
      border: 'replicate',
    });
    expect([...out]).toEqual([...source]);
  });

  it('shifts a linear ramp by a sub-pixel amount exactly (half-way between taps)', () => {
    // Horizontal ramp 0,16,32,... in a 1-row-high image widened to 2
    // rows; sampling 0.5 px right of each integer must add 8.
    const width = 8;
    const source = new Uint8Array(width * 2 * 3);
    for (let y = 0; y < 2; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const offset = (y * width + x) * 3;
        source[offset] = x * 16;
        source[offset + 1] = x * 16;
        source[offset + 2] = x * 16;
      }
    }
    const out = warpRgbFrame({
      source,
      sourceWidth: width,
      sourceHeight: 2,
      outputWidth: width,
      outputHeight: 2,
      x0: 0.5,
      y0: 0,
      scale: 1,
      work: 1,
      referenceWidth: width,
      border: 'replicate',
    });
    // Interior pixels sit half-way between ramp neighbours.
    expect(out[(0 * width + 2) * 3]).toBe(40);
    expect(out[(0 * width + 5) * 3]).toBe(88);
    expect(out[(1 * width + 3) * 3]).toBe(56);
  });

  it('fills constant border black above the source (layout S), replicate keeps the edge', () => {
    // Constant 200 frame; y0 = -2 puts the first two output rows
    // wholly above the source: constant border makes them black,
    // replicate repeats the edge row.
    const source = new Uint8Array(4 * 4 * 3).fill(200);
    const base = {
      source,
      sourceWidth: 4,
      sourceHeight: 4,
      outputWidth: 4,
      outputHeight: 4,
      x0: 0,
      y0: -2,
      scale: 1,
      work: 1,
      referenceWidth: 4,
    };
    const constant = warpRgbFrame({ ...base, border: 'constant' });
    expect(constant[0]).toBe(0);
    expect(constant[4 * 3]).toBe(0);
    expect(constant[8 * 3]).toBe(200);
    const replicate = warpRgbFrame({ ...base, border: 'replicate' });
    expect(replicate[0]).toBe(200);
    expect(replicate[8 * 3]).toBe(200);
  });

  it('honours the work share: source coordinates scale by work inside the work frame', () => {
    // Work frame is the source at half size (2x2 from a 4x4 logical
    // source). A row with x0 = 2 (source px) at scale 1 must sample
    // the work frame at x = 1, i.e. the second work pixel.
    const source = new Uint8Array([0, 0, 0, 100, 100, 100, 0, 0, 0, 100, 100, 100]);
    const out = warpRgbFrame({
      source,
      sourceWidth: 2,
      sourceHeight: 2,
      outputWidth: 2,
      outputHeight: 2,
      x0: 0,
      y0: 0,
      scale: 1,
      work: 0.5,
      referenceWidth: 2,
      border: 'replicate',
    });
    // Output (1,0) samples work x = 0.5 (between 0 and 100): interior
    // of a 2-tap neighbourhood is not pinned; output (0,0) samples
    // work 0 exactly and must be 0.
    expect(out[0]).toBe(0);
    expect(out[(0 * 2 + 1) * 3] ?? 0).toBeGreaterThan(0);
    expect(out[(0 * 2 + 1) * 3] ?? 0).toBeLessThan(100);
  });
});

describe('warpAlphaFrame and blurAlphaMask', () => {
  it('warps alpha bilinearly with black outside (the kit alpha warp)', () => {
    const source = new Uint8Array([0, 100, 200, 255]);
    const out = warpAlphaFrame({
      source,
      sourceWidth: 2,
      sourceHeight: 2,
      outputWidth: 4,
      outputHeight: 2,
      x0: 0,
      y0: -1,
      scale: 1,
      alphaScale: 0.5,
      referenceWidth: 4,
    });
    // Top row samples half a pixel above alpha row 0, so the black
    // border blends in at half weight (kit bilinear behaviour):
    // row-0 values 0 and 100 appear halved across the doubling.
    expect(out[0]).toBe(0);
    expect(out[1]).toBeCloseTo(25 / 255);
    expect(out[2]).toBeCloseTo(50 / 255);
    expect(out[3]).toBeCloseTo(25 / 255);
    // Second row samples alpha y = 0: left half is the 0/100 pair.
    expect(out[4]).toBe(0);
    expect(out[5]).toBeCloseTo(50 / 255);
  });

  it('keeps a constant mask constant under blur and identity at sigma 0', () => {
    const width = 8;
    const height = 8;
    const constant = new Float32Array(width * height).fill(0.7);
    const blurred = blurAlphaMask(constant, width, height, 3);
    for (const value of blurred) {
      expect(value).toBeCloseTo(0.7, 5);
    }
    const identity = blurAlphaMask(constant, width, height, 0);
    expect([...identity]).toEqual([...constant]);
  });

  it('spreads an impulse without overshoot (mask stays in 0..1)', () => {
    const width = 9;
    const height = 9;
    const mask = new Float32Array(width * height);
    mask[4 * width + 4] = 1;
    const blurred = blurAlphaMask(mask, width, height, 2);
    const centre = blurred[4 * width + 4] ?? 0;
    expect(centre).toBeGreaterThan(0);
    expect(centre).toBeLessThan(1);
    expect(blurred[4 * width + 6] ?? 0).toBeGreaterThan(0);
    for (const value of blurred) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }
  });

  it('matches the documented Gaussian width at sigma 0.5 and sigma 6 (impulse variance)', () => {
    // Measure the variance of a blurred impulse on a grid three
    // kernel radii wide on each side of the impulse, so edge
    // replication cannot distort it. A box approximation sized by an
    // integer radius spreads sigma 0.5 to variance 2.0 and sigma 6
    // to 42.0; the true Gaussian stays close to sigma^2.
    for (const testCase of [
      { sigma: 0.5, minRatio: 0.75, maxRatio: 1.05 },
      { sigma: 6, minRatio: 0.9, maxRatio: 1.05 },
    ]) {
      const radius = Math.ceil(3 * testCase.sigma);
      const size = 6 * radius + 1;
      const centre = (size - 1) / 2;
      const mask = new Float32Array(size * size);
      mask[centre * size + centre] = 1;
      const blurred = blurAlphaMask(mask, size, size, testCase.sigma);
      let mass = 0;
      let xMoment = 0;
      let yMoment = 0;
      for (let y = 0; y < size; y += 1) {
        for (let x = 0; x < size; x += 1) {
          const value = blurred[y * size + x] ?? 0;
          mass += value;
          xMoment += value * (x - centre) ** 2;
          yMoment += value * (y - centre) ** 2;
        }
      }
      expect(mass).toBeCloseTo(1, 4);
      const expectedVariance = testCase.sigma ** 2;
      expect(xMoment / mass).toBeGreaterThan(expectedVariance * testCase.minRatio);
      expect(xMoment / mass).toBeLessThan(expectedVariance * testCase.maxRatio);
      expect(yMoment / mass).toBeGreaterThan(expectedVariance * testCase.minRatio);
      expect(yMoment / mass).toBeLessThan(expectedVariance * testCase.maxRatio);
    }
  });
});

describe('applySplitGrade', () => {
  it('is the identity when every split value is neutral, mask or not', () => {
    const frame = new Uint8Array([10, 128, 250, 64, 200, 30]);
    const out = applySplitGrade({
      frame,
      width: 2,
      height: 1,
      mask: new Float32Array([0, 1]),
      personContrast: 1,
      bgSaturation: 1,
      bgExposureStops: 0,
    });
    expect([...out]).toEqual([...frame]);
  });

  it('applies only the person S-curve where the mask is 1', () => {
    // Kit s_curve with gain 2 at x = 64/255: a = 1, out = x +
    // (x - 0.5) * (1 - (2x - 1)^2) = 0.0637 -> 16 after kit rounding.
    const frame = new Uint8Array([64, 64, 64]);
    const out = applySplitGrade({
      frame,
      width: 1,
      height: 1,
      mask: new Float32Array([1]),
      personContrast: 2,
      bgSaturation: 0,
      bgExposureStops: 0,
    });
    expect([...out]).toEqual([16, 16, 16]);
  });

  it('desaturates and scales exposure where the mask is 0 (background)', () => {
    // Pure red background with saturation 0 collapses to its luma
    // 0.2126 * 255 = 54.2; exposure -2.2 stops halves it (2^(-1)):
    // 27.1 -> 27 with kit rounding. No +0.5 overshoot past 27.6.
    const frame = new Uint8Array([255, 0, 0]);
    const out = applySplitGrade({
      frame,
      width: 1,
      height: 1,
      mask: new Float32Array([0]),
      personContrast: 1,
      bgSaturation: 0,
      bgExposureStops: -2.2,
    });
    expect([...out]).toEqual([27, 27, 27]);
  });

  it('blends person and background by the feathered mask between values', () => {
    // Person curve gain 2 maps 64 -> 16 (above); background with
    // saturation 1 and no exposure keeps 64. Mask 0.5 lands midway:
    // (16.25 + 64) / 2 = 40.1 -> 40 with kit +0.5 floor.
    const frame = new Uint8Array([64, 64, 64]);
    const out = applySplitGrade({
      frame,
      width: 1,
      height: 1,
      mask: new Float32Array([0.5]),
      personContrast: 2,
      bgSaturation: 1,
      bgExposureStops: 0,
    });
    expect([...out]).toEqual([40, 40, 40]);
  });
});

describe('base node execute (synthetic)', () => {
  it('renders exactly the camera frame count at the format size', async () => {
    const { videoPath, cameraPath } = await syntheticClip({
      width: 64,
      height: 96,
      frames: 9,
      outputWidth: 32,
      outputHeight: 48,
    });
    const dir = mkdtempSync(join(scratchDir, 'out-'));
    const base = await executeBase({ videoPath, cameraPath, dir });
    expect(base.type).toBe('video');
    expect(existsSync(base.path)).toBe(true);
    const probe = await probeMedia(base.path);
    expect(probe.width).toBe(32);
    expect(probe.height).toBe(48);
    expect(probe.durationFrames).toBe(9);
  }, 120_000);

  it('refuses when the input ends before the camera frame count (CR-E3503)', async () => {
    const { videoPath } = await syntheticClip({
      width: 64,
      height: 96,
      frames: 4,
      outputWidth: 32,
      outputHeight: 48,
    });
    // Camera document promises 9 frames; the clip holds 4.
    const cameraPath = join(scratchDir, 'short-camera.json');
    const rows = Array.from({ length: 9 }, (_, index) => cameraRow({ f: index, scale: 0.5 }));
    writeFileSync(cameraPath, JSON.stringify({ fps: 30, frames: 9, rows }), 'utf8');
    const dir = mkdtempSync(join(scratchDir, 'short-'));
    await expect(executeBase({ videoPath, cameraPath, dir })).rejects.toMatchObject({
      finding: { code: 'CR-E3503' },
    });
  }, 120_000);

  it('refuses a camera document outside the P4.06 shape (CR-E3503)', async () => {
    const { videoPath } = await syntheticClip({
      width: 64,
      height: 96,
      frames: 3,
      outputWidth: 32,
      outputHeight: 48,
    });
    const cameraPath = join(scratchDir, 'bad-camera.json');
    writeFileSync(
      cameraPath,
      JSON.stringify({ fps: 30, frames: 1, rows: [{ nope: true }] }),
      'utf8',
    );
    const dir = mkdtempSync(join(scratchDir, 'bad-'));
    await expect(executeBase({ videoPath, cameraPath, dir })).rejects.toMatchObject({
      finding: { code: 'CR-E3503' },
    });
  }, 120_000);

  it('applies the matte-split grade when an alpha is wired', async () => {
    const { videoPath, cameraPath } = await syntheticClip({
      width: 64,
      height: 96,
      frames: 3,
      outputWidth: 32,
      outputHeight: 48,
    });
    // Half-scale (alphaScale 0.5 of the 64x96 source) constant-white
    // alpha: the whole frame is "person", so bg saturation 0 must
    // not grey it; the person curve is neutral, so the output must
    // still carry colour (testsrc channels, before split grey-out).
    const alphaPath = join(scratchDir, 'alpha.mp4');
    await ffmpeg([
      '-v',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=white:size=32x48:rate=30:duration=0.1',
      '-frames:v',
      '3',
      '-c:v',
      'libx264',
      '-crf',
      '12',
      '-pix_fmt',
      'gray',
      alphaPath,
    ]);
    const dir = mkdtempSync(join(scratchDir, 'split-'));
    const base = await executeBase({
      videoPath,
      cameraPath,
      alphaPath,
      dir,
      params: {
        format: { width: 32, height: 48, fps: 30 },
        work: 1,
        cameraOutputWidth: 32,
        alphaScale: 0.5,
        personContrast: 1,
        bgSaturation: 0,
        bgFeatherPx: 2,
      },
    });
    expect(existsSync(base.path)).toBe(true);
    // A centre still must keep channel separation (person path),
    // not collapse to grey (background path).
    const stillPath = join(scratchDir, 'split-still.png');
    await ffmpeg([
      '-v',
      'error',
      '-ss',
      '0.05',
      '-i',
      base.path,
      '-frames:v',
      '1',
      '-y',
      stillPath,
    ]);
    const png = readFileSync(stillPath);
    expect(png.length).toBeGreaterThan(0);
    // testsrc2 centre is saturated colour; decode it raw and compare
    // channels: at least one pixel with channel spread over 20.
    const rawPath = join(scratchDir, 'split.raw');
    await ffmpeg([
      '-v',
      'error',
      '-i',
      stillPath,
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      '-y',
      rawPath,
    ]);
    const raw = readFileSync(rawPath);
    let maxSpread = 0;
    for (let offset = 0; offset + 2 < raw.length; offset += 3) {
      const r = raw[offset] ?? 0;
      const g = raw[offset + 1] ?? 0;
      const b = raw[offset + 2] ?? 0;
      maxSpread = Math.max(maxSpread, Math.max(r, g, b) - Math.min(r, g, b));
    }
    expect(maxSpread).toBeGreaterThan(20);
  }, 180_000);

  it('refuses a 24 fps input on a 30 fps timeline (CR-E3503)', async () => {
    const { videoPath, cameraPath } = await syntheticClip({
      width: 64,
      height: 96,
      frames: 3,
      outputWidth: 32,
      outputHeight: 48,
      rate: 24,
    });
    const dir = mkdtempSync(join(scratchDir, 'rate24-'));
    await expect(executeBase({ videoPath, cameraPath, dir })).rejects.toMatchObject({
      finding: { code: 'CR-E3503', data: { reason: 'video-frame-rate-mismatch' } },
    });
  }, 120_000);

  it('refuses a 24 fps alpha on a 30 fps timeline (CR-E3503)', async () => {
    const { videoPath, cameraPath } = await syntheticClip({
      width: 64,
      height: 96,
      frames: 3,
      outputWidth: 32,
      outputHeight: 48,
    });
    const alphaPath = join(scratchDir, 'alpha24.mp4');
    await ffmpeg([
      '-v',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=white:size=32x48:rate=24:duration=0.125',
      '-frames:v',
      '3',
      '-c:v',
      'libx264',
      '-crf',
      '12',
      '-pix_fmt',
      'gray',
      alphaPath,
    ]);
    const dir = mkdtempSync(join(scratchDir, 'alpha-rate24-'));
    await expect(executeBase({ videoPath, cameraPath, alphaPath, dir })).rejects.toMatchObject({
      finding: { code: 'CR-E3503', data: { reason: 'alpha-frame-rate-mismatch' } },
    });
  }, 120_000);

  it('refuses a row window larger than the source picture (CR-E3503)', async () => {
    const { videoPath } = await syntheticClip({
      width: 64,
      height: 96,
      frames: 3,
      outputWidth: 32,
      outputHeight: 48,
    });
    const cameraPath = join(scratchDir, 'window-too-large-camera.json');
    const rows = Array.from({ length: 3 }, (_, index) => cameraRow({ f: index, scale: 0.25 }));
    writeFileSync(cameraPath, JSON.stringify({ fps: 30, frames: 3, rows }), 'utf8');
    const dir = mkdtempSync(join(scratchDir, 'too-large-'));
    await expect(executeBase({ videoPath, cameraPath, dir })).rejects.toMatchObject({
      finding: { code: 'CR-E3503', data: { reason: 'window-larger-than-source' } },
    });
  }, 120_000);

  it('refuses a row window origin outside the source picture (CR-E3503)', async () => {
    const { videoPath } = await syntheticClip({
      width: 64,
      height: 96,
      frames: 3,
      outputWidth: 32,
      outputHeight: 48,
    });
    // F/P: past the right edge would replicate-smear silently.
    const xCameraPath = join(scratchDir, 'origin-x-camera.json');
    const xRows = Array.from({ length: 3 }, (_, index) =>
      cameraRow({ f: index, scale: 0.5, layout: 'F', x0: 65 }),
    );
    writeFileSync(xCameraPath, JSON.stringify({ fps: 30, frames: 3, rows: xRows }), 'utf8');
    const xDir = mkdtempSync(join(scratchDir, 'origin-x-'));
    await expect(
      executeBase({ videoPath, cameraPath: xCameraPath, dir: xDir }),
    ).rejects.toMatchObject({
      finding: { code: 'CR-E3503', data: { reason: 'window-origin-out-of-range' } },
    });
    // S: below the bottom edge would render black.
    const sBelowPath = join(scratchDir, 'origin-s-below-camera.json');
    const sBelowRows = Array.from({ length: 3 }, (_, index) =>
      cameraRow({ f: index, scale: 0.5, layout: 'S', y0: 96 }),
    );
    writeFileSync(sBelowPath, JSON.stringify({ fps: 30, frames: 3, rows: sBelowRows }), 'utf8');
    const sBelowDir = mkdtempSync(join(scratchDir, 'origin-s-below-'));
    await expect(
      executeBase({ videoPath, cameraPath: sBelowPath, dir: sBelowDir }),
    ).rejects.toMatchObject({
      finding: { code: 'CR-E3503', data: { reason: 'window-origin-out-of-range' } },
    });
    // S: entirely above the source shows no picture at all.
    const sAbovePath = join(scratchDir, 'origin-s-above-camera.json');
    const sAboveRows = Array.from({ length: 3 }, (_, index) =>
      cameraRow({ f: index, scale: 0.5, layout: 'S', y0: -97 }),
    );
    writeFileSync(sAbovePath, JSON.stringify({ fps: 30, frames: 3, rows: sAboveRows }), 'utf8');
    const sAboveDir = mkdtempSync(join(scratchDir, 'origin-s-above-'));
    await expect(
      executeBase({ videoPath, cameraPath: sAbovePath, dir: sAboveDir }),
    ).rejects.toMatchObject({
      finding: { code: 'CR-E3503', data: { reason: 'window-origin-out-of-range' } },
    });
  }, 120_000);

  it('refuses a video longer than the camera row count (CR-E3503)', async () => {
    const { videoPath } = await syntheticClip({
      width: 64,
      height: 96,
      frames: 7,
      outputWidth: 32,
      outputHeight: 48,
    });
    // Camera promises 3 rows; the 7-frame clip would otherwise be
    // silently truncated by the decode frame cap.
    const cameraPath = join(scratchDir, 'long-video-camera.json');
    const rows = Array.from({ length: 3 }, (_, index) => cameraRow({ f: index, scale: 0.5 }));
    writeFileSync(cameraPath, JSON.stringify({ fps: 30, frames: 3, rows }), 'utf8');
    const dir = mkdtempSync(join(scratchDir, 'long-video-'));
    await expect(executeBase({ videoPath, cameraPath, dir })).rejects.toMatchObject({
      finding: { code: 'CR-E3503', data: { reason: 'video-frame-count-mismatch' } },
    });
  }, 120_000);

  it('refuses an alpha longer than the camera row count (CR-E3503)', async () => {
    const { videoPath, cameraPath } = await syntheticClip({
      width: 64,
      height: 96,
      frames: 3,
      outputWidth: 32,
      outputHeight: 48,
    });
    const alphaPath = join(scratchDir, 'alpha-long.mp4');
    await ffmpeg([
      '-v',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=white:size=32x48:rate=30:duration=0.3',
      '-frames:v',
      '7',
      '-c:v',
      'libx264',
      '-crf',
      '12',
      '-pix_fmt',
      'gray',
      alphaPath,
    ]);
    const dir = mkdtempSync(join(scratchDir, 'alpha-long-'));
    await expect(executeBase({ videoPath, cameraPath, alphaPath, dir })).rejects.toMatchObject({
      finding: { code: 'CR-E3503', data: { reason: 'alpha-frame-count-mismatch' } },
    });
  }, 120_000);

  it('fails the loop with encode-failed when the encoder dies at open (CR-E2001)', async () => {
    const { videoPath, cameraPath } = await syntheticClip({
      width: 64,
      height: 96,
      frames: 30,
      outputWidth: 32,
      outputHeight: 48,
    });
    const dir = mkdtempSync(join(scratchDir, 'encoder-dead-'));
    // Pre-create the encoder's temp output as a directory so
    // ffmpeg fails at open and its stdin breaks mid-render.
    mkdirSync(join(dir, 'out', `base.${String(process.pid)}.tmp.mp4`), { recursive: true });
    await expect(executeBase({ videoPath, cameraPath, dir })).rejects.toMatchObject({
      finding: { code: 'CR-E2001', data: { reason: 'encode-failed' } },
    });
  }, 120_000);

  it('refuses to spawn uncapped when no memory cap mechanism works (CR-E2001)', async () => {
    const { videoPath, cameraPath } = await syntheticClip({
      width: 64,
      height: 96,
      frames: 3,
      outputWidth: 32,
      outputHeight: 48,
    });
    const dir = mkdtempSync(join(scratchDir, 'no-cap-'));
    await expect(
      executeBase({
        videoPath,
        cameraPath,
        dir,
        detectMemoryCap: () => Promise.resolve<MemoryCapKind>('none'),
      }),
    ).rejects.toMatchObject({
      finding: { code: 'CR-E2001', data: { reason: 'memory-cap-unavailable' } },
    });
    expect(existsSync(join(dir, 'out', 'base.mp4'))).toBe(false);
  }, 120_000);
});
