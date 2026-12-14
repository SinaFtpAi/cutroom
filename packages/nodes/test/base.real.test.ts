import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Locks, NodeContext } from '@cutroom/core';
import { probeMedia, run as runCappedMedia } from '@cutroom/media';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { BaseParamsSchema, createBaseNode } from '../src/base.js';

/**
 * Real-world base check (task P4.07, `@real`): reel 15's first
 * segment (L01B) rendered through the real base node from the
 * stored kit camera rows (`edit/camera.json`), the segment source
 * clip cut from `footage/R15.MOV`, and the takes alpha cut from
 * `tmp/matte/takes-alpha.mp4` at the take's frame offset, with
 * reel 15's cut.yaml split-grade values. The Done-when: output
 * frame count exact and PSNR at least 38 dB against the stored
 * `stage/assets/base.mp4` on 12 frames spread across the segment
 * (ruling R-17(b) moved the 38 dB acceptance here from P4.05,
 * where the kit warp did not exist yet).
 *
 * Prep re-encodes the segment once at CRF 10 (the node input is a
 * file); the stored base was encoded once from the raw decode, so
 * the check budgets that extra generation inside the 38 dB. The
 * alpha is taken at the kit half scale (1080x1920) exactly as the
 * node's contract declares. Outputs land under
 * `~/.cache/cutroom/real/base/` and are removed afterwards.
 */

/** Fixtures root: `$CUTROOM_FIXTURES`, defaulting to the studio checkout. */
const fixturesRoot = process.env.CUTROOM_FIXTURES ?? '/home/sina/projects/studio';
/** Reel 15 folder under the fixtures root. */
const reel15Dir = join(fixturesRoot, 'creators/sina/reels/15-twenty-times-faster');
/** Reel 15 joined source footage (landscape coded, rotated display). */
const reel15Source = join(reel15Dir, 'footage/R15.MOV');
/** Reel 15 stored base the render is compared against. */
const reel15Base = join(reel15Dir, 'stage/assets/base.mp4');
/** Reel 15 stored camera rows (kit window per reel frame). */
const reel15CameraPath = join(reel15Dir, 'edit/camera.json');
/** Reel 15 stored timeline (segment spans and source in-points). */
const reel15TimelinePath = join(reel15Dir, 'edit/timeline.json');
/** Reel 15 matte takes index (take frame offsets into the alpha). */
const reel15TakesPath = join(reel15Dir, 'tmp/matte/takes.json');
/** Reel 15 concatenated takes alpha at half scale. */
const reel15Alpha = join(reel15Dir, 'tmp/matte/takes-alpha.mp4');
/** Whether every reel 15 fixture is on this machine. */
const reel15Present =
  existsSync(reel15Source) &&
  existsSync(reel15Base) &&
  existsSync(reel15CameraPath) &&
  existsSync(reel15TimelinePath) &&
  existsSync(reel15TakesPath) &&
  existsSync(reel15Alpha);
/** Cache folder for real-test clips and outputs. */
const realCacheDir = join(homedir(), '.cache/cutroom/real/base');
/** Memory cap for real-footage media helpers (constitution C9). */
const REAL_MEDIA_MEMORY_MB = 4096;
/** Segment rendered by this check: reel 15's first. */
const SEGMENT_ID = 'L01B';
/** Reel 15 cut.yaml split-grade values (person contrast, background). */
const SPLIT_GRADE = {
  personContrast: 1.06,
  bgSaturation: 0.85,
  bgExposureStops: -0.2,
  bgFeatherPx: 12,
} as const;
/** Reel 15 cut.yaml camera work share (zoom 1.30 stays a downscale). */
const WORK_SHARE = 0.75;

/** Fake locks that never block (direct execute, like the unit suite). */
const fakeLocks: Locks = {
  acquireHeavy: () => Promise.resolve({ path: 'heavy.lock', release: () => Promise.resolve() }),
  acquireGpu: () => Promise.resolve({ path: 'gpu.lock', release: () => Promise.resolve() }),
  acquireRunLock: () => Promise.resolve({ path: 'run.lock', release: () => Promise.resolve() }),
};

/** Stored timeline segment shape read from reel 15 `edit/timeline.json`. */
const TimelineSchema = z.looseObject({
  segments: z.array(
    z.looseObject({
      id: z.string(),
      f0: z.number(),
      f1: z.number(),
      src_in: z.number(),
    }),
  ),
});

/** Stored camera document shape read from reel 15 `edit/camera.json`. */
const CameraFileSchema = z.looseObject({
  fps: z.number(),
  frames: z.number(),
  rows: z.array(z.looseObject({ f: z.number() })),
});

/** Stored takes index shape read from reel 15 `tmp/matte/takes.json`. */
const TakesSchema = z.looseObject({
  takes: z.array(
    z.looseObject({
      id: z.string(),
      src0: z.number(),
      frame0: z.number(),
      frames: z.number(),
    }),
  ),
});

/**
 * Runs one ffmpeg command through the capped media runner.
 *
 * @param args - ffmpeg arguments without the executable.
 * @returns The command stdout text.
 */
async function runMediaTool(args: readonly string[]): Promise<string> {
  const result = await runCappedMedia('ffmpeg', [...args], {
    memoryMb: REAL_MEDIA_MEMORY_MB,
  });
  return result.stdout;
}

/**
 * Computes PSNR (dB) between two same-size stills via ffmpeg `psnr`.
 *
 * @param firstPath - First still.
 * @param secondPath - Second still.
 * @returns The average PSNR in decibels.
 */
async function framePsnrDb(firstPath: string, secondPath: string): Promise<number> {
  const result = await runCappedMedia(
    'ffmpeg',
    ['-nostdin', '-i', firstPath, '-i', secondPath, '-filter_complex', 'psnr', '-f', 'null', '-'],
    { memoryMb: REAL_MEDIA_MEMORY_MB },
  );
  const match = /average:([0-9.]+)/.exec(result.stderrTail.join('\n'));
  expect(match, 'no PSNR in ffmpeg output').not.toBeNull();
  return Number(match?.[1] ?? '0');
}

/**
 * Extracts one frame from a clip as a PNG still.
 *
 * @param path - Source clip.
 * @param frame - Frame number at 30 fps.
 * @param outPath - Destination PNG path.
 */
async function extractFrame(path: string, frame: number, outPath: string): Promise<void> {
  await runMediaTool([
    '-nostdin',
    '-v',
    'error',
    '-ss',
    String(frame / 30),
    '-i',
    path,
    '-frames:v',
    '1',
    '-y',
    outPath,
  ]);
}

describe('base node on reel 15 (@real)', () => {
  it.skipIf(!reel15Present)(
    'renders segment L01B frame-exact at PSNR >= 38 dB vs the stored base (12 frames)',
    async () => {
      mkdirSync(realCacheDir, { recursive: true });
      const runDir = mkdtempSync(join(realCacheDir, 'run-'));
      try {
        const timeline = TimelineSchema.parse(
          JSON.parse(readFileSync(reel15TimelinePath, 'utf8')) as unknown,
        );
        const segment = timeline.segments.find((item) => item.id === SEGMENT_ID);
        expect(segment, `timeline segment ${SEGMENT_ID}`).toBeDefined();
        if (segment === undefined) {
          throw new Error(`reel 15 timeline has no ${SEGMENT_ID} segment`);
        }
        const frameCount = segment.f1 - segment.f0;
        const cameraDoc = CameraFileSchema.parse(
          JSON.parse(readFileSync(reel15CameraPath, 'utf8')) as unknown,
        );
        const rows = cameraDoc.rows.slice(segment.f0, segment.f1);
        expect(rows).toHaveLength(frameCount);
        const cameraPath = join(runDir, 'camera.json');
        writeFileSync(
          cameraPath,
          JSON.stringify({ fps: cameraDoc.fps, frames: frameCount, rows }),
          'utf8',
        );

        // Take id by the kit rule: strip lowercase suffix letters.
        const takeId = SEGMENT_ID.replace(/[a-h]+$/, '');
        const takes = TakesSchema.parse(
          JSON.parse(readFileSync(reel15TakesPath, 'utf8')) as unknown,
        );
        const take = takes.takes.find((item) => item.id === takeId);
        expect(take, `takes index entry ${takeId}`).toBeDefined();
        if (take === undefined) {
          throw new Error(`takes index has no take ${takeId}`);
        }

        // Prep the segment picture: accurate seek to the source
        // in-point, autorotated to display size, one generation.
        const clipPath = join(runDir, 'segment.mp4');
        await runMediaTool([
          '-nostdin',
          '-v',
          'error',
          '-ss',
          String(segment.src_in),
          '-i',
          reel15Source,
          '-frames:v',
          String(frameCount),
          '-c:v',
          'libx264',
          '-preset',
          'medium',
          '-crf',
          '10',
          '-pix_fmt',
          'yuv420p',
          '-an',
          '-y',
          clipPath,
        ]);
        // Prep the segment alpha from the takes alpha at the take
        // offset: exactly the segment's frames, at half scale.
        const alphaPath = join(runDir, 'segment-alpha.mp4');
        await runMediaTool([
          '-nostdin',
          '-v',
          'error',
          '-i',
          reel15Alpha,
          '-vf',
          `trim=start_frame=${String(take.frame0)}:end_frame=${String(take.frame0 + frameCount)},setpts=PTS-STARTPTS,format=gray`,
          '-frames:v',
          String(frameCount),
          '-c:v',
          'libx264',
          '-preset',
          'medium',
          '-crf',
          '6',
          '-pix_fmt',
          'gray',
          '-an',
          '-y',
          alphaPath,
        ]);

        const asset = (key: string, type: Asset['type'], path: string): Asset => ({
          key,
          type,
          path,
          sha256: 'd'.repeat(64),
          bytes: 1,
          producedBy: { node: 'external', kind: 'ingest', kindVersion: '0', inputs: [] },
        });
        const context: NodeContext<ReturnType<typeof BaseParamsSchema.parse>> = {
          params: BaseParamsSchema.parse({
            format: { width: 1080, height: 1920, fps: 30 },
            work: WORK_SHARE,
            alphaScale: 0.5,
            cameraOutputWidth: 1080,
            ...SPLIT_GRADE,
          }),
          inputs: {
            video: asset('real-video', 'video', clipPath),
            camera: asset('real-camera', 'json', cameraPath),
            alpha: asset('real-alpha', 'matte', alphaPath),
          },
          tmpDir: join(runDir, 'work'),
          outDir: join(runDir, 'out'),
          rate: { num: 30, den: 1 },
          log: {
            debug: () => undefined,
            info: () => undefined,
            warn: () => undefined,
            error: () => undefined,
          },
          signal: new AbortController().signal,
          findings: { add: () => undefined },
          locks: fakeLocks,
        };
        mkdirSync(context.tmpDir, { recursive: true });
        const { base } = await createBaseNode().execute(context);

        const probe = await probeMedia(base.path);
        expect(probe.width).toBe(1080);
        expect(probe.height).toBe(1920);
        expect(probe.durationFrames).toBe(frameCount);

        // Twelve frames spread across the segment, reel numbering.
        const measured: string[] = [];
        for (let index = 0; index < 12; index += 1) {
          const localFrame = Math.round((index * (frameCount - 1)) / 11);
          const reelFrame = segment.f0 + localFrame;
          const minePath = join(runDir, `mine-${String(localFrame)}.png`);
          const storedPath = join(runDir, `stored-${String(localFrame)}.png`);
          await extractFrame(base.path, localFrame, minePath);
          await extractFrame(reel15Base, reelFrame, storedPath);
          const psnr = await framePsnrDb(minePath, storedPath);
          measured.push(`${String(reelFrame)}:${psnr.toFixed(1)}`);
          expect(psnr, `reel 15 frame ${String(reelFrame)} PSNR dB: ${measured.join(', ')}`).toBeGreaterThanOrEqual(38);
          rmSync(minePath, { force: true });
          rmSync(storedPath, { force: true });
        }
      } finally {
        rmSync(runDir, { recursive: true, force: true });
      }
    },
    900_000,
  );

  it('finds the RW-1 reel 15 footage the manifest promises, when present', () => {
    if (!existsSync(fixturesRoot)) {
      return;
    }
    expect(reel15Present, 'RW-1 reel 15 sources, base, camera, timeline, takes and alpha present').toBe(true);
  });
});
