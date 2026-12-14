import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Asset, NodeContext } from '@cutroom/core';
import { FileLocks } from '@cutroom/core';
import { probeMedia } from '@cutroom/media';
import { describe, expect, it } from 'vitest';

import { CompositeParamsSchema, compositeNode } from '../src/composite.js';

/**
 * Real-world compositor check on reel 15 (`@real`, P6.01 Done-when):
 * the first 10 frames of the reel's stored base and alpha are composited
 * with an opaque back layer; the back layer must show around the head
 * and hands (where the alpha says background) and never through the
 * person. Stills for the root's review land under
 * `~/.cache/cutroom/real/p6-01-composite/`.
 */

const fixturesRoot = process.env.CUTROOM_FIXTURES ?? '/home/sina/projects/studio';
const reel15 = join(fixturesRoot, 'creators/sina/reels/15-twenty-times-faster');
const basePath = join(reel15, 'stage/assets/base.mp4');
const alphaPath = join(reel15, 'stage/assets/alpha.mp4');
const outputRoot = join(homedir(), '.cache/cutroom/real/p6-01-composite');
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

describe('composite on reel 15 (@real)', () => {
  it.skipIf(!existsSync(basePath) || !existsSync(alphaPath))(
    'shows a back layer behind the person on 10 frames of reel 15',
    async () => {
      mkdirSync(outputRoot, { recursive: true });
      const directory = mkdtempSync(join(tmpdir(), 'cutroom-composite-real-'));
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
        const back10 = join(directory, 'back10.mp4');
        ffmpeg([
          '-hide_banner',
          '-loglevel',
          'error',
          '-y',
          '-f',
          'lavfi',
          '-i',
          `color=c=magenta:s=${String(width)}x${String(height)}:r=30:d=0.4`,
          '-frames:v',
          '10',
          '-c:v',
          'libx264',
          '-crf',
          '12',
          '-pix_fmt',
          'yuv420p',
          back10,
        ]);
        const params = CompositeParamsSchema.parse({
          rate: probe.frameRate ?? { num: 30, den: 1 },
          matteRanges: [{ startFrame: 0, endFrame: 10 }],
        });
        const silent = (): void => undefined;
        const ctx: NodeContext<typeof params> = {
          params,
          inputs: {
            video: asset(base10, 'video'),
            matte: asset(alpha10, 'matte'),
            back: asset(back10, 'video'),
          },
          tmpDir: join(directory, 'tmp'),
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
        const alpha = ffmpeg([
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          alpha10,
          '-frames:v',
          '1',
          '-f',
          'rawvideo',
          '-pix_fmt',
          'gray',
          '-',
        ]);
        const rgb = ffmpeg([
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          result.video.path,
          '-frames:v',
          '1',
          '-f',
          'rawvideo',
          '-pix_fmt',
          'rgb24',
          '-',
        ]);
        let personIndex = -1;
        let backgroundIndex = -1;
        for (let index = 0; index < alpha.length; index += 1) {
          const value = alpha[index] ?? 0;
          if (personIndex === -1 && value > 200) {
            personIndex = index;
          }
          if (backgroundIndex === -1 && value < 20) {
            backgroundIndex = index;
          }
        }
        expect(personIndex).toBeGreaterThanOrEqual(0);
        expect(backgroundIndex).toBeGreaterThanOrEqual(0);
        const pixel = (index: number): [number, number, number] => [
          rgb[index * 3] ?? 0,
          rgb[index * 3 + 1] ?? 0,
          rgb[index * 3 + 2] ?? 0,
        ];
        const backgroundPixel = pixel(backgroundIndex);
        expect(backgroundPixel[0]).toBeGreaterThan(180);
        expect(backgroundPixel[2]).toBeGreaterThan(180);
        expect(backgroundPixel[1]).toBeLessThan(80);
        const personPixel = pixel(personIndex);
        expect(personPixel[0] < 180 || personPixel[2] < 180).toBe(true);
        for (let frame = 0; frame < 10; frame += 1) {
          const still = join(outputRoot, `c${String(frame).padStart(4, '0')}.png`);
          ffmpeg([
            '-hide_banner',
            '-loglevel',
            'error',
            '-y',
            '-i',
            result.video.path,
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
