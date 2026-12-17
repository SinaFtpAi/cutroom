import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildChunkEncodeArgs, seamFramesForChunks } from '../../src/chunks/encode.js';
import { planRenderChunks } from '../../src/chunks/plan.js';
import { renderChunked } from '../../src/chunks/splice.js';

/**
 * Whole-versus-chunked parity for the synthetic reel (task P8.13, F-97):
 * the same 3 s source encoded whole and in 2 s closed-GOP chunks must
 * hold the same frame count and presentation times, decode without an
 * error, and every seam neighbour must stay within PSNR 50 dB of the
 * whole render. A one-word caption change may rebuild only the chunks
 * that overlap the changed caption frames.
 *
 * The baseline is one independent single-pass ffmpeg encode with its
 * own literal arguments, so a bug shared with the chunk argument
 * builders cannot cancel itself out. Every test writes its own output
 * and cache directory, so no test depends on another test's files.
 *
 * The test drives real ffmpeg on a small synthetic pattern, so it runs
 * on CPU in a few seconds under the package's memory cap.
 */

/** Scratch directory for this suite's media and cache. */
let scratchDirectory = '';
/** Source intermediate every render slices. */
let sourcePath = '';
/** Mixed audio muxed into both finals. */
let audioPath = '';
/** 30 fps rational rate. */
const frameRate = { num: 30, den: 1 } as const;
/** Synthetic reel length: 3 s at 30 fps. */
const frameCount = 90;
/** Memory cap every chunked ffmpeg child runs under. */
const memoryMb = 2048;
/** Tool versions every chunk key folds in. */
const tools = { ffmpeg: '6.1.1', x264: 'core 164 r3107' } as const;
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
 * Creates one test's own output and cache directories.
 *
 * @param label - Directory name unique to the test.
 * @returns The directory path.
 */
function isolatedDirectory(label: string): string {
  const directory = join(scratchDirectory, label);
  mkdirSync(directory, { recursive: true });
  return directory;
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
 * Encodes the whole source in one single-pass ffmpeg command, then
 * muxes the audio with a second literal command. The arguments are
 * written out here on purpose: the baseline must not share a builder
 * with the chunked path it is compared against.
 *
 * @param outputPath - Final whole render path.
 */
function renderWholeBaseline(outputPath: string): void {
  const wholeVideoPath = join(isolatedDirectory('baseline-assets'), 'whole-video.mp4');
  runMediaTool('ffmpeg', [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    sourcePath,
    '-map',
    '0:v:0',
    '-an',
    '-vf',
    // Match the delivery color metadata so PSNR compares the same sample space.
    'scale=360:640:flags=lanczos,setsar=1,' +
      'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '8',
    '-pix_fmt',
    'yuv420p',
    '-g',
    '90',
    '-sc_threshold',
    '0',
    '-frames:v',
    '90',
    '-r',
    '30/1',
    '-fps_mode',
    'cfr',
    wholeVideoPath,
  ]);
  runMediaTool('ffmpeg', [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    wholeVideoPath,
    '-i',
    audioPath,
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
    '3',
    '-movflags',
    '+faststart',
    outputPath,
  ]);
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

/**
 * Renders one chunked output with the shared source, audio and layers.
 *
 * @param directory - Isolated directory this render owns.
 * @param layerHashes - Per-layer frame hashes for the render.
 * @returns The report and the output path.
 */
async function renderInto(
  directory: string,
  layerHashes: Readonly<Record<string, readonly string[]>>,
): Promise<{ outputPath: string; rebuiltChunks: number[]; reusedChunks: number[] }> {
  const outputPath = join(directory, 'chunked.mp4');
  const report = await renderChunked({
    sourcePath,
    audioPath,
    outputPath,
    cacheDirectory: join(directory, 'cache'),
    profile: 'final',
    settings,
    frameRate,
    frameCount,
    layers: layerHashes,
    tools,
    memoryMb,
  });
  return {
    outputPath,
    rebuiltChunks: report.rebuiltChunks,
    reusedChunks: report.reusedChunks,
  };
}

beforeAll(() => {
  scratchDirectory = mkdtempSync(join(tmpdir(), 'cutwright-chunks-'));
  sourcePath = join(scratchDirectory, 'reel-source.mp4');
  audioPath = join(scratchDirectory, 'mix.wav');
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
});

afterAll(() => {
  if (scratchDirectory !== '') {
    rmSync(scratchDirectory, { recursive: true, force: true });
  }
});

describe('renderChunked parity', () => {
  /** Caption layer hashes for the unchanged reel. */
  const layers = {
    captions: Array.from({ length: frameCount }, (_unused, frame) => captionFrameHash(frame)),
  };

  it('builds two planned seams for a 3 s reel', () => {
    expect(planRenderChunks({ frameCount, frameRate }).map((chunk) => chunk.startFrame)).toEqual([
      0, 60,
    ]);
  });

  it('keeps the whole render frame count and presentation times', async () => {
    const wholePath = join(isolatedDirectory('parity'), 'whole.mp4');
    renderWholeBaseline(wholePath);
    const { outputPath, rebuiltChunks, reusedChunks } = await renderInto(
      isolatedDirectory('parity-chunked'),
      layers,
    );
    expect(rebuiltChunks).toEqual([0, 1]);
    expect(reusedChunks).toEqual([]);

    expect(probeFrameCount(outputPath)).toBe(probeFrameCount(wholePath));
    expect(probeFrameCount(outputPath)).toBe(frameCount);
    const chunkedTimes = probePresentationTimes(outputPath);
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
      runMediaTool('ffmpeg', ['-v', 'error', '-i', outputPath, '-f', 'null', '-']),
    ).not.toThrow();
  });

  it('keeps every seam neighbour within PSNR 50 dB of the whole render', async () => {
    const wholePath = join(isolatedDirectory('seam'), 'whole.mp4');
    renderWholeBaseline(wholePath);
    const { outputPath } = await renderInto(isolatedDirectory('seam-chunked'), layers);
    const chunks = planRenderChunks({ frameCount, frameRate });
    const seams = seamFramesForChunks(chunks, frameCount);
    expect(seams).toEqual([59, 60, 61]);
    const values = seamPsnr(outputPath, wholePath, seams);
    expect(values).toHaveLength(seams.length);
    for (const value of values) {
      expect(value).toBeGreaterThanOrEqual(50);
    }
  });

  it('rebuilds only the chunk overlapped by a one-word caption change', async () => {
    const directory = isolatedDirectory('caption-fix');
    const firstRun = await renderInto(directory, layers);
    expect(firstRun.rebuiltChunks).toEqual([0, 1]);
    expect(firstRun.reusedChunks).toEqual([]);

    // Frame 70 is inside the second chunk (60-90); chunk 0 keeps its key.
    const changedLayers = {
      captions: Array.from({ length: frameCount }, (_unused, frame) =>
        frame === 70
          ? createHash('sha256').update('caption-fixed').digest('hex')
          : captionFrameHash(frame),
      ),
    };
    const fixedRun = await renderInto(directory, changedLayers);
    expect(fixedRun.rebuiltChunks).toEqual([1]);
    expect(fixedRun.reusedChunks).toEqual([0]);
  });

  it('reports a short source as CR-E3101, not as a process failure', async () => {
    // Finding 8: the final frame count is probed and a mismatch is a
    // count error. A 3 s source asked for 4 s must fail verification.
    const directory = isolatedDirectory('short-source');
    await expect(
      renderChunked({
        sourcePath,
        audioPath,
        outputPath: join(directory, 'short.mp4'),
        cacheDirectory: join(directory, 'cache'),
        profile: 'final',
        settings,
        frameRate,
        frameCount: 120,
        targetSeconds: 5,
        layers: {
          captions: Array.from({ length: 120 }, (_unused, frame) => captionFrameHash(frame)),
        },
        tools,
        memoryMb,
      }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E3101' } });
  });

  it('splits a 3 s source chunked with the chunk encoder arguments', () => {
    // The chunk builder still frames the exact chunk it plans; the
    // independent baseline above is what proves parity.
    const argv = buildChunkEncodeArgs({
      inputPath: sourcePath,
      outputPath: join(scratchDirectory, 'unused-chunk.mp4'),
      range: { index: 1, startFrame: 60, endFrame: 90 },
      frameRate,
      settings,
    });
    expect(argv[argv.indexOf('-frames:v') + 1]).toBe('30');
  });
});
