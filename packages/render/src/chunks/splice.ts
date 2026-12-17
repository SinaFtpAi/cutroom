import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { CutwrightError, finding, frameToSeconds, toFrame } from '@cutwright/core';
import type { Rate } from '@cutwright/core';
import { probeMedia, run } from '@cutwright/media';

import { ChunkCache } from './cache.js';
import { buildChunkEncodeArgs, seamFramesForChunks } from './encode.js';
import type { ChunkEncodeSettings } from './encode.js';
import { malformedTimelineError } from './errors.js';
import { chunkCacheKey } from './key.js';
import type { ChunkToolVersions } from './key.js';
import { planRenderChunks } from './plan.js';
import type { ChunkRange } from './plan.js';

/**
 * Final assembly for the chunked render (task P8.13, F-97): chunks are
 * joined by the ffmpeg concat demuxer with `-c copy`, and the mixed
 * audio is encoded once in that same pass and muxed. Joining encoded
 * AAC pieces would click, so only the picture is chunked.
 *
 * Every ffmpeg process runs through the media runner, so it carries a
 * memory cap, an already-aborted check and a SIGTERM-to-SIGKILL
 * escalation (constitution C9, architecture section 9).
 */

/** Finding code for a run interrupted by its abort signal. */
const CHUNK_ABORTED_CODE = 'CR-E4306';

/** Finding code for a file operation around chunks and splice. */
const CHUNK_FILE_FAILED_CODE = 'CR-E4303';

/** Finding code for a probed output that does not match the timeline. */
const CHUNK_MISMATCH_CODE = 'CR-E3101';

/**
 * Seconds a stream duration may differ from the timeline before it
 * counts as a mismatch: half a frame at the slowest supported rate.
 */
const DURATION_TOLERANCE_SECONDS = 0.05;

/** Options for {@link buildConcatList}. */
export interface BuildConcatListOptions {
  /** Chunk files in timeline order. */
  chunkPaths: readonly string[];
}

/**
 * Builds one ffconcat list body for the concat demuxer. Paths are
 * single-quoted with the ffconcat escape (`'\''`), so a workspace path
 * holding a quote still parses as one file entry.
 *
 * @param options - Chunk files in timeline order.
 * @returns The ffconcat list text.
 * @throws {CutwrightError} CR-E4102 when no chunk path is given.
 */
export function buildConcatList(options: BuildConcatListOptions): string {
  if (options.chunkPaths.length === 0) {
    throw malformedTimelineError('The chunk concat list needs at least one chunk.', {
      chunkCount: 0,
    });
  }
  const lines = ['ffconcat version 1.0'];
  for (const chunkPath of options.chunkPaths) {
    lines.push(`file '${chunkPath.replaceAll("'", "'\\''")}'`);
  }
  return `${lines.join('\n')}\n`;
}

/** Options for {@link buildSpliceArgs}. */
export interface BuildSpliceArgsOptions {
  /** ffconcat list of video-only chunks in timeline order. */
  listPath: string;
  /** Mixed audio file encoded once and muxed into the final. */
  audioPath: string;
  /** Final output path (a temp path when the caller renames it). */
  outputPath: string;
  /** Exact timeline duration in seconds the output must cover. */
  durationSeconds: number;
}

/**
 * Builds the ffmpeg arguments that join chunks by stream copy and mux
 * the mixed audio encoded once. The picture is never re-encoded, the
 * audio is AAC 320 kbit/s at 48 kHz stereo (the delivery audio shape),
 * and `+faststart` puts the MP4 index first for streaming.
 *
 * The audio is padded with silence and the output is cut at the exact
 * timeline duration. A short or late-ending mix therefore cannot
 * truncate the copied picture the way `-shortest` would; the output
 * verification then reports a real mismatch instead.
 *
 * @param options - Concat list, audio, output and timeline duration.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutwrightError} CR-E4102 when the duration is not positive.
 */
export function buildSpliceArgs(options: BuildSpliceArgsOptions): string[] {
  if (!Number.isFinite(options.durationSeconds) || options.durationSeconds <= 0) {
    throw malformedTimelineError(
      `The splice needs a positive timeline duration; got ${String(options.durationSeconds)}.`,
      { durationSeconds: options.durationSeconds },
    );
  }
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    options.listPath,
    '-i',
    options.audioPath,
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
    '-aac_coder',
    'fast',
    '-ar',
    '48000',
    '-ac',
    '2',
    // Silence pads a short mix up to the timeline length; `-t` bounds
    // both streams at the same exact duration the picture encodes.
    '-af',
    'apad',
    '-t',
    options.durationSeconds.toFixed(6),
    '-movflags',
    '+faststart',
    '-map_metadata',
    '-1',
    '-map_metadata:s:v',
    '-1',
    '-map_metadata:s:a',
    '-1',
    '-map_chapters',
    '-1',
    options.outputPath,
  ];
}

/**
 * What one chunked render rebuilt and reused.
 */
export interface ChunkedRenderReport {
  /** Final spliced output path. */
  outputPath: string;
  /** Every planned chunk with its key and whether it came from cache. */
  chunks: (ChunkRange & { key: string; reused: boolean })[];
  /** Chunk indexes encoded in this run, in timeline order. */
  rebuiltChunks: number[];
  /** Chunk indexes served from cache, in timeline order. */
  reusedChunks: number[];
  /** Frames the seam tests compare against a whole render. */
  seamFrames: number[];
}

/** Options for {@link renderChunked}. */
export interface RenderChunkedOptions {
  /** Fully composited source intermediate to slice into chunks. */
  sourcePath: string;
  /** Mixed audio, encoded once during the splice. */
  audioPath: string;
  /** Final output path. */
  outputPath: string;
  /** The workspace's `.cutwright/cache` directory. */
  cacheDirectory: string;
  /** Render profile id that names the chunk cache folder. */
  profile: string;
  /** Profile encoder settings. */
  settings: ChunkEncodeSettings;
  /** Timeline frame rate. */
  frameRate: Rate;
  /** Total timeline frames to render. */
  frameCount: number;
  /** Cut frames the planner may snap chunk starts to. */
  cutFrames?: readonly number[];
  /** Per-layer, whole-timeline frame content hashes keying each chunk. */
  layers: Readonly<Record<string, readonly string[]>>;
  /** Versions of the tools that encode the chunks; part of every key. */
  tools: ChunkToolVersions;
  /**
   * Memory cap in megabytes for every ffmpeg child. Required, because
   * an uncapped encode can take the whole machine down (C9).
   */
  memoryMb: number;
  /** Target chunk length in seconds; defaults to 2 s. */
  targetSeconds?: number;
  /** Cut snap window in seconds; defaults to 0.5 s. */
  snapSeconds?: number;
  /** Cancels the encodes and the splice. */
  signal?: AbortSignal;
  /** Test seam: runs one ffmpeg argument list instead of spawning. */
  execute?: ((argv: readonly string[], signal?: AbortSignal) => Promise<void>) | undefined;
  /** Test seam: checks the spliced output instead of probing it. */
  verify?:
    | ((outputPath: string, frameCount: number, durationSeconds: number) => Promise<void>)
    | undefined;
}

/**
 * Tests whether a signal has aborted, through a helper so the check
 * cannot be narrowed stale by an earlier guard in the same function.
 *
 * @param signal - Caller cancellation signal, when given.
 * @returns True when the signal is present and aborted.
 */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Builds the CR-E4306 error for a render stopped by its signal.
 *
 * @param stage - What the render was doing when it stopped.
 * @param data - Structured detail for the finding.
 * @returns The error to throw.
 */
function abortedError(stage: string, data: Record<string, unknown>): CutwrightError {
  return new CutwrightError(
    finding(CHUNK_ABORTED_CODE, {
      message: `The chunked render was interrupted while it ${stage}.`,
      hint: 'Run the render again; finished chunks are reused from the cache.',
      data,
    }),
  );
}

/**
 * Runs ffmpeg through the media runner under the render's memory cap.
 *
 * @param argv - ffmpeg arguments (no executable).
 * @param memoryMb - Memory cap in megabytes.
 * @param signal - Optional cancellation signal.
 * @throws {CutwrightError} CR-E4306 when the run was aborted, else the
 *   media runner's own code (CR-E2001 for a failed process, CR-E9101
 *   for a cap kill).
 */
async function runFfmpeg(
  argv: readonly string[],
  memoryMb: number,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await run('ffmpeg', argv, {
      memoryMb,
      ...(signal === undefined ? {} : { signal }),
    });
  } catch (error) {
    if (isAborted(signal)) {
      throw abortedError('ran ffmpeg', { argv: [...argv], memoryMb });
    }
    throw error;
  }
}

/**
 * Verifies the spliced output against the timeline: the video frame
 * count and both stream durations must match what the chunks encode.
 *
 * @param outputPath - Final output to probe.
 * @param frameCount - Expected timeline frames.
 * @param durationSeconds - Expected timeline duration.
 * @throws {CutwrightError} CR-E3101 when the frame count, video duration
 *   or audio duration does not match.
 */
async function verifySplicedOutput(
  outputPath: string,
  frameCount: number,
  durationSeconds: number,
): Promise<void> {
  const probe = await probeMedia(outputPath);
  const video = probe.video;
  if (video === null) {
    throw new CutwrightError(
      finding(CHUNK_MISMATCH_CODE, {
        message: `Spliced output ${outputPath} has no video stream.`,
        hint: 'Re-encode the chunks, then splice again.',
        location: { file: outputPath },
        data: { outputPath },
      }),
    );
  }
  const actualFrames = Number(video.durationFrames);
  if (actualFrames !== frameCount) {
    throw new CutwrightError(
      finding(CHUNK_MISMATCH_CODE, {
        message: `Encoded frame count mismatch for ${outputPath}: expected ${String(frameCount)}, got ${String(actualFrames)}.`,
        hint: 'Re-encode the chunks with the exact frame count the timeline expects.',
        location: { file: outputPath },
        data: { outputPath, expectedFrames: frameCount, actualFrames },
      }),
    );
  }
  const videoSeconds = video.durationSeconds ?? probe.durationSeconds;
  if (
    videoSeconds === null ||
    Math.abs(videoSeconds - durationSeconds) > DURATION_TOLERANCE_SECONDS
  ) {
    throw new CutwrightError(
      finding(CHUNK_MISMATCH_CODE, {
        message: `Spliced video duration mismatch for ${outputPath}: expected ${durationSeconds.toFixed(3)} s, got ${String(videoSeconds)} s.`,
        hint: 'Check the source intermediate and the chunk frame ranges, then run again.',
        location: { file: outputPath },
        data: { outputPath, expectedSeconds: durationSeconds, actualSeconds: videoSeconds },
      }),
    );
  }
  const audioSeconds = probe.audio?.durationSeconds ?? null;
  if (probe.audio === null || audioSeconds === null) {
    throw new CutwrightError(
      finding(CHUNK_MISMATCH_CODE, {
        message: `Spliced output ${outputPath} has no measurable audio stream.`,
        hint: 'Encode the mixed audio before the splice, then run again.',
        location: { file: outputPath },
        data: { outputPath },
      }),
    );
  }
  if (Math.abs(audioSeconds - durationSeconds) > DURATION_TOLERANCE_SECONDS) {
    throw new CutwrightError(
      finding(CHUNK_MISMATCH_CODE, {
        message: `Spliced audio duration mismatch for ${outputPath}: expected ${durationSeconds.toFixed(3)} s, got ${audioSeconds.toFixed(3)} s.`,
        hint: 'Check that the mixed audio covers the whole timeline, then run again.',
        location: { file: outputPath },
        data: { outputPath, expectedSeconds: durationSeconds, actualSeconds: audioSeconds },
      }),
    );
  }
}

/**
 * Writes the concat list beside the output and removes it afterwards.
 *
 * @param outputPath - Final output the list is used to build.
 * @param content - List text.
 * @returns The list path.
 */
async function writeConcatList(outputPath: string, content: string): Promise<string> {
  const listPath = join(
    dirname(outputPath),
    `.chunks-${String(process.pid)}-${randomUUID()}.ffconcat`,
  );
  try {
    await writeFile(listPath, content, 'utf8');
  } catch (error) {
    throw new CutwrightError(
      finding(CHUNK_FILE_FAILED_CODE, {
        message: `Could not write the chunk concat list: ${listPath}.`,
        hint: 'Check that the output directory exists, is writable and has free space.',
        location: { file: listPath },
        data: { listPath },
      }),
      { cause: error },
    );
  }
  return listPath;
}

/**
 * Renders a timeline in cached closed-GOP chunks and splices the final:
 * plans chunks, reuses cache hits, encodes misses, joins the picture by
 * stream copy, muxes the once-encoded audio and verifies the result.
 *
 * @param options - Source, audio, output, cache, profile, hashes, tools
 *   and memory cap.
 * @returns The final path and which chunks were rebuilt or reused.
 * @throws {CutwrightError} CR-E4102 when a planner or key input is
 *   malformed; CR-E4306 when the signal aborts; CR-E2001 when ffmpeg
 *   fails; CR-E3101 when the spliced output does not match; CR-E4303
 *   when the output or concat list cannot be written.
 */
export async function renderChunked(options: RenderChunkedOptions): Promise<ChunkedRenderReport> {
  if (!Number.isFinite(options.memoryMb) || options.memoryMb <= 0) {
    throw malformedTimelineError(
      `The chunked render needs a positive memory cap; got ${String(options.memoryMb)}.`,
      { memoryMb: options.memoryMb },
    );
  }
  if (isAborted(options.signal)) {
    throw abortedError('started', { outputPath: options.outputPath });
  }
  const chunks = planRenderChunks({
    frameCount: options.frameCount,
    frameRate: options.frameRate,
    ...(options.cutFrames === undefined ? {} : { cutFrames: options.cutFrames }),
    ...(options.targetSeconds === undefined ? {} : { targetSeconds: options.targetSeconds }),
    ...(options.snapSeconds === undefined ? {} : { snapSeconds: options.snapSeconds }),
  });
  const cache = new ChunkCache(options.cacheDirectory);
  await cache.prepare(options.profile);
  const execute =
    options.execute ??
    ((argv: readonly string[], signal?: AbortSignal) => runFfmpeg(argv, options.memoryMb, signal));
  const verify = options.verify ?? verifySplicedOutput;
  const chunkPaths: string[] = [];
  const reportChunks: ChunkedRenderReport['chunks'] = [];
  const rebuiltChunks: number[] = [];
  const reusedChunks: number[] = [];

  try {
    for (const range of chunks) {
      const key = chunkCacheKey({
        profile: options.profile,
        range,
        encode: options.settings,
        frameRate: options.frameRate,
        layers: options.layers,
        tools: options.tools,
      });
      const cachedPath = await cache.lookup(options.profile, key);
      if (cachedPath !== null) {
        chunkPaths.push(cachedPath);
        reportChunks.push({ ...range, key, reused: true });
        reusedChunks.push(range.index);
        continue;
      }
      const stagingPath = cache.stagingPath(options.profile, key);
      try {
        await execute(
          buildChunkEncodeArgs({
            inputPath: options.sourcePath,
            outputPath: stagingPath,
            range,
            frameRate: options.frameRate,
            settings: options.settings,
          }),
          options.signal,
        );
      } catch (error) {
        await cache.discard(stagingPath);
        throw error;
      }
      chunkPaths.push(await cache.commit(options.profile, key, stagingPath));
      reportChunks.push({ ...range, key, reused: false });
      rebuiltChunks.push(range.index);
    }

    await mkdir(dirname(options.outputPath), { recursive: true });
    const listPath = await writeConcatList(options.outputPath, buildConcatList({ chunkPaths }));
    const tempOutputPath = join(
      dirname(options.outputPath),
      `.splice-${String(process.pid)}-${randomUUID()}.mp4`,
    );
    const durationSeconds = frameToSeconds(toFrame(options.frameCount), options.frameRate);
    try {
      await execute(
        buildSpliceArgs({
          listPath,
          audioPath: options.audioPath,
          outputPath: tempOutputPath,
          durationSeconds,
        }),
        options.signal,
      );
      await verify(tempOutputPath, options.frameCount, durationSeconds);
      await rename(tempOutputPath, options.outputPath);
    } catch (error) {
      await rm(tempOutputPath, { force: true }).catch(() => undefined);
      throw error;
    } finally {
      await rm(listPath, { force: true }).catch(() => undefined);
    }
  } catch (error) {
    if (error instanceof CutwrightError) {
      throw error;
    }
    if (isAborted(options.signal)) {
      throw abortedError('assembled the output', { outputPath: options.outputPath });
    }
    throw new CutwrightError(
      finding(CHUNK_FILE_FAILED_CODE, {
        message: `Could not assemble the chunked render at ${options.outputPath}.`,
        hint: 'Check that the output directory exists, is writable and has free space.',
        location: { file: options.outputPath },
        data: { outputPath: options.outputPath },
      }),
      { cause: error },
    );
  }

  return {
    outputPath: options.outputPath,
    chunks: reportChunks,
    rebuiltChunks,
    reusedChunks,
    seamFrames: seamFramesForChunks(chunks, options.frameCount),
  };
}
