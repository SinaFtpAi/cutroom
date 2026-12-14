import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Locks, NodeContext } from '@cutroom/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { BaseParamsSchema, createBaseNode } from '../src/base.js';

/**
 * Real-world base check (task P4.07, `@real`): reel 15's first
 * segment (L01B, 137 frames) rendered through the real base node
 * from the stored kit camera rows, with the kit grade split
 * (`person_contrast` 1.06, background saturation 0.85 and exposure
 * -0.20 stops over a 12 px feather, work share 0.75 from
 * `cut.yaml`). The node input contract is a reel-timeline clip, so
 * the source and alpha segments are trimmed with the kit decode
 * seeks (source at `src_in`, alpha at its takes-index frame) and
 * re-encoded near-losslessly; the rendered frames must then match
 * the stored kit `stage/assets/base.mp4` at PSNR >= 38 dB on the
 * sampled frames, which is this task's Done-when (deferred here
 * from P4.05 by ruling R-17(b)). Outputs land under
 * `~/.cache/cutroom/real/base/` and are removed after the check;
 * fixtures are never copied into the repo.
 */

/** Fixtures root: `$CUTROOM_FIXTURES`, defaulting to the studio checkout. */
const fixturesRoot = process.env.CUTROOM_FIXTURES ?? '/home/sina/projects/studio';
/** Reel 15 folder under the fixtures root. */
const reel15Dir = join(fixturesRoot, 'creators/sina/reels/15-twenty-times-faster');
/** Reel 15 joined source footage. */
const reel15Source = join(reel15Dir, 'footage/R15.MOV');
/** Reel 15 stored base the render is compared against. */
const reel15Base = join(reel15Dir, 'stage/assets/base.mp4');
/** Reel 15 stored camera rows (kit window per reel frame). */
const reel15CameraPath = join(reel15Dir, 'edit/camera.json');
/** Reel 15 stored timeline (segment source in-points). */
const reel15TimelinePath = join(reel15Dir, 'edit/timeline.json');
/** Reel 15 matte takes index mapping source seconds to alpha frames. */
const reel15TakesPath = join(reel15Dir, 'tmp/matte/takes.json');
/** Reel 15 person alpha in half-scale pixels. */
const reel15AlphaPath = join(reel15Dir, 'tmp/matte/takes-alpha.mp4');
/** Whether every reel 15 fixture is on this machine. */
const fixturesPresent =
  existsSync(reel15Source) &&
  existsSync(reel15Base) &&
  existsSync(reel15CameraPath) &&
  existsSync(reel15TimelinePath) &&
  existsSync(reel15TakesPath) &&
  existsSync(reel15AlphaPath);
/** Cache folder for real-test outputs. */
const realCacheDir = join(homedir(), '.cache/cutroom/real/base');
/** Frames compared against the stored base (spans both L01B shots). */
const COMPARE_FRAMES = [0, 15, 30, 45, 60, 75, 88, 89, 90, 105, 120, 136];
/** Done-when PSNR floor per sampled frame (task R-17(b)). */
const MIN_PSNR_DB = 38;

/** Fake locks that never block the real render. */
const fakeLocks: Locks = {
  acquireHeavy: () => Promise.resolve({ path: 'heavy.lock', release: () => Promise.resolve() }),
  acquireGpu: () => Promise.resolve({ path: 'gpu.lock', release: () => Promise.resolve() }),
  acquireRunLock: () => Promise.resolve({ path: 'run.lock', release: () => Promise.resolve() }),
};

/** Stored kit timeline shape read from reel 15 `edit/timeline.json`. */
const StoredTimelineSchema = z.looseObject({
  segments: z.array(
    z.looseObject({
      id: z.string().min(1),
      f0: z.number().int().nonnegative(),
      f1: z.number().int().positive(),
      src_in: z.number().nonnegative(),
    }),
  ),
});

/** Stored kit camera document shape read from reel 15 `edit/camera.json`. */
const StoredCameraSchema = z.looseObject({
  fps: z.number().positive(),
  frames: z.number().int().positive(),
  rows: z.array(
    z.looseObject({
      f: z.number().int().nonnegative(),
      seg: z.string().min(1),
      line: z.string().min(1),
      layout: z.enum(['F', 'S', 'P']),
      shot: z.number().int().nonnegative(),
      shot_f0: z.number().int().nonnegative(),
      zoom: z.number(),
      x0: z.number(),
      y0: z.number(),
      scale: z.number(),
      eye: z.tuple([z.number(), z.number()]),
      head_top: z.number().nullable(),
      head_cx: z.number().nullable(),
      shoulder: z.number().nullable(),
    }),
  ),
});

/** Stored matte takes index shape read from reel 15 `tmp/matte/takes.json`. */
const StoredTakesSchema = z.looseObject({
  takes: z.array(
    z.looseObject({
      id: z.string().min(1),
      src0: z.number(),
      frame0: z.number().int().nonnegative(),
      frames: z.number().int().positive(),
    }),
  ),
});

/**
 * Runs one ffmpeg/ffprobe command, expecting success.
 *
 * @param program - Executable name, such as `ffmpeg`.
 * @param args - Argument list without the executable.
 * @param timeoutMs - Command timeout in milliseconds.
 */
function runTool(program: string, args: readonly string[], timeoutMs: number): string {
  const run = spawnSync(program, [...args], { encoding: 'utf8', timeout: timeoutMs });
  expect(run.status, `${program} failed: ${run.stderr.slice(-800)}`).toBe(0);
  return run.stdout;
}

/**
 * Extracts one frame by frame number (never by seek, whose landing
 * frame depends on the container timestamps).
 *
 * @param sourcePath - Media file to extract from.
 * @param frame - Frame number to extract.
 * @param outPath - Destination PNG path.
 */
function extractFrame(sourcePath: string, frame: number, outPath: string): void {
  runTool(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      sourcePath,
      '-vf',
      `select='eq(n,${String(frame)})'`,
      '-fps_mode',
      'vfr',
      '-frames:v',
      '1',
      outPath,
    ],
    300_000,
  );
}

/**
 * Computes PSNR (dB) between two same-size stills via ffmpeg `psnr`.
 *
 * @param firstPath - First still.
 * @param secondPath - Second still.
 * @returns The average PSNR in decibels.
 */
function framePsnrDb(firstPath: string, secondPath: string): number {
  // ffmpeg writes the psnr summary to stderr, not stdout, so this
  // capture reads both streams (the ass/story-captions harness pattern).
  const run = spawnSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-i',
      firstPath,
      '-i',
      secondPath,
      '-filter_complex',
      'psnr',
      '-f',
      'null',
      '-',
    ],
    { encoding: 'utf8', timeout: 120_000 },
  );
  const text = `${run.stdout}\n${run.stderr}`;
  expect(run.status, `ffmpeg psnr failed: ${run.stderr.slice(-800)}`).toBe(0);
  let average: string | undefined;
  for (const match of text.matchAll(/average:([0-9.]+|inf)/g)) {
    average = match[1];
  }
  expect(average, `no PSNR in ffmpeg output: ${text.slice(-500)}`).toBeDefined();
  return average === 'inf' ? 999 : Number(average ?? '0');
}

/**
 * Counts decoded frames with ffprobe's counted-frames entry.
 *
 * @param path - Media file to count.
 * @returns Number of video frames read.
 */
function countFrames(path: string): number {
  const out = runTool(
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
    300_000,
  );
  return Number.parseInt(out.trim(), 10);
}

describe('base node on reel 15 (@real)', () => {
  it.skipIf(!fixturesPresent)(
    'renders L01B at PSNR >= 38 dB against the stored base on 12 frames',
    async () => {
      mkdirSync(realCacheDir, { recursive: true });
      const runDir = mkdtempSync(join(realCacheDir, 'run-'));
      try {
        const timeline = StoredTimelineSchema.parse(
          JSON.parse(readFileSync(reel15TimelinePath, 'utf8')) as unknown,
        );
        const segment = timeline.segments.find((item) => item.id === 'L01B');
        expect(segment, 'timeline segment L01B').toBeDefined();
        if (segment === undefined) {
          throw new Error('reel 15 timeline has no L01B segment');
        }
        const frameCount = segment.f1 - segment.f0;
        const camera = StoredCameraSchema.parse(
          JSON.parse(readFileSync(reel15CameraPath, 'utf8')) as unknown,
        );
        // Map kit rows into the P4.06 camera shape the base node
        // parses strictly: kit rows carry no `personFree` (derived
        // here as P4.06 derives it: layout P or no measured head),
        // and the trimmed clip starts at frame 0, so rows are
        // reindexed to the clip instead of the reel.
        const rows = camera.rows.slice(segment.f0, segment.f1).map((row, index) => ({
          f: index,
          seg: row.seg,
          line: row.line,
          layout: row.layout,
          shot: row.shot,
          shot_f0: row.shot_f0,
          zoom: row.zoom,
          x0: row.x0,
          y0: row.y0,
          scale: row.scale,
          eye: row.eye,
          head_top: row.head_top,
          head_cx: row.head_cx,
          shoulder: row.shoulder,
          personFree: row.layout === 'P' || row.head_top === null || row.head_cx === null,
        }));
        expect(rows).toHaveLength(frameCount);
        const takes = StoredTakesSchema.parse(
          JSON.parse(readFileSync(reel15TakesPath, 'utf8')) as unknown,
        );
        const take = takes.takes.find((item) => item.id === 'L01B');
        expect(take, 'takes index take L01B').toBeDefined();
        if (take === undefined) {
          throw new Error('reel 15 takes index has no L01B take');
        }
        // Kit alpha_index for the segment start (clamped into the take).
        const alphaStartFrame =
          take.frame0 +
          Math.max(0, Math.min(take.frames - 1, Math.round((segment.src_in - take.src0) * 30)));

        // Trim the reel-timeline clips the node contract reads, with
        // the kit decode seeks, near-losslessly.
        const clipPath = join(runDir, 'l01b.mp4');
        runTool(
          'ffmpeg',
          [
            '-hide_banner',
            '-loglevel',
            'error',
            '-y',
            '-threads',
            '2',
            '-ss',
            segment.src_in.toFixed(4),
            '-i',
            reel15Source,
            '-frames:v',
            String(frameCount),
            '-c:v',
            'libx264',
            '-preset',
            'medium',
            '-crf',
            '12',
            '-pix_fmt',
            'yuv420p',
            '-an',
            clipPath,
          ],
          600_000,
        );
        const alphaClipPath = join(runDir, 'l01b-alpha.mp4');
        runTool(
          'ffmpeg',
          [
            '-hide_banner',
            '-loglevel',
            'error',
            '-y',
            '-ss',
            (alphaStartFrame / 30).toFixed(4),
            '-i',
            reel15AlphaPath,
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
            alphaClipPath,
          ],
          600_000,
        );
        expect(countFrames(clipPath)).toBe(frameCount);
        expect(countFrames(alphaClipPath)).toBe(frameCount);

        const cameraPath = join(runDir, 'camera.json');
        writeFileSync(cameraPath, JSON.stringify({ fps: 30, frames: frameCount, rows }), 'utf8');
        const asset = (key: string, type: Asset['type'], path: string): Asset => ({
          key,
          type,
          path,
          sha256: 'a'.repeat(64),
          bytes: 1,
          producedBy: { node: 'real', kind: 'real', kindVersion: '1', inputs: [] },
        });
        const context: NodeContext<ReturnType<typeof BaseParamsSchema.parse>> = {
          // Reel 15 kit values from cut.yaml at the stored base size.
          params: BaseParamsSchema.parse({
            format: { width: 1080, height: 1920, fps: 30 },
            work: 0.75,
            cameraOutputWidth: 1080,
            personContrast: 1.06,
            bgSaturation: 0.85,
            bgExposureStops: -0.2,
            bgFeatherPx: 12,
          }),
          inputs: {
            video: asset('v', 'video', clipPath),
            camera: asset('c', 'json', cameraPath),
            alpha: asset('a', 'matte', alphaClipPath),
          },
          tmpDir: join(runDir, 'tmp'),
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
        const { base } = await createBaseNode().execute(context);
        expect(countFrames(base.path)).toBe(frameCount);

        const measured: string[] = [];
        for (const frame of COMPARE_FRAMES) {
          const oursPath = join(runDir, `ours-${String(frame)}.png`);
          const storedPath = join(runDir, `stored-${String(frame)}.png`);
          extractFrame(base.path, frame, oursPath);
          extractFrame(reel15Base, frame, storedPath);
          const psnr = framePsnrDb(oursPath, storedPath);
          measured.push(`${String(frame)}:${psnr.toFixed(1)}`);
          expect(
            psnr,
            `reel 15 frame ${String(frame)} PSNR dB: ${measured.join(', ')}`,
          ).toBeGreaterThanOrEqual(MIN_PSNR_DB);
          rmSync(oursPath, { force: true });
          rmSync(storedPath, { force: true });
        }
      } finally {
        rmSync(runDir, { recursive: true, force: true });
      }
    },
    1_800_000,
  );

  it('finds the RW-1 footage the manifest promises, when present', () => {
    if (!existsSync(fixturesRoot)) {
      return;
    }
    expect(
      fixturesPresent,
      'reel 15 sources, camera, timeline, takes, alpha and stored base present',
    ).toBe(true);
  });
});
