import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { CutwrightError, FileLocks } from '@cutwright/core';
import { compareImages } from '@cutwright/qa';
import { describe, expect, it } from 'vitest';

import { CoverParamsSchema, createCoverNode } from '../src/cover.js';

/**
 * Real-world cover rebuild (task P6.07 done-when, `@real`): rebuilds
 * reel 15's cover from frame 60 of the variant A final with the
 * `covers/title` block and the reel's title text, then compares the
 * rebuilt 1080x1920 PNG with the stored `renders/cover.png` at a measured
 * PSNR floor and asserts the title text and accent bounding boxes match
 * the stored cover, so default title vars or a shifted title band fail.
 */

const fixturesRoot = process.env.CUTWRIGHT_FIXTURES ?? '/home/sina/projects/studio';
const reel15Dir = join(fixturesRoot, 'creators/sina/reels/15-twenty-times-faster');
const reel15Final = join(reel15Dir, 'renders/reel-15-twenty-times-faster-A.mp4');
const storedCover = join(reel15Dir, 'renders/cover.png');
const outputDir = join(homedir(), '.cache/cutwright/real/cover');

/** Cover width in pixels, matching the cover block canvas. */
const COVER_WIDTH = 1080;
/** Cover height in pixels, matching the cover block canvas. */
const COVER_HEIGHT = 1920;
/** Top row of the cover block's dark title band, matching `.shade`. */
const TITLE_BAND_TOP = 1180;

/**
 * Full-frame PSNR floor for the rebuilt cover against the stored Studio
 * cover. Measured 30.46 dB on the correct rebuild: the stored cover uses
 * a different background frame (`renders/cover-bg.png`) and the Studio
 * HTML rather than the block, so the 45 dB golden floor cannot apply.
 * A default-title rebuild measures 17.91 dB, a 50 px title-band shift
 * 16.87 dB, and a wrong accent colour 24.68 dB, so 28 dB leaves a 2.5 dB
 * margin while rejecting each regression; title pixels are also bounded
 * directly below.
 */
const MIN_COVER_PSNR_DB = 28;

/** Pixel count and bounding box of one colour class in the title band. */
interface ColourPixelBounds {
  count: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

/** White text and accent colour bounds inside the title band. */
interface TitlePixelBounds {
  white: ColourPixelBounds;
  accent: ColourPixelBounds;
}

/**
 * Decodes one PNG to raw RGB24 bytes with FFmpeg for pixel assertions.
 *
 * @param pngPath - PNG file to decode.
 * @returns Raw RGB24 pixel bytes.
 */
function decodeRgbPng(pngPath: string): Buffer {
  const result = spawnSync(
    'ffmpeg',
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      pngPath,
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgb24',
      '-',
    ],
    { maxBuffer: 64 * 1024 * 1024, timeout: 120_000 },
  );
  if (result.status !== 0) {
    throw new Error(`Could not decode cover PNG ${pngPath}: ${result.stderr.toString()}`);
  }
  return result.stdout;
}

/**
 * Measures white title-text pixels and green accent pixels below the
 * title-band top row.
 *
 * @param pixels - Raw RGB24 pixels for one cover.
 * @param width - Image width in pixels.
 * @param height - Image height in pixels.
 * @returns Pixel counts and bounding boxes for white and accent pixels.
 */
function measureTitlePixels(pixels: Buffer, width: number, height: number): TitlePixelBounds {
  const emptyBounds = (): ColourPixelBounds => ({
    count: 0,
    minX: width,
    maxX: -1,
    minY: height,
    maxY: -1,
  });
  const white = emptyBounds();
  const accent = emptyBounds();
  /**
   * Adds one pixel position to one colour-class bounds.
   *
   * @param bounds - Bounds to update.
   * @param x - Pixel column.
   * @param y - Pixel row.
   */
  const record = (bounds: ColourPixelBounds, x: number, y: number): void => {
    bounds.count += 1;
    bounds.minX = Math.min(bounds.minX, x);
    bounds.maxX = Math.max(bounds.maxX, x);
    bounds.minY = Math.min(bounds.minY, y);
    bounds.maxY = Math.max(bounds.maxY, y);
  };
  for (let y = TITLE_BAND_TOP; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = (y * width + x) * 3;
      const red = pixels[offset] ?? 0;
      const green = pixels[offset + 1] ?? 0;
      const blue = pixels[offset + 2] ?? 0;
      if (red > 235 && green > 235 && blue > 235) {
        record(white, x, y);
      }
      if (green > 160 && red < 110 && blue > 90 && blue < 210 && green - red > 90) {
        record(accent, x, y);
      }
    }
  }
  return { white, accent };
}

/**
 * Asserts one colour class keeps the stored cover's pixel count and
 * bounding box within small rendering tolerance.
 *
 * @param label - Colour class name for failure messages.
 * @param actual - Rebuilt cover bounds.
 * @param expected - Stored cover bounds.
 */
function expectBoundsClose(
  label: string,
  actual: ColourPixelBounds,
  expected: ColourPixelBounds,
): void {
  expect(actual.count, `${label} pixel count`).toBeGreaterThan(expected.count * 0.9);
  expect(actual.count, `${label} pixel count`).toBeLessThan(expected.count * 1.1);
  for (const key of ['minX', 'minY', 'maxX', 'maxY'] as const) {
    expect(Math.abs(actual[key] - expected[key]), `${label} ${key}`).toBeLessThanOrEqual(4);
  }
}

describe('reel 15 cover rebuild (@real)', () => {
  it.skipIf(!existsSync(reel15Final) || !existsSync(storedCover))(
    'rebuilds the cover from frame 60 with the cover block',
    async () => {
      mkdirSync(outputDir, { recursive: true });
      const scratch = mkdtempSync(join(outputDir, 'run-'));
      try {
        const tmpDir = join(scratch, 'tmp');
        const outDir = join(scratch, 'out');
        mkdirSync(tmpDir, { recursive: true });
        mkdirSync(outDir, { recursive: true });
        const silent = (): void => undefined;
        const lock = (): Promise<{ path: string; release: () => Promise<void> }> =>
          Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
        const locks = new FileLocks();
        const heavy = await locks.acquireHeavy(new AbortController().signal);
        try {
          const node = createCoverNode();
          const params = CoverParamsSchema.parse({
            frame: 60,
            vars: {
              title_line1: 'بیست برابر سریع‌تر،',
              title_line2: 'همون سرور',
              highlight: 'بیست برابر',
              accent: '#34D399',
            },
            rendersDir: outputDir,
            fileName: 'reel15-cover.png',
          });
          let coverPath = '';
          try {
            const result = await node.execute({
              params,
              inputs: {
                video: {
                  key: 'video-key',
                  type: 'video',
                  path: reel15Final,
                  sha256: 'a'.repeat(64),
                  bytes: 1,
                  producedBy: { node: 'encode', kind: 'encode', kindVersion: '1', inputs: [] },
                },
              },
              tmpDir,
              outDir,
              rate: { num: 30, den: 1 },
              log: { debug: silent, info: silent, warn: silent, error: silent },
              signal: new AbortController().signal,
              findings: { add: silent },
              locks: { acquireHeavy: lock, acquireGpu: lock, acquireRunLock: lock },
            });
            coverPath = result.cover.path;
          } catch (error) {
            if (error instanceof CutwrightError) {
              throw new Error(
                `cover rebuild failed: ${error.finding.code} ${error.finding.message}`,
              );
            }
            throw error;
          }
          const rebuiltPath = join(outputDir, 'reel15-cover.png');
          const header = readFileSync(coverPath);
          expect(header.readUInt32BE(16)).toBe(COVER_WIDTH);
          expect(header.readUInt32BE(20)).toBe(COVER_HEIGHT);
          const comparison = await compareImages({
            baselinePath: storedCover,
            candidatePath: rebuiltPath,
            minPsnrDb: MIN_COVER_PSNR_DB,
          });
          expect(
            comparison.ok,
            `rebuilt reel 15 cover PSNR ${String(comparison.psnrDb)} dB vs stored cover (floor ${String(MIN_COVER_PSNR_DB)} dB)`,
          ).toBe(true);
          const rebuiltBounds = measureTitlePixels(
            decodeRgbPng(rebuiltPath),
            COVER_WIDTH,
            COVER_HEIGHT,
          );
          const storedBounds = measureTitlePixels(
            decodeRgbPng(storedCover),
            COVER_WIDTH,
            COVER_HEIGHT,
          );
          expectBoundsClose('white title text', rebuiltBounds.white, storedBounds.white);
          expectBoundsClose('accent title text', rebuiltBounds.accent, storedBounds.accent);
        } finally {
          await heavy.release();
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
    600_000,
  );
});
