import { mkdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';

import { CutwrightError, finding, frameToSeconds, secondsToFrame } from '@cutwright/core';
import type { Frame, Rate } from '@cutwright/core';

import { setparams } from './filters/index.js';
import { probeMedia } from './probe.js';
import { run } from './spawn.js';

/**
 * ffmpeg encode presets with frame-exact rules (task P2.04, constitution
 * C3/C4/C9): {@link encodeMedia} is the one way media code turns a
 * finished intermediate file into an encoded output. Every encode
 * passes both `-frames:v N` and a matching `-t` (the duration of N
 * frames at the caller's rate, to the microsecond) plus an explicit
 * output `-r` at that rate, so a rate conversion cannot change the
 * picture's duration (R5b P2 finding 6). The result is then probed:
 * its frame count must equal N exactly and, for video outputs, its
 * probed frame rate must equal the requested rate, or the encode
 * fails with `CR-E3101` and no file is left at the final path: ffmpeg writes
 * to a `.tmp` sibling in the target directory and the temp file is
 * renamed over the output only after verification passes.
 *
 * Preset table (task P2.04; the output extension selects the container,
 * so `delivery` needs an MP4/MOV target for `+faststart` and `alpha`
 * needs a VP9-capable target such as `.webm`):
 * - `master`: libx264 CRF 12, `yuv420p`, GOP of one second (`-g` at the
 *   frame rate, dense keyframes for re-editing); audio, when the input
 *   has any, as lossless `pcm_s16le`.
 * - `delivery`: libx264 CRF 18, high profile, BT.709 colour tags
 *   (stamped on the frames with `setparams`, because ffmpeg 8 takes
 *   colour tags from frames, not output flags), `+faststart`, AAC
 *   320 kbit/s with `-aac_coder fast` at 48 kHz stereo when audio is
 *   present.
 * - `alpha`: libvpx-vp9 CRF 20 in `yuva420p` with `-auto-alt-ref 0`
 *   (alternate-reference frames are incompatible with VP9 alpha) and
 *   `-b:v 0` so CRF governs quality; audio is dropped.
 * - `intermediate-pcm`: audio as `pcm_f32le` (the float intermediate
 *   between audio stages); video, when present, is kept at master
 *   quality (libx264 CRF 12). Audio-only inputs produce audio-only
 *   outputs verified by duration instead of a video frame count.
 *
 * All presets strip metadata (`-map_metadata -1` for global, video and
 * audio streams, plus `-map_chapters -1`): camera GPS location and
 * other source tags must never reach a deliverable. 4K inputs (width
 * at least 3840 or height at least 2160, architecture section 9) run
 * with `-threads 2` on both decode and encode.
 */

/**
 * Finding code for a frame-count mismatch (registered in
 * `@cutwright/core`; used here for every encode expectation failure so
 * callers see one code for "the encode did not produce the frames the
 * caller asked for").
 */
export const FRAME_COUNT_MISMATCH_CODE = 'CR-E3101';

/** Finding code for a filesystem failure writing the encoded output. */
const OUTPUT_WRITE_FAILED_CODE = 'CR-E4303';

/**
 * Finding code for an invalid encode option (registered in
 * `@cutwright/core`, shared with the spawn runner): {@link encodeMedia}
 * requires a memory cap, so a missing one is a caller bug caught
 * before anything is spawned (R5b P2 finding 4).
 */
const INVALID_ENCODE_OPTION_CODE = 'CR-E4305';

/** Width at or above which an input counts as 4K (task P2.04, C9). */
export const FOUR_K_WIDTH = 3840;

/** Height at or above which an input counts as 4K (task P2.04, C9). */
export const FOUR_K_HEIGHT = 2160;

/** Encoder thread count for 4K inputs (task P2.04, C9). */
const THREADS_FOR_4K = 2;

/** Decimal places of the `-t` value: ffmpeg times are microseconds. */
const DURATION_DECIMALS = 6;

/**
 * Encode preset ids (task P2.04): the picture master, the platform
 * delivery file, the VP9 alpha picture and the float-PCM intermediate.
 */
export type EncodePreset = 'master' | 'delivery' | 'alpha' | 'intermediate-pcm';

/**
 * Options for {@link encodeMedia}.
 */
export interface EncodeOptions {
  /** Source media file to encode (probed before anything is spawned). */
  inputPath: string;
  /**
   * Final output path. The encode writes a temp sibling and renames it
   * here only after the frame count verifies, so this path never holds
   * a half-written file. Its extension selects the container.
   */
  outputPath: string;
  /** Encode preset to apply. */
  preset: EncodePreset;
  /** Exact number of video frames the output must contain (at least 1). */
  frameCount: Frame;
  /** Frame rate the frame count is measured at; sets the matching `-t`. */
  frameRate: Rate;
  /** Cancels the probe and the ffmpeg run; an aborted encode creates no output. */
  signal?: AbortSignal | undefined;
  /**
   * Memory cap in megabytes forwarded to the capped process runner.
   * Required: the public encode path never runs uncapped (finding 4),
   * and the runner refuses a capped run when no cap mechanism works.
   */
  memoryMb: number;
}

/**
 * What one successful {@link encodeMedia} produced.
 */
export interface EncodeResult {
  /** Final output path, as passed in. */
  outputPath: string;
  /** Preset that was applied. */
  preset: EncodePreset;
  /** Frame count the caller demanded and the output was verified against. */
  expectedFrameCount: Frame;
  /** Frame count read back from the verified output. */
  actualFrameCount: number;
  /** Duration in seconds of the expected frames at the expected rate (the `-t` value). */
  durationSeconds: number;
  /** Frame rate the encode was measured at. */
  frameRate: Rate;
  /** `2` for 4K inputs, null when no thread limit was applied. */
  threads: number | null;
  /** The exact ffmpeg argument list that ran (temp output path, no secrets). */
  argv: readonly string[];
}

/**
 * Inputs for the pure {@link buildEncodeArgs} builder. Stream presence
 * and dimensions come from a probe of the input; {@link encodeMedia}
 * fills them from {@link probeMedia}.
 */
export interface BuildEncodeArgsOptions {
  /** Source media file path, placed after `-i`. */
  inputPath: string;
  /** Output file path (the temp path when called from {@link encodeMedia}). */
  outputPath: string;
  /** Encode preset to build arguments for. */
  preset: EncodePreset;
  /** Exact number of video frames to encode (at least 1). */
  frameCount: Frame;
  /** Frame rate the frame count is measured at; sets the matching `-t` and the GOP. */
  frameRate: Rate;
  /** Coded input width in pixels, or null when unknown or audio-only. */
  inputWidth: number | null;
  /** Coded input height in pixels, or null when unknown or audio-only. */
  inputHeight: number | null;
  /** True when the input carries a video stream. */
  hasVideo: boolean;
  /** True when the input carries an audio stream. */
  hasAudio: boolean;
}

/**
 * Builds the CR-E3101 error for every unmet encode expectation.
 *
 * @param message - One sentence naming what was expected and found.
 * @param data - Structured detail (preset, paths, expected/actual counts).
 * @returns The error to throw.
 */
function frameCountMismatchError(message: string, data: Record<string, unknown>): CutwrightError {
  return new CutwrightError(finding(FRAME_COUNT_MISMATCH_CODE, { message, data }));
}

/**
 * Builds the CR-E3101 error for a preset whose required stream kinds
 * the input does not carry.
 *
 * @param preset - Preset that cannot run on this input.
 * @param inputPath - Input file missing the required stream kind.
 * @param requirement - Plain-words requirement, for example `a video stream`.
 * @returns The error to throw.
 */
function presetStreamError(
  preset: EncodePreset,
  inputPath: string,
  requirement: string,
): CutwrightError {
  return frameCountMismatchError(
    `Preset ${preset} needs ${requirement}, but ${inputPath} has none.`,
    { preset, inputPath, requirement },
  );
}

/**
 * Tests whether dimensions count as 4K under the machine rule (C9): a
 * width of at least 3840 or a height of at least 2160 qualifies, and an
 * unknown side never disqualifies a known 4K side.
 *
 * @param width - Coded width in pixels, or null when unknown.
 * @param height - Coded height in pixels, or null when unknown.
 * @returns True when the input must run with `-threads 2`.
 */
export function isFourKInput(width: number | null, height: number | null): boolean {
  return (width !== null && width >= FOUR_K_WIDTH) || (height !== null && height >= FOUR_K_HEIGHT);
}

/**
 * Validates the expected frame count and returns its duration in
 * seconds at the expected rate: the value both the `-t` limit and the
 * result report use, so the two can never disagree. The conversion in
 * `frameToSeconds` rejects fractional frames and malformed rates with
 * CR-E1001; a zero count is an encode expectation failure (CR-E3101),
 * not a valid empty encode.
 *
 * @param preset - Preset being built, for finding data.
 * @param frameCount - Exact frames the output must contain.
 * @param frameRate - Rate the frames are measured at.
 * @returns The expected duration in seconds.
 * @throws {CutwrightError} CR-E1001 for an invalid frame or rate;
 *   CR-E3101 when the frame count is below 1.
 */
function expectedDurationSeconds(preset: EncodePreset, frameCount: Frame, frameRate: Rate): number {
  const durationSeconds = frameToSeconds(frameCount, frameRate);
  if (frameCount < 1) {
    throw frameCountMismatchError(`Encode needs at least one frame, got ${String(frameCount)}.`, {
      preset,
      expectedFrameCount: Number(frameCount),
    });
  }
  return durationSeconds;
}

/**
 * Frames per GOP for the dense-keyframe presets: one keyframe per
 * second of timeline, so NTSC rates round to the nearest whole frame.
 *
 * @param frameRate - Rate to derive the GOP length from.
 * @returns GOP length in frames, at least 1.
 */
function gopFramesForRate(frameRate: Rate): number {
  return Math.max(1, Math.round(frameRate.num / frameRate.den));
}

/**
 * Video encoder arguments for one preset.
 *
 * @param preset - Preset being built.
 * @param frameRate - Rate for the GOP length of the dense-keyframe presets.
 * @param includeVideo - False for audio-only intermediate encodes.
 * @returns Codec, pixel format, quality and colour arguments in order.
 */
function presetVideoArgs(preset: EncodePreset, frameRate: Rate, includeVideo: boolean): string[] {
  if (!includeVideo) {
    return [];
  }
  const gop = String(gopFramesForRate(frameRate));
  switch (preset) {
    case 'master':
      return ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '12', '-g', gop];
    case 'delivery':
      return [
        '-c:v',
        'libx264',
        '-profile:v',
        'high',
        '-pix_fmt',
        'yuv420p',
        '-crf',
        '18',
        '-vf',
        setparams({ colorPrimaries: 'bt709', colorTrc: 'bt709', colorspace: 'bt709', range: 'tv' }),
        '-color_primaries',
        'bt709',
        '-color_trc',
        'bt709',
        '-colorspace',
        'bt709',
        '-color_range',
        'tv',
        '-movflags',
        '+faststart',
      ];
    case 'alpha':
      return [
        '-c:v',
        'libvpx-vp9',
        '-pix_fmt',
        'yuva420p',
        '-crf',
        '20',
        '-b:v',
        '0',
        '-auto-alt-ref',
        '0',
      ];
    case 'intermediate-pcm':
      // Picture kept at master quality; the preset differs by its audio.
      return ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '12', '-g', gop];
    default: {
      const unknownPreset: never = preset;
      throw frameCountMismatchError(`Unknown encode preset: ${String(unknownPreset)}.`, {
        preset: String(unknownPreset),
      });
    }
  }
}

/**
 * Audio arguments for one preset. `alpha` always drops sound (`-an`):
 * an alpha picture carries no audio track to keep in sync.
 *
 * @param preset - Preset being built.
 * @param includeAudio - True when an audio stream is mapped.
 * @returns Audio codec arguments, or the drop flag, or nothing.
 */
function presetAudioArgs(preset: EncodePreset, includeAudio: boolean): string[] {
  if (preset === 'alpha') {
    return ['-an'];
  }
  if (!includeAudio) {
    return [];
  }
  switch (preset) {
    case 'master':
      return ['-c:a', 'pcm_s16le'];
    case 'delivery':
      return ['-c:a', 'aac', '-b:a', '320k', '-aac_coder', 'fast', '-ar', '48000', '-ac', '2'];
    case 'intermediate-pcm':
      return ['-c:a', 'pcm_f32le'];
    default: {
      const unknownPreset: never = preset;
      throw frameCountMismatchError(`Unknown encode preset: ${String(unknownPreset)}.`, {
        preset: String(unknownPreset),
      });
    }
  }
}

/**
 * Builds the full ffmpeg argument list for one encode, without the
 * `ffmpeg` executable. Pure: the same options always give the same
 * arguments, which is what the unit tests pin preset by preset.
 * Every list ends with `-frames:v N` and a matching `-t` (the
 * duration of N frames at the rate, in microseconds) plus, for video
 * outputs, `-r` at the requested rate, before the output path, and
 * strips all source metadata.
 *
 * @param options - Input, output, preset, frame expectation and probed streams.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutwrightError} CR-E3101 when the preset's required streams
 *   are absent or the frame count is below 1; CR-E1001 (from the time
 *   conversion) for a fractional frame count or malformed rate.
 */
export function buildEncodeArgs(options: BuildEncodeArgsOptions): string[] {
  const { preset, frameCount, frameRate, inputPath, outputPath } = options;
  if (preset !== 'intermediate-pcm' && !options.hasVideo) {
    throw presetStreamError(preset, inputPath, 'a video stream');
  }
  if (preset === 'intermediate-pcm' && !options.hasAudio) {
    throw presetStreamError(preset, inputPath, 'an audio stream');
  }
  const durationSeconds = expectedDurationSeconds(preset, frameCount, frameRate);
  const includeVideo = options.hasVideo;
  const includeAudio = preset !== 'alpha' && options.hasAudio;
  const threadsFor4k = isFourKInput(options.inputWidth, options.inputHeight);

  const args: string[] = ['-hide_banner', '-loglevel', 'error', '-y'];
  // Decode side of the 4K rule (C9): cap the decoder before the input.
  if (threadsFor4k) {
    args.push('-threads', String(THREADS_FOR_4K));
  }
  args.push('-i', inputPath);
  if (includeVideo) {
    args.push('-map', '0:v:0');
  }
  if (includeAudio) {
    args.push('-map', '0:a:0');
  }
  args.push(...presetVideoArgs(preset, frameRate, includeVideo));
  args.push(...presetAudioArgs(preset, includeAudio));
  args.push('-map_metadata', '-1');
  if (includeVideo) {
    args.push('-map_metadata:s:v', '-1');
  }
  if (includeAudio) {
    args.push('-map_metadata:s:a', '-1');
  }
  args.push('-map_chapters', '-1');
  args.push('-frames:v', String(frameCount), '-t', durationSeconds.toFixed(DURATION_DECIMALS));
  if (includeVideo) {
    // Pin the output rate (finding 6): without `-r` ffmpeg keeps the
    // source rate, so N frames at the requested rate would play back
    // at the source duration instead (24 frames at 24 fps requested
    // from a 30 fps source would span 0.8 s, not 1 s).
    args.push('-r', `${String(frameRate.num)}/${String(frameRate.den)}`);
  }
  // Encode side of the 4K rule (C9): cap the encoder threads too.
  if (threadsFor4k) {
    args.push('-threads', String(THREADS_FOR_4K));
  }
  args.push(outputPath);
  return args;
}

/**
 * Names the temp sibling an encode writes to: same directory (so the
 * rename stays on one filesystem), same extension (so ffmpeg infers
 * the container from the final name), marked `.tmp` and pid-stamped
 * so parallel encodes to one output cannot share a temp file.
 *
 * @param outputPath - Final output path.
 * @returns The temp path to encode into.
 */
function tempOutputPath(outputPath: string): string {
  const extension = extname(outputPath);
  const stem = basename(outputPath, extension);
  return join(dirname(outputPath), `${stem}.${String(process.pid)}.tmp${extension}`);
}

/**
 * Options carried from {@link encodeMedia} into output verification.
 */
interface VerificationInput {
  inputPath: string;
  outputPath: string;
  tempPath: string;
  preset: EncodePreset;
  expectedFrameCount: Frame;
  frameRate: Rate;
  signal?: AbortSignal | undefined;
}

/**
 * Probes the encoded temp file and returns its verified frame count.
 * Video outputs must match the expected count exactly (the probe's
 * duration-derived count is cross-checked against the header count
 * inside `probeMedia`); audio-only outputs have no video frames to
 * count, so their duration must convert back to exactly the expected
 * frame count at the expected rate.
 *
 * @param verification - Paths, preset, expectation and cancellation.
 * @returns The verified frame count.
 * @throws {CutwrightError} CR-E3101 when the count (or audio duration)
 *   does not match the expectation; whatever `probeMedia` throws when
 *   the temp file cannot be probed at all.
 */
async function verifiedFrameCount(verification: VerificationInput): Promise<number> {
  const { signal } = verification;
  const outputProbe = await probeMedia(
    verification.tempPath,
    signal === undefined ? {} : { signal },
  );
  const expected = Number(verification.expectedFrameCount);
  const data: Record<string, unknown> = {
    preset: verification.preset,
    inputPath: verification.inputPath,
    outputPath: verification.outputPath,
    expectedFrameCount: expected,
  };
  if (outputProbe.video !== null) {
    // The probed rate must be the requested rate (finding 6): frame
    // count alone cannot tell 24 frames at 24 fps (1 s) from 24
    // frames at 30 fps (0.8 s), because the probe derives its count
    // from duration times the stream's own rate.
    const expectedRate = verification.frameRate;
    const actualRate = outputProbe.frameRate;
    const rateMatches =
      actualRate !== null &&
      actualRate.num * expectedRate.den === expectedRate.num * actualRate.den;
    if (!rateMatches) {
      const actualRateText =
        actualRate === null ? 'none' : `${String(actualRate.num)}/${String(actualRate.den)}`;
      throw frameCountMismatchError(
        `Encoded frame rate mismatch for ${verification.outputPath}: expected ${String(expectedRate.num)}/${String(expectedRate.den)} fps, got ${actualRateText} fps.`,
        {
          ...data,
          expectedRate,
          actualRate,
          actualFrameCount: Number(outputProbe.durationFrames),
        },
      );
    }
    const actual = Number(outputProbe.durationFrames);
    if (actual !== expected) {
      throw frameCountMismatchError(
        `Encoded frame count mismatch for ${verification.outputPath}: expected ${String(expected)} frames, got ${String(actual)}.`,
        { ...data, actualFrameCount: actual },
      );
    }
    return actual;
  }
  const actualSeconds = outputProbe.durationSeconds;
  if (actualSeconds === null) {
    throw frameCountMismatchError(
      `Encoded output ${verification.outputPath} has no measurable duration.`,
      { ...data, actualFrameCount: 0 },
    );
  }
  const actual = Number(secondsToFrame(actualSeconds, verification.frameRate, 'nearest'));
  if (actual !== expected) {
    throw frameCountMismatchError(
      `Encoded duration mismatch for ${verification.outputPath}: expected ${String(expected)} frames, got ${String(actual)} frames worth of audio.`,
      { ...data, actualFrameCount: actual, actualDurationSeconds: actualSeconds },
    );
  }
  return actual;
}

/**
 * Encodes one media file with an exact frame count.
 *
 * The input is probed first (missing or corrupt inputs surface the
 * probe's CR-E3001/CR-E3002 naming the path, before anything is
 * spawned). ffmpeg then runs through the memory-capped runner writing
 * a temp sibling of the output; only when the probed result frame
 * count equals `frameCount` is the temp file renamed over
 * `outputPath`. Any failure (process error, abort, mismatch) removes
 * the temp file and leaves no output at the final path.
 *
 * @param options - Input, output, preset, frame expectation, cap and signal.
 * @returns The verified encode outcome, including the exact argv that ran.
 * @throws {CutwrightError} CR-E3001/CR-E3002 from probing the input;
 *   CR-E3101 when the preset cannot run on the input streams or the
 *   encoded frame count or probed frame rate differs from the
 *   request; CR-E1001 for an invalid frame count or rate; CR-E2001
 *   when no memory cap mechanism works; CR-E9101 from the process
 *   runner; CR-E4303 when the output cannot be written; CR-E4305 when
 *   no memory cap was given.
 */
export async function encodeMedia(options: EncodeOptions): Promise<EncodeResult> {
  const { inputPath, outputPath, preset, frameCount, frameRate } = options;
  // The cap is required at the type level; this guard covers JS
  // callers that omit it (R5b P2 finding 4).
  const requestedMemoryMb = options.memoryMb as unknown as number | undefined;
  if (requestedMemoryMb === undefined) {
    throw new CutwrightError(
      finding(INVALID_ENCODE_OPTION_CODE, {
        message: 'Encode requires a memory cap in megabytes.',
        hint: 'Pass memoryMb to encodeMedia, for example memoryMb: 4096.',
        data: { preset, inputPath, outputPath },
      }),
    );
  }
  const inputProbe = await probeMedia(
    inputPath,
    options.signal === undefined ? {} : { signal: options.signal },
  );
  const threads = isFourKInput(inputProbe.width, inputProbe.height) ? THREADS_FOR_4K : null;
  const tempPath = tempOutputPath(outputPath);
  const argv = buildEncodeArgs({
    inputPath,
    outputPath: tempPath,
    preset,
    frameCount,
    frameRate,
    inputWidth: inputProbe.width,
    inputHeight: inputProbe.height,
    hasVideo: inputProbe.video !== null,
    hasAudio: inputProbe.audio !== null,
  });

  try {
    await mkdir(dirname(outputPath), { recursive: true });
    await run('ffmpeg', argv, {
      memoryMb: options.memoryMb,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    const actualFrameCount = await verifiedFrameCount({
      inputPath,
      outputPath,
      tempPath,
      preset,
      expectedFrameCount: frameCount,
      frameRate,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    await rename(tempPath, outputPath);
    return {
      outputPath,
      preset,
      expectedFrameCount: frameCount,
      actualFrameCount,
      durationSeconds: frameToSeconds(frameCount, frameRate),
      frameRate,
      threads,
      argv: [...argv],
    };
  } catch (error) {
    // No half-written output survives a failure (C4): drop the temp
    // file (it may not exist if the runner never started) and rethrow.
    await rm(tempPath, { force: true }).catch(() => undefined);
    if (error instanceof CutwrightError) {
      throw error;
    }
    throw new CutwrightError(
      finding(OUTPUT_WRITE_FAILED_CODE, {
        message: `Could not write the encoded output file: ${outputPath}.`,
        hint: 'Check that the output directory exists, is writable and has enough free space.',
        location: { file: outputPath },
        data: { preset, inputPath, outputPath, tempPath },
      }),
      { cause: error },
    );
  }
}
