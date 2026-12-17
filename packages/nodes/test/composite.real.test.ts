import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Asset, NodeContext } from '@cutwright/core';
import { FileLocks } from '@cutwright/core';
import { probeMedia } from '@cutwright/media';
import { describe, expect, it } from 'vitest';

import { CompositeParamsSchema, compositeNode } from '../src/composite.js';
import type { CompositeParams } from '../src/composite.js';

/**
 * Real-world compositor check on reel 15 (`@real`, P6.01 Done-when):
 * the first 10 frames of the reel's stored base and alpha are composited
 * with wall/occluder, back, full and front layers. Wall and back graphics
 * must show behind the person where the alpha is empty, the occluder
 * must hide the wall, fullRanges must drop the person so the back shows
 * through, and front/full layers must cover their strips on every frame.
 * Stills for the root's review land under
 * `~/.cache/cutwright/real/p6-01-composite/`.
 */

const fixturesRoot = process.env.CUTWRIGHT_FIXTURES ?? '/home/sina/projects/studio';
const reel15 = join(fixturesRoot, 'creators/sina/reels/15-twenty-times-faster');
const basePath = join(reel15, 'stage/assets/base.mp4');
const alphaPath = join(reel15, 'stage/assets/alpha.mp4');
const outputRoot = join(homedir(), '.cache/cutwright/real/p6-01-composite');
const locks = new FileLocks();

/** Runs ffmpeg and fails with its stderr when it fails. */
function ffmpeg(args: readonly string[]): Buffer {
  const made = spawnSync('ffmpeg', [...args], {
    timeout: 300_000,
    maxBuffer: 256 * 1024 * 1024,
  });
  expect(made.status, String(made.stderr).slice(-1000)).toBe(0);
  return made.stdout;
}

/** One asset for a real file. */
function asset(path: string, type: Asset['type']): Asset {
  return {
    key: `key-${path}`,
    type,
    path,
    sha256: 'b'.repeat(64),
    bytes: 1,
    producedBy: { node: 'test', kind: 'test', kindVersion: '1', inputs: [] },
  };
}

/**
 * Escapes the commas of one ffmpeg `between()` term for use inside a
 * quoted `geq` expression argument.
 *
 * @returns The escaped between expression text.
 */
function betweenTerm(axis: 'X' | 'Y', low: number, high: number): string {
  return `between(${axis}\\,${String(low)}\\,${String(high)})`;
}

/**
 * Reads one RGB pixel from a raw rgb24 frame sequence.
 *
 * @param rgb - Raw concatenated rgb24 frames.
 * @param frameSize - Bytes in one frame (width * height * 3).
 * @param frame - Zero-based frame index.
 * @param pixelIndex - Row-major pixel index inside the frame.
 * @returns The [red, green, blue] bytes.
 */
function rgbPixel(
  rgb: Buffer,
  frameSize: number,
  frame: number,
  pixelIndex: number,
): [number, number, number] {
  const offset = frame * frameSize + pixelIndex * 3;
  return [rgb[offset] ?? -1, rgb[offset + 1] ?? -1, rgb[offset + 2] ?? -1];
}

describe('composite on reel 15 (@real)', () => {
  it.skipIf(!existsSync(basePath) || !existsSync(alphaPath))(
    'shows wall, occluder, back, full and front layers across 10 frames of reel 15',
    async () => {
      mkdirSync(outputRoot, { recursive: true });
      const directory = mkdtempSync(join(tmpdir(), 'cutwright-composite-real-'));
      const signal = AbortSignal.timeout(5 * 60_000);
      const heavyLock = await locks.acquireHeavy(signal);
      try {
        const base10 = join(directory, 'base10.mp4');
        const alpha10 = join(directory, 'alpha10.mp4');
        ffmpeg([
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-i',
          basePath,
          '-frames:v',
          '10',
          '-an',
          '-c:v',
          'libx264',
          '-crf',
          '12',
          '-pix_fmt',
          'yuv420p',
          base10,
        ]);
        ffmpeg([
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-i',
          alphaPath,
          '-frames:v',
          '10',
          '-vf',
          'format=gray',
          '-c:v',
          'libx264',
          '-crf',
          '12',
          '-pix_fmt',
          'yuv420p',
          alpha10,
        ]);
        const probe = await probeMedia(base10, { signal });
        const width = probe.width ?? 1080;
        const height = probe.height ?? 1920;
        const frameSize = width * height;
        const alphaFrames = ffmpeg([
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          alpha10,
          '-f',
          'rawvideo',
          '-pix_fmt',
          'gray',
          '-',
        ]);
        const baseFrames = ffmpeg([
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          base10,
          '-f',
          'rawvideo',
          '-pix_fmt',
          'rgb24',
          '-',
        ]);
        expect(alphaFrames.length).toBe(10 * frameSize);
        expect(baseFrames.length).toBe(10 * frameSize * 3);

        /** True when the alpha stays empty on every one of the 10 frames. */
        const stableBackground = (index: number): boolean => {
          for (let frame = 0; frame < 10; frame += 1) {
            if ((alphaFrames[frame * frameSize + index] ?? 255) >= 20) {
              return false;
            }
          }
          return true;
        };
        /** True when the alpha stays opaque on every one of the 10 frames. */
        const stablePerson = (index: number): boolean => {
          for (let frame = 0; frame < 10; frame += 1) {
            if ((alphaFrames[frame * frameSize + index] ?? 0) <= 200) {
              return false;
            }
          }
          return true;
        };
        const colorDistance = (
          first: readonly [number, number, number],
          second: readonly [number, number, number],
        ): number =>
          Math.max(
            Math.abs(first[0] - second[0]),
            Math.abs(first[1] - second[1]),
            Math.abs(first[2] - second[2]),
          );
        const wallColor = [0, 128, 0] as const;
        const backColor = [255, 0, 255] as const;
        interface Point {
          x: number;
          y: number;
          index: number;
        }
        const scanPoint = (
          accept: (point: Point, basePixel: readonly [number, number, number]) => boolean,
        ): Point | null => {
          for (let y = 200; y < height - 200; y += 1) {
            for (let x = 32; x < width - 32; x += 1) {
              const index = y * width + x;
              const point = { x, y, index };
              const basePixel = rgbPixel(baseFrames, frameSize * 3, 0, index);
              if (accept(point, basePixel)) {
                return point;
              }
            }
          }
          return null;
        };
        const farFrom = (first: Point, second: Point, distance: number): boolean =>
          Math.abs(first.x - second.x) > distance || Math.abs(first.y - second.y) > distance;
        const wallPoint = scanPoint((point) => stableBackground(point.index));
        if (wallPoint === null) {
          throw new Error('Reel 15 alpha has no stable background pixel for the wall layer.');
        }
        const occludedPoint = scanPoint(
          (point, basePixel) =>
            stableBackground(point.index) &&
            farFrom(point, wallPoint, 200) &&
            colorDistance(basePixel, wallColor) > 80,
        );
        if (occludedPoint === null) {
          throw new Error('Reel 15 alpha has no stable background pixel for the occluder mask.');
        }
        const personPoint = scanPoint(
          (point, basePixel) =>
            stablePerson(point.index) &&
            farFrom(point, wallPoint, 200) &&
            farFrom(point, occludedPoint, 200) &&
            colorDistance(basePixel, backColor) > 80,
        );
        if (personPoint === null) {
          throw new Error('Reel 15 alpha has no stable person pixel for the back layer.');
        }

        // Flat synthetic stills keep every assertion independent of the
        // real footage's colours: wall is full-frame green, the occluder
        // masks a box at a background pixel, back is a magenta box over a
        // person pixel, and front/full are opaque top/bottom strips.
        const boxFor = (point: Point, half: number): string => {
          const x0 = Math.max(0, point.x - half);
          const x1 = Math.min(width - 1, point.x + half);
          const y0 = Math.max(0, point.y - half);
          const y1 = Math.min(height - 1, point.y + half);
          return `${betweenTerm('X', x0, x1)}*${betweenTerm('Y', y0, y1)}`;
        };
        const wallPath = join(directory, 'wall.png');
        ffmpeg([
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-f',
          'lavfi',
          '-i',
          `color=c=green:s=${String(width)}x${String(height)}`,
          '-frames:v',
          '1',
          '-pix_fmt',
          'rgb24',
          wallPath,
        ]);
        const occluderPath = join(directory, 'occluder.png');
        ffmpeg([
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-f',
          'lavfi',
          '-i',
          `color=c=black:s=${String(width)}x${String(height)}`,
          '-vf',
          `format=gray,geq=lum='if(${boxFor(occludedPoint, 16)}\\,255\\,0)'`,
          '-frames:v',
          '1',
          '-pix_fmt',
          'gray',
          occluderPath,
        ]);
        const backPath = join(directory, 'back.png');
        ffmpeg([
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-f',
          'lavfi',
          '-i',
          `color=c=black:s=${String(width)}x${String(height)}`,
          '-vf',
          `format=rgba,geq=r='255':g='0':b='255':a='if(${boxFor(personPoint, 24)}\\,255\\,0)'`,
          '-frames:v',
          '1',
          '-pix_fmt',
          'rgba',
          backPath,
        ]);
        const fullPath = join(directory, 'full.png');
        ffmpeg([
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-f',
          'lavfi',
          '-i',
          `color=c=black:s=${String(width)}x${String(height)}`,
          '-vf',
          `format=rgba,geq=r='0':g='255':b='255':a='if(gte(Y\\,${String(height - 96)})\\,255\\,0)'`,
          '-frames:v',
          '1',
          '-pix_fmt',
          'rgba',
          fullPath,
        ]);
        const frontPath = join(directory, 'front.png');
        ffmpeg([
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-f',
          'lavfi',
          '-i',
          `color=c=black:s=${String(width)}x${String(height)}`,
          '-vf',
          "format=rgba,geq=r='255':g='0':b='0':a='if(lt(Y\\,96)\\,255\\,0)'",
          '-frames:v',
          '1',
          '-pix_fmt',
          'rgba',
          frontPath,
        ]);
        const rate = probe.frameRate ?? { num: 30, den: 1 };
        const silent = (): void => undefined;
        const executePass = async (
          name: string,
          params: CompositeParams,
          inputs: Record<string, Asset>,
        ): Promise<string> => {
          const ctx: NodeContext<CompositeParams> = {
            params,
            inputs,
            tmpDir: join(directory, `tmp-${name}`),
            outDir: join(directory, 'out'),
            rate: { num: 30, den: 1 },
            log: { debug: silent, info: silent, warn: silent, error: silent },
            signal,
            findings: { add: () => undefined },
            locks,
          };
          const result = await compositeNode.execute(ctx);
          const outProbe = await probeMedia(result.video.path, { signal });
          expect(Number(outProbe.durationFrames)).toBe(10);
          return result.video.path;
        };
        const decodeRgb = (path: string): Buffer =>
          ffmpeg([
            '-hide_banner',
            '-loglevel',
            'error',
            '-i',
            path,
            '-f',
            'rawvideo',
            '-pix_fmt',
            'rgb24',
            '-',
          ]);
        // Two passes keep each ffmpeg graph under the composite node's
        // 2048 MB memory cap while still exercising the full layer stack on
        // the 10-frame reel slice.
        const behindOutput = await executePass(
          'behind-layers',
          CompositeParamsSchema.parse({
            rate,
            matteRanges: [{ startFrame: 0, endFrame: 10 }],
            fullRanges: [{ startFrame: 0, endFrame: 5 }],
          }),
          {
            video: asset(base10, 'video'),
            matte: asset(alpha10, 'matte'),
            wall: asset(wallPath, 'video'),
            occluder: asset(occluderPath, 'matte'),
            back: asset(backPath, 'video'),
          },
        );
        const overlayOutput = await executePass(
          'overlay-layers',
          CompositeParamsSchema.parse({ rate, matteRanges: [] }),
          {
            video: asset(base10, 'video'),
            full: asset(fullPath, 'video'),
            front: asset(frontPath, 'video'),
          },
        );
        const behindFrames = decodeRgb(behindOutput);
        const overlayFrames = decodeRgb(overlayOutput);
        expect(behindFrames.length).toBe(10 * frameSize * 3);
        expect(overlayFrames.length).toBe(10 * frameSize * 3);

        const frontIndex = 40 * width + Math.floor(width / 2);
        const fullIndex = (height - 40) * width + Math.floor(width / 2);
        const frameSizeBytes = frameSize * 3;
        for (let frame = 0; frame < 10; frame += 1) {
          const front = rgbPixel(overlayFrames, frameSizeBytes, frame, frontIndex);
          expect(front[0], `front red at frame ${String(frame)}`).toBeGreaterThan(180);
          expect(front[1]).toBeLessThan(60);
          expect(front[2]).toBeLessThan(60);
          const full = rgbPixel(overlayFrames, frameSizeBytes, frame, fullIndex);
          expect(full[0], `full cyan red at frame ${String(frame)}`).toBeLessThan(60);
          expect(full[1]).toBeGreaterThan(180);
          expect(full[2]).toBeGreaterThan(180);
          const wall = rgbPixel(behindFrames, frameSizeBytes, frame, wallPoint.index);
          expect(wall[1], `wall green at frame ${String(frame)}`).toBeGreaterThan(80);
          expect(wall[0]).toBeLessThan(60);
          expect(wall[2]).toBeLessThan(60);
          const occluded = rgbPixel(behindFrames, frameSizeBytes, frame, occludedPoint.index);
          const occludedBase = rgbPixel(baseFrames, frameSizeBytes, frame, occludedPoint.index);
          expect(
            colorDistance(occluded, occludedBase),
            `occluder hides wall at frame ${String(frame)}`,
          ).toBeLessThanOrEqual(30);
          const person = rgbPixel(behindFrames, frameSizeBytes, frame, personPoint.index);
          const personBase = rgbPixel(baseFrames, frameSizeBytes, frame, personPoint.index);
          if (frame < 5) {
            // fullRanges drops the person, so the back box shows over wall.
            expect(person[0], `back over dropped person at frame ${String(frame)}`).toBeGreaterThan(
              180,
            );
            expect(person[2]).toBeGreaterThan(180);
            expect(person[1]).toBeLessThan(80);
          } else {
            // Outside fullRanges the opaque person hides the back layer.
            expect(
              colorDistance(person, personBase),
              `person hides back at frame ${String(frame)}`,
            ).toBeLessThanOrEqual(30);
          }
          const still = join(outputRoot, `c${String(frame).padStart(4, '0')}.png`);
          ffmpeg([
            '-hide_banner',
            '-loglevel',
            'error',
            '-y',
            '-i',
            behindOutput,
            '-vf',
            `select=eq(n\\,${String(frame)})`,
            '-frames:v',
            '1',
            still,
          ]);
          expect(existsSync(still)).toBe(true);
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
        await heavyLock.release();
      }
    },
    360_000,
  );
});
