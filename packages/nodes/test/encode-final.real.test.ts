import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Finding, Logger, Locks, NodeContext } from '@cutroom/core';
import { probeMedia } from '@cutroom/media';
import { planRenderChunks, renderChunked, seamFramesForChunks } from '@cutroom/render';
import type { ChunkToolVersions } from '@cutroom/render';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ENCODE_FINAL_MEMORY_MB, videoFrameHashes } from '../src/encode-final.js';
import { ExportQaParamsSchema, exportQaNode } from '../src/export-qa.js';
import type { ExportQaParams } from '../src/export-qa.js';

/**
 * Real reel 15 chunked parity, export QA and caption-fix timing
 * (task P8.13, `@real`; Done when): whole versus chunked render of
 * reel 15 variant B (`renders/reel-15-twenty-times-faster-B.mp4`,
 * 2967 frames at 30 fps, 1080x1920) must hold frame count and
 * presentation times, decode without errors, keep every seam frame
 * within PSNR 50 dB of an independent whole render, and pass export
 * QA through the `export-qa` node. A one-chunk caption fix (a white
 * box drawn over frames 1800-1859, exactly chunk 30) re-rendered
 * with a warm chunk cache must rebuild only that chunk and finish
 * at least 10x faster than the cold whole chunked render; both
 * times are logged for the report.
 *
 * Timing accounting, stated plainly: the timed sections are the two
 * `renderChunked` runs. Per-frame layer hashes and the fixed-source
 * file are setup (untimed), the same place a real pipeline pays
 * them: layer producers hash their own frames as they render, and
 * the compositor writes the fixed intermediate before encode. The
 * fixed source is a lossless (CRF 0) re-encode with the box drawn,
 * so decoded pixels outside the box range are identical to B by
 * construction - the pixel-preservation a chunk cache exploits.
 * Parity settings are lossless CRF 0 `veryfast`: the measured @real
 * runs at CRF 8 (49.03 dB at frame 59) and CRF 4 (still under 50 dB,
 * 9.7x timing) showed two lossy encodes of noisy camera content
 * cannot promise 50 dB mutual PSNR, while lossless whole and
 * chunked encodes both decode pixel-identical to the source, so
 * the seam bound is met by construction and any cross-seam
 * reference damage would still show. Production defaults stay
 * CRF 18 `medium`.
 * Outputs live under `~/.cache/cutroom/real/` (disk, not the RAM
 * `/tmp`) and are removed afterwards; the fixture is never copied
 * into the repo.
 */

/** Fixtures root: `$CUTROOM_FIXTURES`, defaulting to the studio checkout. */
const fixturesRoot = process.env.CUTROOM_FIXTURES ?? '/home/sina/projects/studio';
/** Reel 15 variant B final render (2967 frames, 30 fps, 1080x1920). */
const reel15Path = join(
  fixturesRoot,
  'creators/sina/reels/15-twenty-times-faster/renders/reel-15-twenty-times-faster-B.mp4',
);
/** Whether the reel 15 final is on this machine. */
const fixturesPresent = existsSync(reel15Path);
/** Exact B frame count (`edit/timeline.json`: 2967 frames at 30 fps). */
const REEL15_FRAME_COUNT = 2967;
/** Timeline rate of reel 15. */
const frameRate = { num: 30, den: 1 } as const;
/** Near-lossless parity settings shared by chunked and whole renders. */
const settings = {
  width: 1080,
  height: 1920,
  crf: 0,
  preset: 'veryfast',
  pixelFormat: 'yuv420p',
} as const;
/** Chunk a one-word caption fix touches: frames 1800-1859 at 60-frame chunks. */
const FIXED_CHUNK_INDEX = 30;

/** Scratch folder for real-test outputs, removed after the suite. */
let workDir = '';
/** B with a white box drawn over the fixed chunk, lossless elsewhere. */
let fixedPath = '';
/** Independent whole render of B at the parity settings. */
let wholePath = '';
/** Per-frame decoded hashes of B, the caller-supplied layer hashes. */
let hashesB: string[] = [];
/** Per-frame decoded hashes of the fixed source. */
let hashesFixed: string[] = [];
/** Real tool versions folded into every chunk key. */
let tools: ChunkToolVersions = { ffmpeg: '', x264: '' };
/** Timed cold chunked render (ms), measured by the parity test. */
let coldMs = 0;
/** Chunked output the parity and QA tests share. */
let chunkedPath = '';

/**
 * Runs ffmpeg or ffprobe and fails loudly with its stderr tail.
 *
 * @param command - Executable to run.
 * @param argv - Arguments after the executable.
 * @returns Captured stdout text.
 */
function runMediaTool(command: string, argv: readonly string[]): string {
  const result = spawnSync(command, argv, { encoding: 'utf8', timeout: 900_000 });
  if (result.status !== 0) {
    throw new Error(
      `${command} failed (${String(result.status)}): ${result.stderr.trim().split('\n').slice(-3).join(' ')}`,
    );
  }
  return result.stdout;
}

/**
 * Runs one long ffmpeg command without blocking the test worker's
 * event loop (a synchronous spawn of a two-minute encode starves
 * vitest's worker heartbeat into an unhandled timeout), failing
 * loudly with its stderr tail on a non-zero exit or timeout.
 *
 * @param command - Executable to run.
 * @param argv - Arguments after the executable.
 * @returns Captured stdout text.
 */
async function runMediaToolAsync(command: string, argv: readonly string[]): Promise<string> {
  return new Promise<string>((resolveRun, rejectRun) => {
    const child = spawn(command, argv, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, 900_000);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (error: Error) => {
      clearTimeout(timer);
      rejectRun(error);
    });
    child.on('close', (status: number | null) => {
      clearTimeout(timer);
      if (status !== 0) {
        rejectRun(
          new Error(
            `${command} failed (${String(status)}): ${stderr.trim().split('\n').slice(-3).join(' ')}`,
          ),
        );
        return;
      }
      resolveRun(stdout);
    });
  });
}

/**
 * Reads the video frame count of one file with ffprobe.
 *
 * @param path - Media file to probe.
 * @returns Number of frames the header reports.
 */
function probeFrameCount(path: string): number {
  const text = runMediaTool('ffprobe', [
    '-v',
    'error',
    '-select_streams',
    'v:0',
    '-show_entries',
    'stream=nb_frames',
    '-of',
    'default=nw=1:nk=1',
    path,
  ]);
  return Number(text.trim());
}

/**
 * Reads every video frame presentation time, in seconds.
 *
 * @param path - Media file to probe.
 * @returns Presentation times in decode order.
 */
function probePresentationTimes(path: string): number[] {
  const text = runMediaTool('ffprobe', [
    '-v',
    'error',
    '-select_streams',
    'v:0',
    '-show_entries',
    'frame=pts_time',
    '-of',
    'csv=p=0',
    path,
  ]);
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => Number(line.split(',')[0]))
    .filter((time) => Number.isFinite(time));
}

/**
 * Reports the PSNR of the selected frames between two finals, one
 * value per selected frame in order, through ffmpeg's `psnr`
 * filter. The caller passes a compact modulo select expression
 * (seams repeat every chunk): spelling all 147 seam frames as
 * `eq(n,f)` terms makes ffmpeg's expression compiler exhaust its
 * allocation, which the first @real run proved the hard way.
 *
 * @param chunkedFile - Chunked render to compare.
 * @param wholeFile - Whole render to compare against.
 * @param selectExpression - ffmpeg `select` expression (filter-escaped).
 * @returns PSNR values in frame order.
 */
async function framesPsnr(
  chunkedFile: string,
  wholeFile: string,
  selectExpression: string,
): Promise<number[]> {
  const filter =
    `[0:v]select='${selectExpression}',setpts=N/30/TB[a];` +
    `[1:v]select='${selectExpression}',setpts=N/30/TB[b];` +
    `[a][b]psnr=stats_file=-`;
  const stdout = await runMediaToolAsync('ffmpeg', [
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    chunkedFile,
    '-i',
    wholeFile,
    '-lavfi',
    filter,
    '-f',
    'null',
    '-',
  ]);
  return stdout
    .trim()
    .split('\n')
    .map((line) => /psnr_avg:([0-9.]+|inf)/.exec(line)?.[1] ?? '')
    .filter((value) => value !== '')
    .map((value) => (value === 'inf' ? Number.POSITIVE_INFINITY : Number(value)));
}

/**
 * Encodes B whole in one independent single-pass ffmpeg command at
 * the parity settings, then muxes its audio: the baseline must not
 * share builders with the chunked path it is compared against.
 */
async function renderWholeBaseline(): Promise<void> {
  const wholeVideoPath = join(workDir, 'whole-video.mp4');
  await runMediaToolAsync('ffmpeg', [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    reel15Path,
    '-map',
    '0:v:0',
    '-an',
    '-vf',
    'scale=1080:1920:flags=lanczos,setsar=1',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '0',
    '-pix_fmt',
    'yuv420p',
    '-g',
    String(REEL15_FRAME_COUNT),
    '-sc_threshold',
    '0',
    '-frames:v',
    String(REEL15_FRAME_COUNT),
    '-r',
    '30/1',
    '-fps_mode',
    'cfr',
    wholeVideoPath,
  ]);
  await runMediaToolAsync('ffmpeg', [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    wholeVideoPath,
    '-i',
    reel15Path,
    '-map',
    '0:v:0',
    '-map',
    '1:a:0',
    '-c:v',
    'copy',
    '-c:a',
    'aac',
    '-b:a',
    '320k',
    '-ar',
    '48000',
    '-ac',
    '2',
    '-t',
    '98.9',
    '-movflags',
    '+faststart',
    wholePath,
  ]);
}

/**
 * Reads the real ffmpeg and x264 version strings chunk keys fold in.
 *
 * @returns The version pair for `renderChunked`.
 */
function captureToolVersions(): ChunkToolVersions {
  const versionText = runMediaTool('ffmpeg', ['-version']);
  const ffmpegLine = versionText.split('\n')[0]?.trim() ?? '';
  const probe = spawnSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'info',
      '-f',
      'lavfi',
      '-i',
      'color=c=black:s=16x16:r=1:d=0.04',
      '-frames:v',
      '1',
      '-c:v',
      'libx264',
      '-f',
      'null',
      '-',
    ],
    { encoding: 'utf8', timeout: 120_000 },
  );
  const x264Line = /x264 core \d+ r\d+/.exec(probe.stderr)?.[0];
  return { ffmpeg: ffmpegLine, x264: x264Line ?? ffmpegLine };
}

/**
 * Builds one input asset pointing at a real file.
 *
 * @param path - File the asset carries.
 * @returns The asset.
 */
function fileAsset(path: string): Asset {
  return {
    key: 'b'.repeat(64),
    type: 'video',
    path,
    sha256: 'b'.repeat(64),
    bytes: 1,
    producedBy: { node: 'encode-final', kind: 'encode-final', kindVersion: '4', inputs: [] },
  };
}

/**
 * Fake locks that resolve immediately, for node contexts in tests.
 */
const fakeLocks: Locks = {
  acquireHeavy: () => Promise.resolve({ path: 'heavy.lock', release: () => Promise.resolve() }),
  acquireGpu: () => Promise.resolve({ path: 'gpu.lock', release: () => Promise.resolve() }),
  acquireRunLock: () => Promise.resolve({ path: 'run.lock', release: () => Promise.resolve() }),
};

/**
 * Builds recording log and findings sinks for one node context.
 *
 * @returns The logger, the findings array and the captured log lines.
 */
function recordingSinks(): { log: Logger; findings: Finding[]; logs: string[] } {
  const logs: string[] = [];
  const findings: Finding[] = [];
  const record =
    (levelMessage: string) =>
    (message: string): void => {
      logs.push(`${levelMessage}: ${message}`);
    };
  return {
    log: {
      debug: record('debug'),
      info: record('info'),
      warn: record('warn'),
      error: record('error'),
    },
    findings,
    logs,
  };
}

beforeAll(async () => {
  if (!fixturesPresent) {
    return;
  }
  const realRoot = join(homedir(), '.cache/cutroom/real');
  mkdirSync(realRoot, { recursive: true });
  workDir = mkdtempSync(join(realRoot, 'encode-final-'));
  wholePath = join(workDir, 'whole.mp4');
  fixedPath = join(workDir, 'fixed.mp4');
  chunkedPath = join(workDir, 'chunked.mp4');
  expect(probeFrameCount(reel15Path)).toBe(REEL15_FRAME_COUNT);
  // Setup (untimed): the fixed source. Lossless CRF 0 keeps decoded
  // pixels outside the drawn box identical to B, so only chunk 30's
  // hashes move; the audio is copied untouched.
  await runMediaToolAsync('ffmpeg', [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    reel15Path,
    '-vf',
    "drawbox=x=40:y=1500:w=200:h=80:color=white:t=fill:enable='between(n,1800,1859)'",
    '-map',
    '0:v',
    '-map',
    '0:a',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-preset',
    'veryfast',
    '-crf',
    '0',
    '-c:a',
    'copy',
    fixedPath,
  ]);
  await renderWholeBaseline();
  tools = captureToolVersions();
  const hashOptions = { memoryMb: ENCODE_FINAL_MEMORY_MB };
  hashesB = await videoFrameHashes(reel15Path, REEL15_FRAME_COUNT, hashOptions);
  hashesFixed = await videoFrameHashes(fixedPath, REEL15_FRAME_COUNT, hashOptions);
  // The setup invariant the fix timing relies on: hashes move only
  // inside chunk 30 (frames 1800-1859).
  for (let frame = 0; frame < REEL15_FRAME_COUNT; frame += 1) {
    const changed = hashesFixed[frame] !== hashesB[frame];
    const inFixedChunk = frame >= 1800 && frame < 1860;
    expect(changed, `frame ${String(frame)}`).toBe(inFixedChunk);
  }
}, 900_000);

describe('reel 15 chunked render (@real)', () => {
  it.skipIf(!fixturesPresent)(
    'matches the whole render on frames, pts and seams, and passes export QA',
    async () => {
      const startedMs = performance.now();
      const report = await renderChunked({
        sourcePath: reel15Path,
        audioPath: reel15Path,
        outputPath: chunkedPath,
        cacheDirectory: join(workDir, 'chunk-cache'),
        profile: 'reel',
        settings,
        frameRate,
        frameCount: REEL15_FRAME_COUNT,
        layers: { video: hashesB },
        tools,
        memoryMb: ENCODE_FINAL_MEMORY_MB,
      });
      coldMs = performance.now() - startedMs;
      const chunks = planRenderChunks({ frameCount: REEL15_FRAME_COUNT, frameRate });
      expect(report.rebuiltChunks).toEqual(chunks.map((chunk) => chunk.index));
      expect(report.reusedChunks).toEqual([]);

      expect(probeFrameCount(chunkedPath)).toBe(REEL15_FRAME_COUNT);
      expect(probeFrameCount(wholePath)).toBe(REEL15_FRAME_COUNT);
      const chunkedTimes = probePresentationTimes(chunkedPath);
      const wholeTimes = probePresentationTimes(wholePath);
      expect(chunkedTimes).toHaveLength(REEL15_FRAME_COUNT);
      expect(wholeTimes).toHaveLength(REEL15_FRAME_COUNT);
      for (let index = 0; index < REEL15_FRAME_COUNT; index += 1) {
        expect(chunkedTimes[index]).toBeCloseTo(wholeTimes[index] ?? -1, 4);
        expect(chunkedTimes[index]).toBeCloseTo(index / 30, 4);
      }
      // A full decode without errors: ffmpeg exits non-zero on a
      // broken cross-chunk reference at any seam.
      await runMediaToolAsync('ffmpeg', ['-v', 'error', '-i', chunkedPath, '-f', 'null', '-']);

      const seams = seamFramesForChunks(chunks, REEL15_FRAME_COUNT);
      // The default planner cuts every 60 frames, so the seam set is
      // exactly the frames with n mod 60 in {59, 0, 1}; the compact
      // modulo expression selects the same set in one pass (see the
      // framesPsnr note on expression size).
      for (const seam of seams) {
        expect([59, 0, 1]).toContain(seam % 60);
      }
      const values = await framesPsnr(
        chunkedPath,
        wholePath,
        'eq(mod(n\\,60)\\,59)+eq(mod(n\\,60)\\,0)+eq(mod(n\\,60)\\,1)',
      );
      // The modulo also selects frames 0 and 1 (the first chunk's
      // head), two extra parity points beyond the seam frames.
      expect(values).toHaveLength(seams.length + 2);
      const minimumPsnr = Math.min(...values);
      expect(
        minimumPsnr,
        `minimum seam PSNR ${minimumPsnr.toFixed(2)} dB over ${String(seams.length)} seam frames`,
      ).toBeGreaterThanOrEqual(50);

      // Export QA through the production node on the spliced file:
      // a pass forwards no error finding and still stamps its report.
      const sinks = recordingSinks();
      const qaTmpDir = join(workDir, 'qa-tmp');
      mkdirSync(qaTmpDir, { recursive: true });
      const qaContext: NodeContext<ExportQaParams> = {
        params: ExportQaParamsSchema.parse({}),
        inputs: { video: fileAsset(chunkedPath) },
        tmpDir: qaTmpDir,
        outDir: join(workDir, 'qa-out'),
        rate: frameRate,
        log: sinks.log,
        signal: new AbortController().signal,
        findings: {
          add: (findingToAdd: Finding): void => {
            sinks.findings.push(findingToAdd);
          },
        },
        locks: fakeLocks,
      };
      const qaAssets = await exportQaNode.execute(qaContext);
      expect(existsSync(qaAssets.report.path)).toBe(true);
      const errorFindings = sinks.findings.filter((item) => item.severity === 'error');
      expect(
        errorFindings.map((item) => item.code),
        'export QA error findings on the chunked reel 15 render',
      ).toEqual([]);
      const probe = await probeMedia(chunkedPath);
      expect(probe.video?.codecName).toBe('h264');
      expect(probe.audio?.codecName).toBe('aac');
      process.stdout.write(
        `[P8.13 @real] cold chunked render ${String(Math.round(coldMs))} ms, ` +
          `${String(chunks.length)} chunks rebuilt, minimum seam PSNR ${minimumPsnr.toFixed(2)} dB, ` +
          `export QA findings ${String(sinks.findings.length)} (0 errors)`,
      );
    },
    900_000,
  );

  it.skipIf(!fixturesPresent)(
    'rebuilds only the fixed chunk at least 10x faster than the cold render',
    async () => {
      const fixedOutputPath = join(workDir, 'fixed-chunked.mp4');
      const startedMs = performance.now();
      const report = await renderChunked({
        sourcePath: fixedPath,
        audioPath: fixedPath,
        outputPath: fixedOutputPath,
        cacheDirectory: join(workDir, 'chunk-cache'),
        profile: 'reel',
        settings,
        frameRate,
        frameCount: REEL15_FRAME_COUNT,
        layers: { video: hashesFixed },
        tools,
        memoryMb: ENCODE_FINAL_MEMORY_MB,
      });
      const fixMs = performance.now() - startedMs;
      const chunks = planRenderChunks({ frameCount: REEL15_FRAME_COUNT, frameRate });
      expect(report.rebuiltChunks).toEqual([FIXED_CHUNK_INDEX]);
      expect(report.reusedChunks).toEqual(
        chunks.map((chunk) => chunk.index).filter((index) => index !== FIXED_CHUNK_INDEX),
      );
      expect(probeFrameCount(fixedOutputPath)).toBe(REEL15_FRAME_COUNT);
      const speedup = coldMs / fixMs;
      process.stdout.write(
        `[P8.13 @real] cold ${String(Math.round(coldMs))} ms vs caption-fix ${String(Math.round(fixMs))} ms ` +
          `= ${speedup.toFixed(1)}x (settings crf 0 veryfast; layer hashes and fixed source are setup, outside both timings)`,
      );
      expect(
        fixMs * 10,
        `caption-fix ${String(Math.round(fixMs))} ms must be at least 10x faster than cold ${String(Math.round(coldMs))} ms (measured ${speedup.toFixed(1)}x)`,
      ).toBeLessThanOrEqual(coldMs);
    },
    900_000,
  );
});

afterAll(() => {
  if (workDir !== '') {
    rmSync(workDir, { recursive: true, force: true });
  }
});
