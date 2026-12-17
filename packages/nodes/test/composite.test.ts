import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Finding, Logger, Locks, NodeContext } from '@cutwright/core';
import { CutwrightError } from '@cutwright/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CompositeParams } from '../src/composite.js';
import {
  CompositeParamsSchema,
  alphaModeAtFrame,
  buildCompositeArgs,
  compositeNode,
  compositeSegments,
} from '../src/composite.js';

/**
 * Tests for the range-limited alpha read in the `composite` node kind
 * (task P8.06): frames inside a matte range read the matte, frames
 * outside treat the person as opaque over the base, and the ffmpeg
 * argument builder pins that gate.
 */

let tempDirectory = '';

beforeEach(() => {
  tempDirectory = mkdtempSync(join(tmpdir(), 'cutwright-composite-'));
});

afterEach(() => {
  rmSync(tempDirectory, { recursive: true, force: true });
});

/** Fake locks that resolve immediately, for node contexts in tests. */
const fakeLocks: Locks = {
  acquireHeavy: () => Promise.resolve({ path: 'heavy.lock', release: () => Promise.resolve() }),
  acquireGpu: () => Promise.resolve({ path: 'gpu.lock', release: () => Promise.resolve() }),
  acquireRunLock: () => Promise.resolve({ path: 'run.lock', release: () => Promise.resolve() }),
};

/**
 * Builds one fake asset backed by a real file in the temp folder.
 *
 * @param name - File name inside the temp folder.
 * @param bytes - File content.
 * @param type - Port type stamped on the asset.
 * @returns The fake asset.
 */
function fakeAsset(name: string, bytes: string, type: Asset['type']): Asset {
  const path = join(tempDirectory, name);
  writeFileSync(path, bytes);
  return {
    key: `key-${name}`,
    type,
    path,
    sha256: 'b'.repeat(64),
    bytes: bytes.length,
    producedBy: { node: 'test', kind: 'test', kindVersion: '1', inputs: [] },
  };
}

/**
 * Builds a node context for the composite node.
 *
 * @param params - Validated composite params.
 * @param inputs - Input assets keyed by port name.
 * @returns The context.
 */
function fakeContext(
  params: CompositeParams,
  inputs: Record<string, Asset>,
): NodeContext<CompositeParams> {
  const findings: Finding[] = [];
  const log: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
  return {
    params,
    inputs,
    tmpDir: join(tempDirectory, 'tmp'),
    outDir: join(tempDirectory, 'out'),
    rate: { num: 30, den: 1 },
    log,
    signal: new AbortController().signal,
    findings: {
      add: (findingToAdd: Finding): void => {
        findings.push(findingToAdd);
      },
    },
    locks: fakeLocks,
  };
}

/**
 * Runs one composite execution expected to fail and returns the error.
 *
 * @param run - The execution promise expected to reject.
 * @returns The rejection as a CutwrightError, asserted by the caller.
 */
async function compositeFailure(run: Promise<unknown>): Promise<CutwrightError> {
  let caughtError: unknown = null;
  try {
    await run;
  } catch (error) {
    caughtError = error;
  }
  expect(caughtError).toBeInstanceOf(CutwrightError);
  return caughtError as CutwrightError;
}

/**
 * Makes one small solid-colour clip with ffmpeg's lavfi source.
 *
 * @param name - File name inside the temp folder.
 * @param color - lavfi colour name.
 * @param fps - Frame rate of the clip.
 * @param frames - Exact frame count of the clip.
 * @returns The clip path.
 */
function syntheticClip(name: string, color: string, fps: number, frames: number): string {
  const path = join(tempDirectory, name);
  const made = spawnSync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      `color=c=${color}:s=64x64:r=${String(fps)}:d=${String(frames / fps)}`,
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      path,
    ],
    { encoding: 'utf8', timeout: 60_000 },
  );
  expect(made.status).toBe(0);
  return path;
}

/**
 * Builds one asset pointing at an existing media file.
 *
 * @param path - Media file path.
 * @param type - Port type stamped on the asset.
 * @returns The fake asset.
 */
function assetForPath(path: string, type: Asset['type']): Asset {
  return {
    key: `key-${path}`,
    type,
    path,
    sha256: 'd'.repeat(64),
    bytes: 1,
    producedBy: { node: 'test', kind: 'test', kindVersion: '1', inputs: [] },
  };
}

describe('alphaModeAtFrame', () => {
  const ranges = [
    { startFrame: 85, endFrame: 145 },
    { startFrame: 285, endFrame: 355 },
  ];

  it('reads the matte inside a range and treats the person as opaque outside', () => {
    expect(alphaModeAtFrame(84, ranges)).toBe('opaque');
    expect(alphaModeAtFrame(85, ranges)).toBe('matte');
    expect(alphaModeAtFrame(144, ranges)).toBe('matte');
    expect(alphaModeAtFrame(145, ranges)).toBe('opaque');
    expect(alphaModeAtFrame(300, ranges)).toBe('matte');
    expect(alphaModeAtFrame(355, ranges)).toBe('opaque');
  });

  it('treats every frame as opaque when no range needs the person', () => {
    expect(alphaModeAtFrame(0, [])).toBe('opaque');
    expect(alphaModeAtFrame(1000, [])).toBe('opaque');
  });
});

describe('compositeSegments', () => {
  it('tiles the timeline with alternating opaque and matte segments, no gaps', () => {
    const segments = compositeSegments(400, [
      { startFrame: 85, endFrame: 145 },
      { startFrame: 285, endFrame: 355 },
    ]);
    expect(segments).toEqual([
      { startFrame: 0, endFrame: 85, mode: 'opaque' },
      { startFrame: 85, endFrame: 145, mode: 'matte' },
      { startFrame: 145, endFrame: 285, mode: 'opaque' },
      { startFrame: 285, endFrame: 355, mode: 'matte' },
      { startFrame: 355, endFrame: 400, mode: 'opaque' },
    ]);
  });

  it('returns one opaque segment for an empty range list and clamps ranges to the timeline', () => {
    expect(compositeSegments(100, [])).toEqual([{ startFrame: 0, endFrame: 100, mode: 'opaque' }]);
    expect(compositeSegments(100, [{ startFrame: 90, endFrame: 999 }])).toEqual([
      { startFrame: 0, endFrame: 90, mode: 'opaque' },
      { startFrame: 90, endFrame: 100, mode: 'matte' },
    ]);
    expect(compositeSegments(0, [{ startFrame: 0, endFrame: 10 }])).toEqual([]);
  });
});

describe('buildCompositeArgs', () => {
  it('gates the matte alpha to the ranges so the person stays opaque outside them', () => {
    const args = buildCompositeArgs({
      backPath: '/media/back.mp4',
      personPath: '/media/person.mp4',
      mattePath: '/media/alpha.mp4',
      outputPath: '/media/out.mp4',
      matteRanges: [
        { startFrame: 85, endFrame: 145 },
        { startFrame: 285, endFrame: 355 },
      ],
    });
    const filter = args.join(' ');
    expect(filter).toContain('maskedmerge');
    expect(filter).not.toContain('overlay=');
    expect(filter).not.toContain('alphamerge');
    // Inside the ranges the matte luma passes; outside it is forced to
    // 255 (opaque), so the back layer shows only behind the person
    // where a matte range covers the frame.
    expect(filter).toContain('geq=lum=');
    expect(filter).toContain('between(N\\,85\\,144)');
    expect(filter).toContain('between(N\\,285\\,354)');
    expect(filter).toContain('255');
    expect(args).toContain('/media/back.mp4');
    expect(args[args.length - 1]).toBe('/media/out.mp4');
  });

  it('forces full opacity when the range list is empty', () => {
    const args = buildCompositeArgs({
      backPath: '/media/back.mp4',
      personPath: '/media/person.mp4',
      mattePath: '/media/alpha.mp4',
      outputPath: '/media/out.mp4',
      matteRanges: [],
    });
    // No between() term: the gate expression is the constant 255.
    expect(args.join(' ')).not.toContain('between(N');
    expect(args.join(' ')).toContain("geq=lum='255'");
  });
});

describe('compositeParamsSchema', () => {
  it('rejects an inverted matte range', () => {
    expect(() =>
      CompositeParamsSchema.parse({
        rate: { num: 30, den: 1 },
        matteRanges: [{ startFrame: 100, endFrame: 100 }],
      }),
    ).toThrow();
  });
});

describe('composite node kind', () => {
  it('declares heavy resources with optional layer, matte and occluder inputs', () => {
    expect(compositeNode.kind).toBe('composite');
    expect(compositeNode.inputs).toEqual({ video: 'video' });
    expect(compositeNode.optionalInputs).toEqual({
      back: 'video',
      matte: 'matte',
      wall: 'video',
      occluder: 'matte',
      front: 'video',
      full: 'video',
    });
    expect(compositeNode.outputs).toEqual({ video: 'video' });
    expect(compositeNode.resources.heavy).toBe(true);
    // One ffmpeg pass decodes back, person and matte together
    // (constitution C9): the node holds the one 4K decoder slot.
    expect(compositeNode.resources.decoders4k).toBe(1);
  });

  it('shows the back layer only inside the matte range on a live ffmpeg run', async () => {
    // Synthetic 64x64 clips: a red back, a blue person, and a black
    // (fully transparent) alpha. Inside the matte range the back
    // must show (red); outside it the person stays opaque (blue).
    const backPath = syntheticClip('back.mp4', 'red', 10, 10);
    const personPath = syntheticClip('person.mp4', 'blue', 10, 10);
    const alphaPath = syntheticClip('alpha.mp4', 'black', 10, 10);
    mkdirSync(join(tempDirectory, 'tmp'), { recursive: true });
    const params = CompositeParamsSchema.parse({
      rate: { num: 10, den: 1 },
      matteRanges: [{ startFrame: 3, endFrame: 6 }],
    });
    const result = await compositeNode.execute(
      fakeContext(params, {
        video: assetForPath(personPath, 'video'),
        back: assetForPath(backPath, 'video'),
        matte: assetForPath(alphaPath, 'matte'),
      }),
    );
    /**
     * Reads the centre pixel of one output frame as RGB.
     *
     * @param frame - Zero-based frame index to extract.
     * @returns The centre pixel's [red, green, blue] bytes.
     */
    const centrePixel = (frame: number): [number, number, number] => {
      const extracted = spawnSync(
        'ffmpeg',
        [
          '-i',
          result.video.path,
          '-vf',
          `select=eq(n\\,${String(frame)}),crop=32:32:16:16,format=rgb24`,
          '-frames:v',
          '1',
          '-f',
          'rawvideo',
          '-',
        ],
        { timeout: 60_000 },
      );
      expect(extracted.status).toBe(0);
      const centerOffset = (16 * 32 + 16) * 3;
      return [
        extracted.stdout[centerOffset] ?? -1,
        extracted.stdout[centerOffset + 1] ?? -1,
        extracted.stdout[centerOffset + 2] ?? -1,
      ];
    };
    // Frame 0 is outside the range: opaque blue person.
    expect(centrePixel(0)[2]).toBeGreaterThan(200);
    expect(centrePixel(0)[0]).toBeLessThan(50);
    // Frame 4 is inside the range: black alpha lets the red back show.
    expect(centrePixel(4)[0]).toBeGreaterThan(200);
    expect(centrePixel(4)[2]).toBeLessThan(50);
  }, 120_000);

  it('refuses a back layer with matte ranges but no matte instead of silently keeping the person opaque', async () => {
    // The ranges declare the back must show; without a matte input
    // the copy-through would produce a person-only video that looks
    // like a successful composite.
    const video = fakeAsset('person.mp4', 'person-bytes', 'video');
    const back = fakeAsset('back.mp4', 'back-bytes', 'video');
    const params = CompositeParamsSchema.parse({
      rate: { num: 30, den: 1 },
      matteRanges: [{ startFrame: 85, endFrame: 145 }],
    });
    const error = await compositeFailure(
      compositeNode.execute(fakeContext(params, { video, back })),
    );
    expect(error.finding.code).toBe('CR-E2001');
    expect(error.finding.message).toContain('matte');
  });

  it('passes the person through unchanged when no range reads the matte, even with back and matte wired', async () => {
    // With an empty range list the person is opaque on every frame,
    // which is the person stream itself: no ffmpeg pass is needed.
    const video = fakeAsset('person.mp4', 'person-bytes', 'video');
    const back = fakeAsset('back.mp4', 'back-bytes', 'video');
    const matte = fakeAsset('alpha.mp4', 'alpha-bytes', 'matte');
    const params = CompositeParamsSchema.parse({
      rate: { num: 30, den: 1 },
      matteRanges: [],
    });
    const result = await compositeNode.execute(fakeContext(params, { video, back, matte }));
    expect(readFileSync(result.video.path, 'utf8')).toBe('person-bytes');
  });

  it('refuses a matte range that runs past the person stream', async () => {
    const backPath = syntheticClip('back.mp4', 'red', 10, 10);
    const personPath = syntheticClip('person.mp4', 'blue', 10, 10);
    const alphaPath = syntheticClip('alpha.mp4', 'black', 10, 10);
    mkdirSync(join(tempDirectory, 'tmp'), { recursive: true });
    const params = CompositeParamsSchema.parse({
      rate: { num: 10, den: 1 },
      matteRanges: [{ startFrame: 3, endFrame: 999 }],
    });
    const error = await compositeFailure(
      compositeNode.execute(
        fakeContext(params, {
          video: assetForPath(personPath, 'video'),
          back: assetForPath(backPath, 'video'),
          matte: assetForPath(alphaPath, 'matte'),
        }),
      ),
    );
    expect(error.finding.code).toBe('CR-E2001');
    expect(error.finding.message).toContain('past the person');
  }, 60_000);

  it('refuses a matte clip that does not cover the same frames as the person', async () => {
    // A short (for example per-range, unstitched) matte would gate
    // the wrong frames or truncate the picture after its last frame.
    const backPath = syntheticClip('back.mp4', 'red', 10, 10);
    const personPath = syntheticClip('person.mp4', 'blue', 10, 10);
    const alphaPath = syntheticClip('alpha.mp4', 'black', 10, 5);
    mkdirSync(join(tempDirectory, 'tmp'), { recursive: true });
    const params = CompositeParamsSchema.parse({
      rate: { num: 10, den: 1 },
      matteRanges: [{ startFrame: 3, endFrame: 6 }],
    });
    const error = await compositeFailure(
      compositeNode.execute(
        fakeContext(params, {
          video: assetForPath(personPath, 'video'),
          back: assetForPath(backPath, 'video'),
          matte: assetForPath(alphaPath, 'matte'),
        }),
      ),
    );
    expect(error.finding.code).toBe('CR-E2001');
    expect(error.finding.message).toContain('matte');
  }, 60_000);

  it('refuses a matte clip at a different frame rate than the planned ranges', async () => {
    // The gate counts matte frames by index, so a matte at another
    // rate would open and close ranges at the wrong timeline frames.
    const backPath = syntheticClip('back.mp4', 'red', 10, 10);
    const personPath = syntheticClip('person.mp4', 'blue', 10, 10);
    const alphaPath = syntheticClip('alpha.mp4', 'black', 20, 10);
    mkdirSync(join(tempDirectory, 'tmp'), { recursive: true });
    const params = CompositeParamsSchema.parse({
      rate: { num: 10, den: 1 },
      matteRanges: [{ startFrame: 3, endFrame: 6 }],
    });
    const error = await compositeFailure(
      compositeNode.execute(
        fakeContext(params, {
          video: assetForPath(personPath, 'video'),
          back: assetForPath(backPath, 'video'),
          matte: assetForPath(alphaPath, 'matte'),
        }),
      ),
    );
    expect(error.finding.code).toBe('CR-E2001');
    expect(error.finding.message).toContain('matte');
    expect(error.finding.message).toContain('rate');
  }, 60_000);

  it('refuses a back layer that ends before a matte range ends', async () => {
    // The overlay uses eofAction 'pass', so a short back would pass
    // the person through opaque for the rest of the range instead of
    // failing, and the person-driven output frame count would still
    // look right. Refuse before encoding instead.
    const backPath = syntheticClip('back.mp4', 'red', 10, 5);
    const personPath = syntheticClip('person.mp4', 'blue', 10, 10);
    const alphaPath = syntheticClip('alpha.mp4', 'black', 10, 10);
    mkdirSync(join(tempDirectory, 'tmp'), { recursive: true });
    const params = CompositeParamsSchema.parse({
      rate: { num: 10, den: 1 },
      matteRanges: [{ startFrame: 3, endFrame: 6 }],
    });
    const error = await compositeFailure(
      compositeNode.execute(
        fakeContext(params, {
          video: assetForPath(personPath, 'video'),
          back: assetForPath(backPath, 'video'),
          matte: assetForPath(alphaPath, 'matte'),
        }),
      ),
    );
    expect(error.finding.code).toBe('CR-E2001');
    expect(error.finding.message).toContain('back layer');
  }, 60_000);

  it('refuses a back layer at a different frame rate than the planned ranges', async () => {
    // The overlay pairs back and person frames by index after
    // setpts, so a back at another rate would show the wrong back
    // frames inside (and after) the matte ranges.
    const backPath = syntheticClip('back.mp4', 'red', 20, 10);
    const personPath = syntheticClip('person.mp4', 'blue', 10, 10);
    const alphaPath = syntheticClip('alpha.mp4', 'black', 10, 10);
    mkdirSync(join(tempDirectory, 'tmp'), { recursive: true });
    const params = CompositeParamsSchema.parse({
      rate: { num: 10, den: 1 },
      matteRanges: [{ startFrame: 3, endFrame: 6 }],
    });
    const error = await compositeFailure(
      compositeNode.execute(
        fakeContext(params, {
          video: assetForPath(personPath, 'video'),
          back: assetForPath(backPath, 'video'),
          matte: assetForPath(alphaPath, 'matte'),
        }),
      ),
    );
    expect(error.finding.code).toBe('CR-E2001');
    expect(error.finding.message).toContain('back layer');
    expect(error.finding.message).toContain('rate');
  }, 60_000);

  it('passes the person stream through unchanged when no back layer is wired', async () => {
    // With no back layer there is nothing behind the person to show,
    // so the composite is the person stream itself, matte or not.
    const video = fakeAsset('person.mp4', 'person-bytes', 'video');
    const params = CompositeParamsSchema.parse({
      rate: { num: 30, den: 1 },
      matteRanges: [{ startFrame: 85, endFrame: 145 }],
    });
    const result = await compositeNode.execute(fakeContext(params, { video }));
    expect(result.video.type).toBe('video');
    expect(readFileSync(result.video.path, 'utf8')).toBe('person-bytes');
    expect(result.video.bytes).toBe(12);
  });
});

/**
 * Runs one ffmpeg command expected to succeed.
 *
 * @param args - ffmpeg arguments, never a shell string.
 */
function ffmpegOrFail(args: readonly string[]): void {
  const made = spawnSync('ffmpeg', [...args], { encoding: 'utf8', timeout: 120_000 });
  expect(made.status, made.stderr.slice(-1000)).toBe(0);
}

/**
 * Builds one 64x64 grayscale mask clip from a luma expression.
 *
 * @param name - File name in the temp folder.
 * @param expression - ffmpeg geq expression for the luma plane.
 * @param frames - Frame count at 10 fps.
 * @returns The mask path.
 */
function syntheticMask(name: string, expression: string, frames: number): string {
  const path = join(tempDirectory, name);
  ffmpegOrFail([
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `color=c=black:s=64x64:r=10:d=${String(frames / 10)}`,
    '-vf',
    `format=gray,geq=lum='${expression}'`,
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-frames:v',
    String(frames),
    path,
  ]);
  return path;
}

/**
 * Builds one 64x64 ProRes 4444 layer with a red picture and the given
 * alpha expression, so the alpha channel and blend arithmetic are real.
 *
 * @param name - File name in the temp folder.
 * @param alphaExpression - ffmpeg geq expression for the alpha plane.
 * @param frames - Frame count at 10 fps.
 * @returns The layer path.
 */
function syntheticAlphaLayer(name: string, alphaExpression: string, frames: number): string {
  const path = join(tempDirectory, name);
  ffmpegOrFail([
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `color=c=black:s=64x64:r=10:d=${String(frames / 10)}`,
    '-vf',
    `format=rgba,geq=r='255':g='0':b='0':a='${alphaExpression}'`,
    '-c:v',
    'prores_ks',
    '-profile:v',
    '4444',
    '-pix_fmt',
    'yuva444p10le',
    '-frames:v',
    String(frames),
    path,
  ]);
  return path;
}

/**
 * Builds one 64x64 RGBA PNG layer with exact 8-bit colour and alpha
 * planes, so fractional alpha values reach the compositor without
 * video-encoder rounding.
 *
 * @param name - File name in the temp folder.
 * @param alpha - Alpha byte, 0 to 255.
 * @param color - RGB bytes; defaults to opaque red.
 * @returns The PNG path.
 */
function syntheticPngLayer(
  name: string,
  alpha: number,
  color: readonly [number, number, number] = [255, 0, 0],
): string {
  const path = join(tempDirectory, name);
  ffmpegOrFail([
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'color=c=black:s=64x64',
    '-frames:v',
    '1',
    '-vf',
    `format=rgba,geq=r='${String(color[0])}':g='${String(color[1])}':b='${String(color[2])}':a='${String(alpha)}'`,
    path,
  ]);
  return path;
}

/**
 * Reads one RGB pixel from one frame of a composited video.
 *
 * @param videoPath - Video to sample.
 * @param frame - Zero-based frame index.
 * @param x - Pixel column.
 * @param y - Pixel row.
 * @returns The [red, green, blue] bytes.
 */
function pixelAt(videoPath: string, frame: number, x: number, y: number): [number, number, number] {
  const extracted = spawnSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      videoPath,
      '-vf',
      `select=eq(n\\,${String(frame)}),format=rgb24`,
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      '-',
    ],
    { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 },
  );
  expect(extracted.status).toBe(0);
  const offset = (y * 64 + x) * 3;
  return [
    extracted.stdout[offset] ?? -1,
    extracted.stdout[offset + 1] ?? -1,
    extracted.stdout[offset + 2] ?? -1,
  ];
}

describe('P6.01 compositor layer stack', () => {
  it('stacks wall, back, full and front in float order with setpts on every input', () => {
    const args = buildCompositeArgs({
      basePath: '/media/base.mp4',
      mattePath: '/media/alpha.mp4',
      occluderPath: '/media/occluder.mp4',
      wallPath: '/media/wall.mov',
      backPath: '/media/back.mov',
      fullPath: '/media/full.png',
      frontPath: '/media/front.mov',
      outputPath: '/media/composite.mp4',
      matteRanges: [{ startFrame: 10, endFrame: 20 }],
      fullRanges: [{ startFrame: 30, endFrame: 40 }],
      frameCount: 50,
      frameRate: { num: 10, den: 1 },
    });
    const filter = args.join(' ');
    expect(filter).toContain('gbrpf32le');
    expect(filter).toContain('grayf32le');
    expect(filter).toContain("blend=all_expr='A*(1-B)'");
    expect(filter).toContain('maskedmerge');
    expect(filter).not.toContain('overlay=');
    expect(filter).not.toContain('alphamerge');
    // Full ranges drop the person: the gate returns 0 before the matte term.
    expect(filter).toContain('if(gt(between(N\\,30\\,39)\\,0)\\,0\\,');
    // Every input is re-timed (P8.06/P6.01 contract).
    expect(filter.match(/setpts=PTS-STARTPTS/gu)?.length).toBe(7);
    const wallAt = filter.indexOf('[wallRgb]');
    const backAt = filter.indexOf('[backRgb]');
    const fullAt = filter.indexOf('[fullRgb]');
    const frontAt = filter.indexOf('[frontRgb]');
    expect(wallAt).toBeGreaterThan(-1);
    expect(wallAt).toBeLessThan(backAt);
    expect(backAt).toBeLessThan(fullAt);
    expect(fullAt).toBeLessThan(frontAt);
    expect(args[args.indexOf('-crf') + 1]).toBe('12');
    expect(args).toContain('-loop');
    expect(args).toContain('-map');
    expect(args[args.length - 1]).toBe('/media/composite.mp4');
  });

  it('refuses a missing base path and a behind layer without the person matte', () => {
    expect(() =>
      buildCompositeArgs({
        outputPath: '/media/out.mp4',
        matteRanges: [],
      }),
    ).toThrow('base video path');
    expect(() =>
      buildCompositeArgs({
        basePath: '/media/base.mp4',
        backPath: '/media/back.mov',
        outputPath: '/media/out.mp4',
        matteRanges: [{ startFrame: 0, endFrame: 1 }],
      }),
    ).toThrow('person matte');
  });

  it('composites wall under back under front with person and occluder masks', async () => {
    const basePath = syntheticClip('base.mp4', 'blue', 10, 4);
    // Person mask covers x 0..31 and has a fractional 128 valley at
    // x 56..59. Occluder coverage sits at x 40..47, where the person
    // matte is fully 0, plus the same fractional 128 valley at x 56..59
    // so the float product of both masks is exercised.
    const mattePath = syntheticMask(
      'person.mp4',
      'if(lt(X\\,32)\\,255\\,if(between(X\\,56\\,59)\\,128\\,0))',
      4,
    );
    const occluderPath = syntheticMask(
      'occluder.mp4',
      'if(between(X\\,40\\,47)\\,255\\,if(between(X\\,56\\,59)\\,128\\,0))',
      4,
    );
    const wallPath = syntheticClip('wall.mp4', 'green', 10, 4);
    const backPath = syntheticAlphaLayer('back.mov', 'if(between(X\\,48\\,55)\\,255\\,0)', 4);
    const frontPath = syntheticAlphaLayer('front.mov', 'if(lt(X\\,8)\\,255\\,0)', 4);
    mkdirSync(join(tempDirectory, 'tmp'), { recursive: true });
    const params = CompositeParamsSchema.parse({
      rate: { num: 10, den: 1 },
      matteRanges: [{ startFrame: 0, endFrame: 4 }],
    });
    const result = await compositeNode.execute(
      fakeContext(params, {
        video: assetForPath(basePath, 'video'),
        matte: assetForPath(mattePath, 'matte'),
        occluder: assetForPath(occluderPath, 'matte'),
        wall: assetForPath(wallPath, 'video'),
        back: assetForPath(backPath, 'video'),
        front: assetForPath(frontPath, 'video'),
      }),
    );
    // Front over everything at x 4.
    expect(pixelAt(result.video.path, 0, 4, 32)[0]).toBeGreaterThan(150);
    // Person opaque at x 20 hides wall and back; base blue shows.
    expect(pixelAt(result.video.path, 0, 20, 32)[2]).toBeGreaterThan(150);
    // Outside both masks at x 36 the wall shows; ffmpeg's named green is
    // (0, 128, 0) in RGB.
    expect(pixelAt(result.video.path, 0, 36, 32)[1]).toBeGreaterThan(80);
    expect(pixelAt(result.video.path, 0, 36, 32)[2]).toBeLessThan(60);
    // Occluder coverage at x 44 (person matte 0) hides the wall, so the
    // blue base returns instead of green.
    expect(pixelAt(result.video.path, 0, 44, 32)[2]).toBeGreaterThan(150);
    expect(pixelAt(result.video.path, 0, 44, 32)[1]).toBeLessThan(60);
    // Back layer shows over wall in its alpha window at x 52.
    expect(pixelAt(result.video.path, 0, 52, 32)[0]).toBeGreaterThan(150);
    // At x 58 both masks are fractional (128/255): effective wall alpha
    // is (127/255)^2, so wall green blends with base blue rather than
    // snapping fully on or off. Expected green ~32, blue ~192.
    const fractional = pixelAt(result.video.path, 0, 58, 32);
    expect(fractional[1]).toBeGreaterThan(15);
    expect(fractional[1]).toBeLessThan(50);
    expect(fractional[2]).toBeGreaterThan(165);
    expect(fractional[2]).toBeLessThan(220);
    expect(fractional[1]).toBeLessThan(fractional[2]);
  }, 120_000);

  it('drops the person on full ranges so a behind layer shows through', async () => {
    const basePath = syntheticClip('base.mp4', 'blue', 10, 4);
    const mattePath = syntheticMask('person.mp4', '255', 4);
    const backPath = syntheticClip('back.mp4', 'red', 10, 4);
    mkdirSync(join(tempDirectory, 'tmp'), { recursive: true });
    const params = CompositeParamsSchema.parse({
      rate: { num: 10, den: 1 },
      matteRanges: [],
      fullRanges: [{ startFrame: 0, endFrame: 2 }],
    });
    const result = await compositeNode.execute(
      fakeContext(params, {
        video: assetForPath(basePath, 'video'),
        matte: assetForPath(mattePath, 'matte'),
        back: assetForPath(backPath, 'video'),
      }),
    );
    expect(pixelAt(result.video.path, 0, 32, 32)[0]).toBeGreaterThan(200);
    expect(pixelAt(result.video.path, 2, 32, 32)[2]).toBeGreaterThan(200);
  }, 120_000);

  it('keeps fractional alpha across multiple layers in float without 8-bit intermediate rounding', () => {
    const basePath = syntheticClip('fractional-base.mp4', 'black', 10, 4);
    const firstLayerPath = syntheticPngLayer('fractional-first.png', 1);
    const secondLayerPath = syntheticPngLayer('fractional-second.png', 64);
    const builderArgs = buildCompositeArgs({
      basePath,
      fullPath: firstLayerPath,
      frontPath: secondLayerPath,
      outputPath: join(tempDirectory, 'fractional.mp4'),
      matteRanges: [],
      frameCount: 4,
      frameRate: { num: 10, den: 1 },
    });
    const filterComplexIndex = builderArgs.indexOf('-filter_complex');
    const filterComplex = builderArgs[filterComplexIndex + 1] ?? '';
    expect(filterComplex).not.toContain('overlay=');
    expect(filterComplex).not.toContain('alphamerge');
    expect(filterComplex.match(/maskedmerge/gu)?.length).toBe(2);
    expect(filterComplex.match(/format=yuv420p/gu)?.length).toBe(1);
    // Strip the final 8-bit output format and read raw float RGB from the
    // exact graph: any 8-bit intermediate would quantize red to 192/255.
    const rawGraph = filterComplex.replace('format=yuv420p[out]', 'format=gbrpf32le[out]');
    const rawPath = join(tempDirectory, 'fractional.raw');
    const made = spawnSync(
      'ffmpeg',
      [
        ...builderArgs.slice(0, filterComplexIndex),
        '-filter_complex',
        rawGraph,
        '-map',
        '[out]',
        '-frames:v',
        '1',
        '-f',
        'rawvideo',
        '-pix_fmt',
        'gbrpf32le',
        rawPath,
      ],
      { encoding: 'utf8', timeout: 120_000 },
    );
    expect(made.status, made.stderr.slice(-1000)).toBe(0);
    const raw = readFileSync(rawPath);
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const floatAt = (index: number): number => view.getFloat32(index * 4, true);
    const pixelIndex = 32 * 64 + 32;
    const planeLength = 64 * 64;
    // gbrpf32le is planar G, B, R.
    const green = floatAt(pixelIndex);
    const blue = floatAt(planeLength + pixelIndex);
    const red = floatAt(2 * planeLength + pixelIndex);
    // Red over black with alpha 1/255 then 64/255 lands at ~64.5/255:
    // mid-way between two 8-bit levels. Any 8-bit intermediate snaps the
    // output onto an integer k/255, so its fractional part collapses to 0.
    const scaledRed = red * 255;
    const fractional = Math.abs(scaledRed - Math.round(scaledRed));
    expect(fractional).toBeGreaterThan(0.4);
    expect(fractional).toBeLessThan(0.6);
    expect(green).toBeCloseTo(0, 2);
    expect(blue).toBeCloseTo(0, 2);
  }, 120_000);

  it('treats a 3-channel PNG layer as opaque', async () => {
    const basePath = syntheticClip('base.mp4', 'blue', 10, 4);
    const pngPath = join(tempDirectory, 'front.png');
    ffmpegOrFail([
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=red:s=64x64',
      '-frames:v',
      '1',
      pngPath,
    ]);
    mkdirSync(join(tempDirectory, 'tmp'), { recursive: true });
    const params = CompositeParamsSchema.parse({ rate: { num: 10, den: 1 } });
    const result = await compositeNode.execute(
      fakeContext(params, {
        video: assetForPath(basePath, 'video'),
        front: assetForPath(pngPath, 'video'),
      }),
    );
    expect(pixelAt(result.video.path, 0, 32, 32)[0]).toBeGreaterThan(200);
    expect(pixelAt(result.video.path, 0, 32, 32)[2]).toBeLessThan(50);
  }, 120_000);
});
