import { createHash } from 'node:crypto';
import { run } from '@cutwright/media';
import type { ChunkToolVersions } from '@cutwright/render';

import { ENCODE_FINAL_MEMORY_MB, encodeFinalFailure } from './encode-final-args.js';

/** Options for {@link videoFrameHashes}. */
export interface VideoFrameHashesOptions {
  /** Memory cap in megabytes for the hashing ffmpeg child. */
  memoryMb: number;
  /** Cancels the hashing ffmpeg run. */
  signal?: AbortSignal | undefined;
}

/**
 * Hashes every decoded video frame of one file, in presentation
 * order, with ffmpeg's `framemd5` muxer (one small checksum line per
 * frame on stdout, so a reel hashes without holding raw frames in
 * memory). Each MD5 line becomes the frame's SHA-256 content hash
 * (`video-frame:<index>:<md5>`), the per-layer frame hashes the
 * chunked encode keys its chunks by (task P8.13, F-97): two frames
 * with identical decoded pixels always hash alike, and any pixel
 * change moves exactly that frame's hash. The pass costs one decode
 * of the input; in exchange a fix rerun re-encodes only the chunks
 * whose ranges changed instead of the whole timeline.
 *
 * @param inputPath - Video file to hash, frame by frame.
 * @param expectedFrameCount - Exact frames the file must hold.
 * @param options - Memory cap and cancellation signal.
 * @returns One lowercase hex SHA-256 per frame, in order.
 * @throws {CutwrightError} CR-E3101 when the hashed frame count (or a
 *   truncated metre) disagrees with `expectedFrameCount`; the media
 *   runner's codes (CR-E2001, CR-E9101) when ffmpeg fails.
 */
export async function videoFrameHashes(
  inputPath: string,
  expectedFrameCount: number,
  options: VideoFrameHashesOptions,
): Promise<string[]> {
  const result = await run(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      inputPath,
      '-map',
      '0:v:0',
      '-an',
      '-f',
      'framemd5',
      '-',
    ],
    {
      memoryMb: options.memoryMb,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    },
  );
  const hashes: string[] = [];
  for (const rawLine of result.stdout.split('\n')) {
    const line = rawLine.trim();
    // Comment lines (`#format:`, `#version:`) and blanks carry no frame.
    if (line === '' || line.startsWith('#')) {
      continue;
    }
    const fields = line.split(',').map((field) => field.trim());
    const frameMd5 = fields[5];
    if (fields.length !== 6 || frameMd5 === undefined || !/^[0-9a-f]{32}$/.test(frameMd5)) {
      throw encodeFinalFailure(
        'CR-E3101',
        `Frame hash metre line for ${inputPath} did not parse: ${line}.`,
        'Re-run the chunked encode so the frame hashes are measured again.',
        { path: inputPath, reason: 'framemd5-unparsed', line },
      );
    }
    // Include the frame index so identical neighbour frames (a frozen
    // passage) still hash distinctly per position, like a layer render
    // keying its own frames in order.
    hashes.push(
      createHash('sha256')
        .update(`video-frame:${String(hashes.length)}:${frameMd5}`)
        .digest('hex'),
    );
  }
  if (result.stdoutTruncated || hashes.length !== expectedFrameCount) {
    throw encodeFinalFailure(
      'CR-E3101',
      `Frame hash count mismatch for ${inputPath}: expected ${String(expectedFrameCount)} frames, got ${String(hashes.length)}.`,
      'Re-run the chunked encode so the frame hashes are measured again.',
      {
        path: inputPath,
        reason: 'frame-hash-count',
        expectedFrameCount,
        actualFrameCount: hashes.length,
      },
    );
  }
  return hashes;
}

/**
 * Reads the tool versions a chunk key must fold in (task P8.13): the
 * ffmpeg banner line plus the `x264 core` build line a one-frame
 * libx264 encode prints, so an encoder upgrade never reuses chunks
 * encoded by the previous build (F-04). The probe frames ride the
 * same capped runner as every other ffmpeg child.
 *
 * @param signal - Cancellation signal for both probe runs.
 * @returns The ffmpeg and x264 version strings for chunk keys.
 * @throws {CutwrightError} The media runner's codes when a probe fails.
 */
export async function chunkToolVersions(signal: AbortSignal): Promise<ChunkToolVersions> {
  const versionRun = await run('ffmpeg', ['-version'], {
    memoryMb: ENCODE_FINAL_MEMORY_MB,
    signal,
  });
  const ffmpegLine = versionRun.stdout.split('\n')[0]?.trim() ?? '';
  const probeRun = await run(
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
    { memoryMb: ENCODE_FINAL_MEMORY_MB, signal },
  );
  const x264Line = /x264 core \d+ r\d+/.exec(probeRun.stderrTail.join('\n'))?.[0];
  return {
    ffmpeg: ffmpegLine === '' ? 'ffmpeg (version unreadable)' : ffmpegLine,
    // A build that prints no x264 core line still keys on its ffmpeg
    // banner; the fallback keeps the key stable, never silently shared
    // with a different ffmpeg build.
    x264: x264Line ?? ffmpegLine,
  };
}
