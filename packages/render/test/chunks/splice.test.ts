import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildChunkEncodeArgs, seamFramesForChunks } from '../../src/chunks/encode.js';
import { planRenderChunks } from '../../src/chunks/plan.js';
import { buildConcatList, buildSpliceArgs, renderChunked } from '../../src/chunks/splice.js';

/**
 * Whole-versus-chunked parity for the synthetic reel (task P8.13, F-97):
 * the same 3 s source encoded whole and in 2 s closed-GOP chunks must
 * hold the same frame count and presentation times, decode without an
 * error, and every seam neighbour must stay within PSNR 50 dB of the
 * whole render. A one-word caption change may rebuild only the chunks
 * that overlap the changed caption frames.
 *
 * The test drives real ffmpeg on a small synthetic pattern, so it runs
 * on CPU in a few seconds under the package's memory cap.
 */

/** Scratch directory for this suite's media and cache. */
let scratchDirectory = '';
/** Whole-render baseline (video in chunks of one). */
let wholePath = '';
/** Chunked render output. */
let chunkedPath = '';
/** Source intermediate every render slices. */
let sourcePath = '';
/** Mixed audio muxed into both finals. */
let audioPath = '';
/** 30 fps rational rate. */
const frameRate = { num: 30, den: 1 } as const;
/** Synthetic reel length: 3 s at 30 fps. */
const frameCount = 90;
/** Encode settings shared by both renders, near-lossless for the seam check. */
const settings = {
  width: 360,
  height: 640,
  crf: 8,
  preset: 'veryfast',
  pixelFormat: 'yuv420p',
} as const;

/**
 * Runs ffmpeg or ffprobe and fails loudly with its stderr on a non-zero
 * exit, so a media failure names the tool and the last message.
 *
 * @param command - Executable to run.
 * @param argv - Arguments after the executable.
 * @returns Captured stdout text.
 */
function runMediaTool(command: string, argv: readonly string[]): string {
  const result = spawnSync(command, argv, { encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(
      `${command} failed (${String(result.status)}): ${result.stderr.trim().split('\n').slice(-3).join(' ')}`,
    );
  }
  return result.stdout;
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
 * Builds a deterministic fake content hash for one caption frame.
 *
 * @param frame - Frame number.
 * @returns A 64 character lowercase hex hash.
 */
function captionFrameHash(frame: number): string {
  return createHash('sha256')
    .update(`caption-${String(frame)}`)
    .digest('hex');
}

/**
 * Encodes the whole source as one closed-GOP chunk and muxes audio, the
 * baseline the chunked render must match frame for frame.
 */
function renderWholeBaseline(): void {
  const wholeVideoPath = join(scratchDirectory, 'whole-video.mp4');
  runMediaTool('ffmpeg', [
    ...buildChunkEncodeArgs({
      inputPath: sourcePath,
      outputPath: wholeVideoPath,
      range: { index: 0, startFrame: 0, endFrame: frameCount },
      frameRate,
      settings,
    }),
  ]);
  const listPath = join(scratchDirectory, 'whole.ffconcat');
  const listText = buildConcatList({ chunkPaths: [wholeVideoPath] });
  writeFileSync(listPath, listText, 'utf8');
  runMediaTool('ffmpeg', [...buildSpliceArgs({ listPath, audioPath, outputPath: wholePath })]);
}

/**
 * Reports the PSNR of every seam frame between the chunked and whole
 * finals, one value per frame, by asking ffmpeg's psnr filter.
 *
 * @param chunkedFile - Chunked render to compare.
 * @param wholeFile - Whole render to compare against.
 * @param seams - Frame indexes to compare.
 * @returns PSNR values in the same order as `seams`.
 */
function seamPsnr(chunkedFile: string, wholeFile: string, seams: readonly number[]): number[] {
  const select = seams.map((frame) => `eq(n\\,${String(frame)})`).join('+');
  const filter =
    `[0:v]select='${select}',setpts=N/30/TB[a];` +
    `[1:v]select='${select}',setpts=N/30/TB[b];` +
    `[a][b]psnr=stats_file=-`;
  const stdout = runMediaTool('ffmpeg', [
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

beforeAll(() => {
  scratchDirectory = mkdtempSync(join(tmpdir(), 'cutroom-chunks-'));
  sourcePath = join(scratchDirectory, 'reel-source.mp4');
  audioPath = join(scratchDirectory, 'mix.wav');
  wholePath = join(scratchDirectory, 'whole.mp4');
  chunkedPath = join(scratchDirectory, 'chunked.mp4');
  runMediaTool('ffmpeg', [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `testsrc2=size=${String(settings.width)}x${String(settings.height)}:rate=30:duration=3`,
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '12',
    '-pix_fmt',
    'yuv420p',
    sourcePath,
  ]);
  runMediaTool('ffmpeg', [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000:duration=3',
    '-ac',
    '2',
    '-c:a',
    'pcm_s16le',
    audioPath,
  ]);
  renderWholeBaseline();
});

afterAll(() => {
  if (scratchDirectory !== '') {
    rmSync(scratchDirectory, { recursive: true, force: true });
  }
});

describe('renderChunked parity', () => {
  it('builds two planned seams for a 3 s reel', () => {
    expect(planRenderChunks({ frameCount, frameRate }).map((chunk) => chunk.startFrame)).toEqual([
      0, 60,
    ]);
  });

  it('keeps the whole render frame count and presentation times', async () => {
    const layers = {
      captions: Array.from({ length: frameCount }, (_unused, frame) => captionFrameHash(frame)),
    };
    const report = await renderChunked({
      sourcePath,
      audioPath,
      outputPath: chunkedPath,
      cacheDirectory: join(scratchDirectory, 'cache'),
      profile: 'final',
      settings,
      frameRate,
      frameCount,
      layers,
    });
    expect(report.rebuiltChunks).toEqual([0, 1]);
    expect(report.reusedChunks).toEqual([]);

    expect(probeFrameCount(chunkedPath)).toBe(probeFrameCount(wholePath));
    expect(probeFrameCount(chunkedPath)).toBe(frameCount);
    const chunkedTimes = probePresentationTimes(chunkedPath);
    const wholeTimes = probePresentationTimes(wholePath);
    expect(chunkedTimes).toHaveLength(frameCount);
    expect(chunkedTimes).toHaveLength(wholeTimes.length);
    for (let index = 0; index < frameCount; index += 1) {
      expect(chunkedTimes[index]).toBeCloseTo(wholeTimes[index] ?? -1, 4);
      expect(chunkedTimes[index]).toBeCloseTo(index / 30, 4);
    }

    // A full decode without errors is the ffprobe half of the seam
    // contract: ffmpeg exits non-zero and logs on a broken reference.
    expect(() =>
      runMediaTool('ffmpeg', ['-v', 'error', '-i', chunkedPath, '-f', 'null', '-']),
    ).not.toThrow();
  });

  it('keeps every seam neighbour within PSNR 50 dB of the whole render', () => {
    const chunks = planRenderChunks({ frameCount, frameRate });
    const seams = seamFramesForChunks(chunks, frameCount);
    expect(seams).toEqual([59, 60, 61]);
    const values = seamPsnr(chunkedPath, wholePath, seams);
    expect(values).toHaveLength(seams.length);
    for (const value of values) {
      expect(value).toBeGreaterThanOrEqual(50);
    }
  });

  it('rebuilds only the chunk overlapped by a one-word caption change', async () => {
    const layers = {
      captions: Array.from({ length: frameCount }, (_unused, frame) => captionFrameHash(frame)),
    };
    const cacheDirectory = join(scratchDirectory, 'cache');
    const reusedRun = await renderChunked({
      sourcePath,
      audioPath,
      outputPath: chunkedPath,
      cacheDirectory,
      profile: 'final',
      settings,
      frameRate,
      frameCount,
      layers,
    });
    expect(reusedRun.rebuiltChunks).toEqual([]);
    expect(reusedRun.reusedChunks).toEqual([0, 1]);

    // Frame 70 is inside the second chunk (60-90); chunk 0 keeps its key.
    const changedLayers = {
      captions: Array.from({ length: frameCount }, (_unused, frame) =>
        frame === 70
          ? createHash('sha256').update('caption-fixed').digest('hex')
          : captionFrameHash(frame),
      ),
    };
    const fixedRun = await renderChunked({
      sourcePath,
      audioPath,
      outputPath: chunkedPath,
      cacheDirectory,
      profile: 'final',
      settings,
      frameRate,
      frameCount,
      layers: changedLayers,
    });
    expect(fixedRun.rebuiltChunks).toEqual([1]);
    expect(fixedRun.reusedChunks).toEqual([0]);
  });
});
