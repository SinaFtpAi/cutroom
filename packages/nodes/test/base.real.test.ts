import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { Asset } from '@cutwright/core';
import { NodeKindRegistry, buildPlan, executePlan, outputAssetKey } from '@cutwright/core';
import { run as runCappedMedia } from '@cutwright/media';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { BASE_MEMORY_MB, BaseParamsSchema, createBaseNode } from '../src/base.js';
import type { BaseParams } from '../src/base.js';
import { hashFileSha256 } from '../src/internal/media-helpers.js';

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
 * from P4.05 by ruling R-17(b)). Fixture trims, extracts, PSNR
 * and frame counts run through the capped media runner, and the
 * render itself runs through `executePlan` with the executor's
 * real file locks (the grade real-check pattern), so the heavy
 * lock, memory admission and 4K decoder guard apply here exactly
 * as in production (constitution C9). Outputs land under
 * `~/.cache/cutwright/real/base/` and are removed after the check;
 * fixtures are never copied into the repo.
 */

/** Fixtures root: `$CUTWRIGHT_FIXTURES`, defaulting to the studio checkout. */
const fixturesRoot = process.env.CUTWRIGHT_FIXTURES ?? '/home/sina/projects/studio';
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
const realCacheDir = join(homedir(), '.cache/cutwright/real/base');
/** Frames compared against the stored base (spans both L01B shots). */
const COMPARE_FRAMES = [0, 15, 30, 45, 60, 75, 88, 89, 90, 105, 120, 136];
/** Done-when PSNR floor per sampled frame (task R-17(b)). */
const MIN_PSNR_DB = 38;

/**
 * Memory cap for every real-footage media helper (constitution C9):
 * fixture prep and diagnostics decode one stream at a time under the
 * capped media runner, never through a bare spawn.
 */
const REAL_MEDIA_MEMORY_MB = 4096;
/** Timeout for one real-footage media helper run, in milliseconds. */
const REAL_MEDIA_TIMEOUT_MS = 600_000;
/** Silent logger handed to the executor in real-base runs. */
const silentLogger = {
  debug: (): void => undefined,
  info: (): void => undefined,
  warn: (): void => undefined,
  error: (): void => undefined,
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
 * Runs one ffmpeg/ffprobe command through the capped media runner,
 * expecting success. The runner memory-caps the child (constitution
 * C9) and throws its finding on failure; the abort timer bounds the
 * run the way the old spawn timeout did.
 *
 * @param program - Executable name, such as `ffmpeg`.
 * @param args - Argument list without the executable.
 * @returns The command stdout text.
 */
async function runMediaTool(program: string, args: string[]): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`${program} timed out after ${String(REAL_MEDIA_TIMEOUT_MS)} ms`));
  }, REAL_MEDIA_TIMEOUT_MS);
  try {
    const result = await runCappedMedia(program, args, {
      memoryMb: REAL_MEDIA_MEMORY_MB,
      signal: controller.signal,
    });
    return result.stdout;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Extracts one frame by frame number (never by seek, whose landing
 * frame depends on the container timestamps).
 *
 * @param sourcePath - Media file to extract from.
 * @param frame - Frame number to extract.
 * @param outPath - Destination PNG path.
 */
async function extractFrame(sourcePath: string, frame: number, outPath: string): Promise<void> {
  await runMediaTool('ffmpeg', [
    '-nostdin',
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
  ]);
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
  const stderrText = result.stderrTail.join('\n');
  const match = /average:([0-9.]+|inf)/.exec(stderrText);
  expect(match, `no PSNR in ffmpeg output: ${stderrText.slice(-500)}`).not.toBeNull();
  return match?.[1] === 'inf' ? 999 : Number(match?.[1] ?? '0');
}

/**
 * Counts decoded frames with ffprobe's counted-frames entry.
 *
 * @param path - Media file to count.
 * @returns Number of video frames read.
 */
async function countFrames(path: string): Promise<number> {
  const out = await runMediaTool('ffprobe', [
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
  ]);
  return Number.parseInt(out.trim(), 10);
}

/**
 * Renders one base clip through the executor with its default real
 * file locks: the heavy lock, the declared memory budget
 * (`BASE_MEMORY_MB`, the sum of the three child caps) and the 4K
 * decoder guard all apply exactly as a production run
 * (constitution C9), instead of a direct node call behind stub
 * locks (the grade real-check pattern).
 *
 * @param params - Already-parsed base params.
 * @param inputs - Clip, camera document and alpha paths.
 * @param editDir - Executor edit folder inside the run folder.
 * @param workDir - Executor work folder inside the run folder.
 * @returns The published base asset path.
 */
async function renderBaseViaExecutor(
  params: BaseParams,
  inputs: { videoPath: string; cameraPath: string; alphaPath: string },
  editDir: string,
  workDir: string,
): Promise<string> {
  mkdirSync(editDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  const videoHash = await hashFileSha256(inputs.videoPath);
  const cameraHash = await hashFileSha256(inputs.cameraPath);
  const alphaHash = await hashFileSha256(inputs.alphaPath);
  const external = (
    key: string,
    type: Asset['type'],
    path: string,
    hash: { sha256: string; bytes: number },
  ): Asset => ({
    key,
    type,
    path,
    sha256: hash.sha256,
    bytes: hash.bytes,
    producedBy: { node: 'external', kind: 'ingest', kindVersion: '0', inputs: [] },
  });
  const videoAsset = external('real-video-key', 'video', inputs.videoPath, videoHash);
  const cameraAsset = external('real-camera-key', 'json', inputs.cameraPath, cameraHash);
  const alphaAsset = external('real-alpha-key', 'matte', inputs.alphaPath, alphaHash);
  const registry = new NodeKindRegistry([createBaseNode()]);
  const plan = buildPlan(
    [
      {
        id: 'base-real',
        kind: 'base',
        params,
        inputs: {
          video: videoAsset.key,
          camera: cameraAsset.key,
          alpha: alphaAsset.key,
        },
      },
    ],
    registry,
    {
      externalAssets: [
        { key: videoAsset.key, type: 'video', sha256: videoHash.sha256 },
        { key: cameraAsset.key, type: 'json', sha256: cameraHash.sha256 },
        { key: alphaAsset.key, type: 'matte', sha256: alphaHash.sha256 },
      ],
    },
  );
  // No `locks` option: executePlan falls back to the real FileLocks,
  // so the render takes the machine heavy lock for its duration.
  const outcome = await executePlan(plan, {
    registry,
    editDir,
    workDir,
    jobs: 1,
    memoryBudgetMb: BASE_MEMORY_MB,
    rate: { num: 30, den: 1 },
    log: silentLogger,
    inputAssets: {
      [videoAsset.key]: videoAsset,
      [cameraAsset.key]: cameraAsset,
      [alphaAsset.key]: alphaAsset,
    },
  });
  expect(outcome.exitCode).toBe(0);
  const base = outcome.assets[outputAssetKey('base-real', 'base')];
  expect(base, 'executor published no base asset').toBeDefined();
  expect(existsSync(base?.path ?? '')).toBe(true);
  return base?.path ?? '';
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
        await runMediaTool('ffmpeg', [
          '-nostdin',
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
        ]);
        const alphaClipPath = join(runDir, 'l01b-alpha.mp4');
        await runMediaTool('ffmpeg', [
          '-nostdin',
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
        ]);
        expect(await countFrames(clipPath)).toBe(frameCount);
        expect(await countFrames(alphaClipPath)).toBe(frameCount);

        const cameraPath = join(runDir, 'camera.json');
        writeFileSync(cameraPath, JSON.stringify({ fps: 30, frames: frameCount, rows }), 'utf8');
        // Reel 15 kit values from cut.yaml at the stored base size,
        // rendered through the executor with real locks (C9).
        const params = BaseParamsSchema.parse({
          format: { width: 1080, height: 1920, fps: 30 },
          work: 0.75,
          cameraOutputWidth: 1080,
          personContrast: 1.06,
          bgSaturation: 0.85,
          bgExposureStops: -0.2,
          bgFeatherPx: 12,
        });
        const basePath = await renderBaseViaExecutor(
          params,
          { videoPath: clipPath, cameraPath, alphaPath: alphaClipPath },
          join(runDir, 'edit'),
          join(runDir, 'work'),
        );
        expect(await countFrames(basePath)).toBe(frameCount);

        const measured: string[] = [];
        for (const frame of COMPARE_FRAMES) {
          const oursPath = join(runDir, `ours-${String(frame)}.png`);
          const storedPath = join(runDir, `stored-${String(frame)}.png`);
          await extractFrame(basePath, frame, oursPath);
          await extractFrame(reel15Base, frame, storedPath);
          const psnr = await framePsnrDb(oursPath, storedPath);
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
