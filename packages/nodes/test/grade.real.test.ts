import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runBridgeNode } from '@cutroom/bridge';
import type { Asset, Finding, NodeContext } from '@cutroom/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { GradeParamsSchema, createGradeNode } from '../src/grade.js';
import type { GradeParams } from '../src/grade.js';

/**
 * Real-world grade checks (task P4.05, `@real`) against Sina's
 * stored footage. Neither check below is the P4.05 Done-when
 * acceptance clause as written; both are labelled diagnostics and
 * say why, because the stored footage does not support the clause
 * at the grade-node layer (a recorded ruling is needed to move or
 * repoint either clause, see the lane ledger proposals).
 *
 * Reel 11 (RW-3) diagnostic: the manifest source `YEID8520.MOV` is
 * the reel's only footage and it is bt709-tagged SDR terrace
 * footage (sha256 in `fixtures.manifest.yaml` matches the file on
 * disk; an Apple Log source for reel 11 does not exist on this
 * machine), graded in `cut.yaml` with a matte split
 * (`person_contrast: 1.11`, background saturation/exposure) that
 * belongs to P4.07's base render. This check grades it the honest
 * whole-frame way, `input: auto` (which detects rec709) with the
 * reel's real person contrast as `sCurveGain: 1.11` and the skin
 * check on over the frontal face box (portrait fractions x 0.40,
 * y 0.38, w 0.18, h 0.12 at the `in` points of segments L01, L02,
 * L03, L06 and L07), and asserts the node's own `CR-W3401`
 * findings: the graded face measures about 0.21 to 0.27, below the
 * node default skin range floor of 0.35, so the node must flag it
 * and the finding luma must match an independent signalstats
 * measurement of the same box. The other RW-3 half is checked
 * outright: the face box's broad-highlight level (signalstats
 * YHIGH, not a single-pixel YMAX) must stay below the tv-range
 * clip level of 235, so no broad area of face is clipped. The
 * Done-when clause (face luma in the preset range) is still not
 * claimed: passing it needs either the intended Apple Log source
 * repointed as RW-3, or a preset skin range that includes the
 * measured terrace face, which is a root ruling, not a test change.
 *
 * Reel 15 interim diagnostic (not P4.05 acceptance): the Done-when
 * clause asks for PSNR 38 dB on 10 frames against the stored base,
 * but the stored base is matte-split and warped through the kit
 * camera windows, which is P4.07's base render, not this node's
 * whole-frame grade. Measured here with a direct lanczos window
 * map, the comparison floors at about 26.7 dB average PSNR (frame
 * 100) from resampling differences alone, so 38 dB cannot be
 * evaluated against the warped base at this layer. This check
 * pins the grade itself with an interim 24 dB floor per frame (a
 * wrong detection or look collapses it) and the 38 dB acceptance
 * clause lives in P4.07's Done-when, where the kit warp is
 * replicated; the lane ledger records the deferral proposal.
 * Outputs land under `~/.cache/cutroom/real/grade/` and are removed
 * after each check; fixtures are never copied into the repo.
 */

/** Repository root, resolved from this test file (`packages/nodes/test/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
/** Fixtures root: `$CUTROOM_FIXTURES`, defaulting to the studio checkout. */
const fixturesRoot = process.env.CUTROOM_FIXTURES ?? '/home/sina/projects/studio';
/** Reel 11 folder under the fixtures root. */
const reel11Dir = join(fixturesRoot, 'creators/sina/reels/11-1110-engineer');
/** Reel 11 manifest source footage. */
const reel11Source = join(reel11Dir, 'footage/YEID8520.MOV');
/** Reel 15 folder under the fixtures root. */
const reel15Dir = join(fixturesRoot, 'creators/sina/reels/15-twenty-times-faster');
/** Reel 15 joined source footage. */
const reel15Source = join(reel15Dir, 'footage/R15.MOV');
/** Reel 15 stored base the grade is compared against. */
const reel15Base = join(reel15Dir, 'stage/assets/base.mp4');
/** Reel 15 stored camera rows (kit window per reel frame). */
const reel15CameraPath = join(reel15Dir, 'edit/camera.json');
/** Reel 15 stored timeline (segment source in-points). */
const reel15TimelinePath = join(reel15Dir, 'edit/timeline.json');
/** Whether the reel 11 fixture is on this machine. */
const reel11Present = existsSync(reel11Source);
/** Whether every reel 15 fixture is on this machine. */
const reel15Present =
  existsSync(reel15Source) &&
  existsSync(reel15Base) &&
  existsSync(reel15CameraPath) &&
  existsSync(reel15TimelinePath);
/** Cache folder for real-test clips and outputs. */
const realCacheDir = join(homedir(), '.cache/cutroom/real/grade');
/** Reel 11 segment in-points (seconds) for L01, L02, L03, L06, L07. */
const REEL11_KEY_TIMES = [31.6, 37.84, 67.48, 109.82, 143.46];
/** Face-box portrait fractions for reel 11 (see header). */
const REEL11_FACE_REGION = { x: 0.4, y: 0.38, width: 0.18, height: 0.12 } as const;
/**
 * Measured graded face-luma band for reel 11 on the auto path (see
 * header): every key clip must land inside it and below the node's
 * default skin floor, with the node's CR-W3401 finding agreeing.
 */
const REEL11_FACE_LUMA_MIN = 0.15;
const REEL11_FACE_LUMA_MAX = 0.35;
/** Reel 15 frames compared against the stored base (first segment). */
const REEL15_COMPARE_FRAMES = [0, 15, 30, 45, 60, 75, 90, 105, 120, 135];
/**
 * Interim diagnostic PSNR floor per frame, NOT the P4.05 Done-when
 * acceptance bar (38 dB lives in P4.07; resampling floor is about
 * 26.7 dB, see header).
 */
const REEL15_INTERIM_MIN_PSNR_DB = 24;

/**
 * Runs one ffmpeg/ffprobe command, expecting success.
 *
 * @param program - Executable name, such as `ffmpeg`.
 * @param args - Argument list without the executable.
 * @returns The command stdout text.
 */
function runMediaTool(program: string, args: string[]): string {
  const run = spawnSync(program, args, { encoding: 'utf8', timeout: 600_000 });
  expect(run.status, `${program} failed: ${run.stderr.slice(-1000)}`).toBe(0);
  return run.stdout;
}

/**
 * Trims one source clip starting at a timestamp, baked portrait.
 *
 * @param sourcePath - Source media file.
 * @param startSeconds - Trim start in seconds.
 * @param durationSeconds - Trim length in seconds.
 * @param width - Output width in pixels, or null for the source size.
 * @param outPath - Destination clip path.
 */
function trimClip(
  sourcePath: string,
  startSeconds: number,
  durationSeconds: number,
  width: number | null,
  outPath: string,
): void {
  const scalePart = width === null ? '' : `scale=${String(width)}:-2,`;
  runMediaTool('ffmpeg', [
    '-nostdin',
    '-v',
    'error',
    '-ss',
    String(startSeconds),
    '-i',
    sourcePath,
    '-t',
    String(durationSeconds),
    '-vf',
    `${scalePart}setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv`,
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '12',
    '-pix_fmt',
    'yuv420p',
    '-an',
    '-y',
    outPath,
  ]);
}

/**
 * Builds one grade node context rooted in a fresh real-cache run folder.
 *
 * @param params - Already-parsed grade params.
 * @param sourcePath - File the video asset points at.
 * @returns The context plus its run folder and captured findings.
 */
function makeContext(
  params: GradeParams,
  sourcePath: string,
): { ctx: NodeContext<GradeParams>; runDir: string; findings: Finding[] } {
  mkdirSync(realCacheDir, { recursive: true });
  const runDir = mkdtempSync(join(realCacheDir, 'run-'));
  const tmpDir = join(runDir, 'tmp');
  const outDir = join(runDir, 'out');
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const findings: Finding[] = [];
  const silent = (): void => undefined;
  const lock = (): Promise<{ path: string; release: () => Promise<void> }> =>
    Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
  const asset: Asset = {
    key: 'real-source-key',
    type: 'video',
    path: sourcePath,
    sha256: 'a'.repeat(64),
    bytes: 1,
    producedBy: { node: 'external', kind: 'ingest', kindVersion: '0', inputs: [] },
  };
  const ctx: NodeContext<GradeParams> = {
    params,
    inputs: { video: asset },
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
  return { ctx, runDir, findings };
}

/**
 * Grades one real clip through the bridge node with the repo root
 * pinned as the runner cwd (the grade unit test's real-bridge pattern).
 *
 * @param params - Already-parsed grade params.
 * @param sourcePath - Clip to grade.
 * @returns The context findings and the graded asset path.
 */
async function gradeRealClip(
  params: GradeParams,
  sourcePath: string,
): Promise<{ findings: Finding[]; gradedPath: string; runDir: string }> {
  const { ctx, runDir, findings } = makeContext(params, sourcePath);
  const node = createGradeNode((options) => runBridgeNode({ ...options, cwd: repoRoot }));
  const assets = await node.execute(ctx);
  expect(existsSync(assets.graded.path)).toBe(true);
  // The caller owns runDir cleanup: the graded file is measured
  // after this helper returns.
  return { findings, gradedPath: assets.graded.path, runDir };
}

/**
 * Measures the reel 11 face box at one timestamp of a 720x1280
 * portrait clip via signalstats: mean luma and the broad-highlight
 * level (YHIGH), both normalised to 0..1. YHIGH, not the
 * single-pixel YMAX, is the clipped-highlight signal: one bright
 * pixel in the box says nothing about the face, while YHIGH at the
 * tv-range ceiling means a broad area of face is clipped.
 *
 * @param path - Graded clip to measure.
 * @param timestampSeconds - Frame time inside the clip.
 * @returns The face box mean luma and broad-highlight level.
 */
function measureFaceStats(path: string, timestampSeconds: number): { luma: number; yHigh: number } {
  const stdout = runMediaTool('ffmpeg', [
    '-nostdin',
    '-v',
    'error',
    '-ss',
    String(timestampSeconds),
    '-i',
    path,
    '-vf',
    'crop=130:154:288:487,signalstats,metadata=mode=print:file=-',
    '-frames:v',
    '1',
    '-an',
    '-f',
    'null',
    '-',
  ]);
  const lumaMatch = /lavfi\.signalstats\.YAVG=([0-9.]+)/.exec(stdout);
  expect(lumaMatch, `no YAVG in signalstats output for ${path}`).not.toBeNull();
  const yHighMatch = /lavfi\.signalstats\.YHIGH=([0-9.]+)/.exec(stdout);
  expect(yHighMatch, `no YHIGH in signalstats output for ${path}`).not.toBeNull();
  return {
    luma: Number(lumaMatch?.[1] ?? '0') / 255,
    yHigh: Number(yHighMatch?.[1] ?? '0') / 255,
  };
}

/** Stored camera row shape read from reel 15 `edit/camera.json`. */
const CameraFileSchema = z.looseObject({
  rows: z.array(
    z.looseObject({
      f: z.number(),
      x0: z.number(),
      y0: z.number(),
      scale: z.number(),
    }),
  ),
});

/** Stored timeline shape read from reel 15 `edit/timeline.json`. */
const TimelineFileSchema = z.looseObject({
  segments: z.array(
    z.looseObject({
      id: z.string(),
      f0: z.number(),
      src_in: z.number(),
    }),
  ),
});

/**
 * Extracts one frame through a stored camera window to base size.
 *
 * @param sourcePath - Graded source-size clip.
 * @param timestampSeconds - Frame time inside the clip.
 * @param row - Stored camera row (window origin and scale).
 * @param outPath - Destination PNG path.
 */
function extractWindowFrame(
  sourcePath: string,
  timestampSeconds: number,
  row: { x0: number; y0: number; scale: number },
  outPath: string,
): void {
  const windowWidth = Math.round(1080 / row.scale);
  const windowHeight = Math.round(1920 / row.scale);
  const cropY = Math.max(0, Math.round(row.y0));
  const visibleHeight = Math.max(2, windowHeight + Math.min(0, Math.round(row.y0)));
  const padTop = Math.max(0, -Math.round(row.y0));
  const filter = [
    `crop=${String(windowWidth)}:${String(visibleHeight)}:${String(Math.round(row.x0))}:${String(cropY)}`,
    `pad=${String(windowWidth)}:${String(windowHeight)}:0:${String(padTop)}:black`,
    'scale=1080:1920:flags=lanczos',
  ].join(',');
  runMediaTool('ffmpeg', [
    '-nostdin',
    '-v',
    'error',
    '-ss',
    String(timestampSeconds),
    '-i',
    sourcePath,
    '-frames:v',
    '1',
    '-vf',
    filter,
    '-y',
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
function framePsnrDb(firstPath: string, secondPath: string): number {
  const run = spawnSync(
    'ffmpeg',
    ['-nostdin', '-i', firstPath, '-i', secondPath, '-filter_complex', 'psnr', '-f', 'null', '-'],
    { encoding: 'utf8', timeout: 300_000 },
  );
  const match = /average:([0-9.]+)/.exec(run.stderr);
  expect(match, `no PSNR in ffmpeg output: ${run.stderr.slice(-500)}`).not.toBeNull();
  return Number(match?.[1] ?? '0');
}

describe('grade node on real footage (@real)', () => {
  it.skipIf(!reel11Present)(
    'reel 11 diagnostic: auto path flags the graded face luma with CR-W3401 (RW-3, see header)',
    async () => {
      mkdirSync(realCacheDir, { recursive: true });
      // The reel's real whole-frame params: auto detection (rec709
      // for this bt709 SDR source) plus its cut.yaml person contrast.
      // The background half of the matte split is P4.07's, not this
      // node's, and no exposure is forced on a display-referred input.
      const params = GradeParamsSchema.parse({
        input: 'auto',
        sCurveGain: 1.11,
        skinCheck: true,
        skinRegion: REEL11_FACE_REGION,
      });
      const measured: string[] = [];
      for (const [index, startSeconds] of REEL11_KEY_TIMES.entries()) {
        const trimPath = join(realCacheDir, `reel11-key${String(index)}.mp4`);
        trimClip(reel11Source, startSeconds, 1.2, 720, trimPath);
        const { findings, gradedPath, runDir } = await gradeRealClip(params, trimPath);
        try {
          const faceStats = measureFaceStats(gradedPath, 0.5);
          const luma = faceStats.luma;
          measured.push(
            `${String(startSeconds)}s:luma ${luma.toFixed(3)} yhigh ${faceStats.yHigh.toFixed(3)}`,
          );
          expect(
            luma,
            `reel 11 graded face luma at ${String(startSeconds)} s: ${measured.join(', ')}`,
          ).toBeGreaterThanOrEqual(REEL11_FACE_LUMA_MIN);
          expect(luma).toBeLessThan(REEL11_FACE_LUMA_MAX);
          // RW-3's no-clipped-highlights half: the broad-highlight
          // level stays under the tv-range clip level (235/255), so
          // no broad area of the measured face is clipped.
          expect(
            faceStats.yHigh,
            `reel 11 face broad highlights clipped at ${String(startSeconds)} s: ${measured.join(', ')}`,
          ).toBeLessThan(235 / 255);
          // The node's own skin check ran over the face box: one
          // CR-W3401 per sampled timestamp (10/50/90 percent of the
          // 1.2 s clip), each reporting a luma that agrees with the
          // independent measurement of the same graded frame.
          expect(findings.map((finding) => finding.code)).toEqual([
            'CR-W3401',
            'CR-W3401',
            'CR-W3401',
          ]);
          for (const finding of findings) {
            expect(finding.severity).toBe('warning');
            expect(finding.data?.skinLumaMin).toBe(0.35);
            expect(finding.data?.skinLumaMax).toBe(0.75);
            expect(finding.data?.region).toEqual(REEL11_FACE_REGION);
            expect(finding.data?.regionSource).toBe('skinRegion');
            const findingLuma = finding.data?.skinLuma;
            expect(typeof findingLuma).toBe('number');
            if (typeof findingLuma === 'number') {
              expect(Math.abs(findingLuma - luma)).toBeLessThan(0.09);
            }
          }
        } finally {
          rmSync(runDir, { recursive: true, force: true });
          rmSync(trimPath, { force: true });
        }
      }
    },
    900_000,
  );

  it.skipIf(!reel15Present)(
    'INTERIM DIAGNOSTIC (not P4.05 acceptance): reel 15 grade tracks the stored base (10 frames, warp floor)',
    async () => {
      mkdirSync(realCacheDir, { recursive: true });
      const timeline = TimelineFileSchema.parse(
        JSON.parse(readFileSync(reel15TimelinePath, 'utf8')) as unknown,
      );
      const segment = timeline.segments.find((item) => item.id === 'L01B');
      expect(segment, 'timeline segment L01B').toBeDefined();
      if (segment === undefined) {
        throw new Error('reel 15 timeline has no L01B segment');
      }
      const camera = CameraFileSchema.parse(
        JSON.parse(readFileSync(reel15CameraPath, 'utf8')) as unknown,
      );
      const trimPath = join(realCacheDir, 'reel15-l01b.mp4');
      trimClip(reel15Source, segment.src_in, 5, null, trimPath);
      const params = GradeParamsSchema.parse({
        input: 'auto',
        sCurveGain: 1.06,
        skinCheck: false,
      });
      const { gradedPath, runDir } = await gradeRealClip(params, trimPath);
      try {
        const measured: string[] = [];
        for (const frame of REEL15_COMPARE_FRAMES) {
          const row = camera.rows[frame];
          expect(row, `camera row ${String(frame)}`).toBeDefined();
          if (row === undefined) {
            throw new Error(`reel 15 camera.json has no row ${String(frame)}`);
          }
          const offsetSeconds = (frame - segment.f0) / 30;
          const windowPath = join(realCacheDir, `reel15-window${String(frame)}.png`);
          const storedPath = join(realCacheDir, `reel15-stored${String(frame)}.png`);
          extractWindowFrame(gradedPath, offsetSeconds, row, windowPath);
          runMediaTool('ffmpeg', [
            '-nostdin',
            '-v',
            'error',
            '-ss',
            String(frame / 30),
            '-i',
            reel15Base,
            '-frames:v',
            '1',
            '-y',
            storedPath,
          ]);
          const psnr = framePsnrDb(windowPath, storedPath);
          measured.push(`${String(frame)}:${psnr.toFixed(1)}`);
          expect(
            psnr,
            `reel 15 frame ${String(frame)} interim PSNR dB: ${measured.join(', ')}`,
          ).toBeGreaterThanOrEqual(REEL15_INTERIM_MIN_PSNR_DB);
          rmSync(windowPath, { force: true });
          rmSync(storedPath, { force: true });
        }
      } finally {
        rmSync(runDir, { recursive: true, force: true });
        rmSync(trimPath, { force: true });
      }
    },
    900_000,
  );

  it('finds the RW-3 and RW-1 footage the manifest promises, when present', () => {
    if (!existsSync(fixturesRoot)) {
      return;
    }
    expect(reel11Present, 'RW-3 source YEID8520.MOV present').toBe(true);
    expect(reel15Present, 'RW-1 reel 15 sources and stored base present').toBe(true);
  });
});
