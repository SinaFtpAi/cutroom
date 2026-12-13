import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { CutroomError, finding } from '../../../core/src/index.js';

import { ChunkCache } from './cache.js';
import { buildChunkEncodeArgs, seamFramesForChunks } from './encode.js';
import type { ChunkEncodeSettings } from './encode.js';
import { chunkCacheKey } from './key.js';
import { planRenderChunks } from './plan.js';
import type { ChunkFrameRate, ChunkRange } from './plan.js';

/**
 * Final assembly for the chunked render (task P8.13, F-97): chunks are
 * joined by the ffmpeg concat demuxer with `-c copy`, and the mixed
 * audio is encoded once in that same pass and muxed. Joining encoded
 * AAC pieces would click, so only the picture is chunked.
 */

/** Finding code for a chunk encode or splice failure (encode range). */
const CHUNK_ENCODE_FAILED_CODE = 'CR-E3101';

/** Finding code for a file operation around chunks and splice. */
const CHUNK_FILE_FAILED_CODE = 'CR-E4303';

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
 * @throws {RangeError} When no chunk path is given.
 */
export function buildConcatList(options: BuildConcatListOptions): string {
  if (options.chunkPaths.length === 0) {
    throw new RangeError('The chunk concat list needs at least one chunk.');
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
}

/**
 * Builds the ffmpeg arguments that join chunks by stream copy and mux
 * the mixed audio encoded once. The picture is never re-encoded, the
 * audio is AAC 320 kbit/s at 48 kHz stereo (the delivery audio shape),
 * and `+faststart` puts the MP4 index first for streaming.
 *
 * @param options - Concat list, audio and output paths.
 * @returns ffmpeg arguments in spawn order.
 */
export function buildSpliceArgs(options: BuildSpliceArgsOptions): string[] {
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
    '-shortest',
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
  /** The workspace's `.cutroom/cache` directory. */
  cacheDirectory: string;
  /** Render profile id that names the chunk cache folder. */
  profile: string;
  /** Profile encoder settings. */
  settings: ChunkEncodeSettings;
  /** Timeline frame rate. */
  frameRate: ChunkFrameRate;
  /** Total timeline frames to render. */
  frameCount: number;
  /** Cut frames the planner may snap chunk starts to. */
  cutFrames?: readonly number[];
  /** Per-layer, whole-timeline frame content hashes keying each chunk. */
  layers: Readonly<Record<string, readonly string[]>>;
  /** Target chunk length in seconds; defaults to 2 s. */
  targetSeconds?: number;
  /** Cut snap window in seconds; defaults to 0.5 s. */
  snapSeconds?: number;
  /** Cancels the encodes and the splice. */
  signal?: AbortSignal;
  /** Test seam: runs one ffmpeg argument list instead of spawning. */
  execute?: ((argv: readonly string[], signal?: AbortSignal) => Promise<void>) | undefined;
}

/**
 * Runs ffmpeg with captured stderr and rejects on a non-zero exit.
 *
 * @param argv - ffmpeg arguments (no executable).
 * @param signal - Optional cancellation signal.
 * @throws {CutroomError} CR-E3101 when ffmpeg fails or is aborted,
 *   carrying the last stderr lines in the message.
 */
async function runFfmpeg(argv: readonly string[], signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolveRun, rejectRun) => {
    const child = spawn('ffmpeg', argv, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (text: string) => {
      stderr = `${stderr}${text}`.slice(-4000);
    });
    const abortListener = (): void => {
      child.kill('SIGTERM');
    };
    signal?.addEventListener('abort', abortListener, { once: true });
    child.on('error', (error) => {
      signal?.removeEventListener('abort', abortListener);
      rejectRun(
        new CutroomError(
          finding(CHUNK_ENCODE_FAILED_CODE, {
            message: `Could not start ffmpeg for the chunked render: ${error.message}.`,
            hint: 'Install ffmpeg and check that it is on PATH, then run again.',
            data: { argv: [...argv] },
          }),
          { cause: error },
        ),
      );
    });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', abortListener);
      if (signal?.aborted === true) {
        rejectRun(
          new CutroomError(
            finding(CHUNK_ENCODE_FAILED_CODE, {
              message: 'The chunked render was interrupted.',
              hint: 'Run the render again; finished chunks are reused from the cache.',
              data: { argv: [...argv] },
            }),
          ),
        );
        return;
      }
      if (code !== 0) {
        rejectRun(
          new CutroomError(
            finding(CHUNK_ENCODE_FAILED_CODE, {
              message: `ffmpeg failed for the chunked render (exit ${String(code)}): ${stderr.trim().split('\n').slice(-3).join(' ')}`,
              hint: 'Read the ffmpeg message and fix the input or encode settings, then run again.',
              data: { argv: [...argv], exitCode: code },
            }),
          ),
        );
        return;
      }
      resolveRun();
    });
  });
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
    throw new CutroomError(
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
 * stream copy and muxes the once-encoded audio.
 *
 * @param options - Source, audio, output, cache, profile, hashes and
 *   optional test runner.
 * @returns The final path and which chunks were rebuilt or reused.
 * @throws {RangeError} When a planner or key input is malformed.
 * @throws {CutroomError} CR-E3101 when an encode or splice fails;
 *   CR-E4303 when the output or concat list cannot be written.
 */
export async function renderChunked(options: RenderChunkedOptions): Promise<ChunkedRenderReport> {
  const chunks = planRenderChunks({
    frameCount: options.frameCount,
    frameRate: options.frameRate,
    ...(options.cutFrames === undefined ? {} : { cutFrames: options.cutFrames }),
    ...(options.targetSeconds === undefined ? {} : { targetSeconds: options.targetSeconds }),
    ...(options.snapSeconds === undefined ? {} : { snapSeconds: options.snapSeconds }),
  });
  const cache = new ChunkCache(options.cacheDirectory);
  await cache.prepare(options.profile);
  const execute = options.execute ?? runFfmpeg;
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
    try {
      await execute(
        buildSpliceArgs({
          listPath,
          audioPath: options.audioPath,
          outputPath: tempOutputPath,
        }),
        options.signal,
      );
      await rename(tempOutputPath, options.outputPath);
    } catch (error) {
      await rm(tempOutputPath, { force: true }).catch(() => undefined);
      throw error;
    } finally {
      await rm(listPath, { force: true }).catch(() => undefined);
    }
  } catch (error) {
    if (error instanceof CutroomError) {
      throw error;
    }
    throw new CutroomError(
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
