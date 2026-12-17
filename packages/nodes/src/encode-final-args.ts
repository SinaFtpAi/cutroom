import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { CutwrightError, finding, frameToSeconds } from '@cutwright/core';
import type { Frame, Rate } from '@cutwright/core';
import { subtitles as subtitlesFilter } from '@cutwright/media';
import type { MediaProbe } from '@cutwright/media';
import { z } from 'zod';
import { DURATION_DECIMALS } from './internal/media-helpers.js';

/**
 * Memory cap for one final encode run, in megabytes: one 4K decode
 * (constitution C9, held via `decoders4k: 1`) plus the delivery encode
 * must fit inside it.
 */
export const ENCODE_FINAL_MEMORY_MB = 2048;

/**
 * Version of this node kind; bumped when its output can change, and
 * part of every cache key and of each produced asset's provenance.
 */
export const ENCODE_FINAL_NODE_VERSION = '4' as const;

/**
 * x264 CRF of the caption burn-in intermediate: the delivery encode
 * re-encodes this file at CRF 18, so the burn step stays near-lossless
 * at the level the punch and overlay intermediates use.
 */
export const CAPTION_BURN_VIDEO_CRF = 12;

/** A rational frame rate at a params boundary, as the compiler emits it. */
export const RateSchema = z.strictObject({
  num: z.number().int().positive(),
  den: z.number().int().positive(),
});

/**
 * Params of the `encode-final` node kind. `profile` names one of the
 * delivery profiles this node implements (task P3.08 review, finding
 * 6; `youtube` added by task P14.01 for the base YouTube preset):
 * every base profile currently shares the media `delivery` encode,
 * so any other value is refused at parse time instead of silently
 * encoding the delivery preset anyway. `width` and `height` are the
 * story profile size the compiler emits from the preset format; they
 * travel as a pair, and when both are given the input picture must
 * already match them (framing belongs to punch, not to the final
 * encode). `captionsEngine` names the preset caption engine; `libass`
 * additionally requires `fontsDir` here and the ASS script as the
 * `captionsAss` graph input (finding 7). The optional chunked fields
 * (task P8.13) turn on the render package's chunked encode: `chunked`
 * with its persistent `chunkCacheDir`, and the profile quality knobs
 * `chunkCrf` (default 18, the delivery CRF) and `chunkPreset`
 * (default `medium`, the delivery encode's x264 preset).
 */
export const EncodeFinalParamsSchema = z
  .strictObject({
    profile: z.enum(['story', 'reel', 'youtube']).default('story'),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    rate: RateSchema.optional(),
    captionsEngine: z.enum(['libass', 'hyperframes', 'none']).default('none'),
    fontsDir: z.string().min(1).optional(),
    chunked: z.boolean().optional(),
    chunkCacheDir: z.string().min(1).optional(),
    chunkCrf: z.number().int().min(0).max(51).optional(),
    chunkPreset: z.string().min(1).optional(),
  })
  .refine((params) => (params.width === undefined) === (params.height === undefined), {
    error:
      'Final encode profile size needs both width and height, or neither; pass both together or omit both.',
    path: ['width'],
  })
  .refine((params) => params.captionsEngine !== 'libass' || params.fontsDir !== undefined, {
    error:
      'libass caption burn-in needs fontsDir; pass the fonts directory holding the caption fonts (assets/fonts).',
    path: ['fontsDir'],
  })
  .refine((params) => params.chunked !== true || params.chunkCacheDir !== undefined, {
    error:
      'Chunked final encode needs chunkCacheDir; pass the workspace cache directory that holds the reusable render chunks.',
    path: ['chunkCacheDir'],
  });

/**
 * Parsed params of the `encode-final` node kind.
 */
export type EncodeFinalParams = z.infer<typeof EncodeFinalParamsSchema>;

/**
 * Options for {@link buildCaptionBurnArgs}.
 */
export interface BuildCaptionBurnArgsOptions {
  /** Source media file to burn captions into (probed before spawning). */
  inputPath: string;
  /** Output file path (the temp path when called from the node). */
  outputPath: string;
  /** ASS script path: the `captionsAss` input asset path in `execute`. */
  assPath: string;
  /** Parsed encode-final params carrying the fonts dir. */
  params: EncodeFinalParams;
  /** Exact number of frames the output must contain (the input count). */
  frameCount: Frame;
  /** Timeline frame rate; sets the matching `-t` value. */
  frameRate: Rate;
  /** True when the input carries an audio stream to copy through. */
  hasAudio: boolean;
}

/**
 * Builds a registered error for one encode-final failure.
 *
 * @param code - Registered finding code, such as `CR-E3003`.
 * @param message - One sentence naming what went wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @returns The error to throw.
 */
export function encodeFinalFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutwrightError {
  return new CutwrightError(finding(code, { message, hint, data }));
}

/**
 * Builds ffmpeg arguments for the libass caption burn-in intermediate,
 * without the `ffmpeg` executable. Pure: the same options always give
 * the same arguments. The ASS script is burnt with the `subtitles`
 * filter and its `fontsdir`, the picture is encoded near-losslessly,
 * the source audio is copied untouched for the delivery encode, and
 * both `-frames:v N` and the matching `-t` bound the output exactly.
 *
 * @param options - Input, output, params and probed streams.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutwrightError} CR-E3003 when the ASS path or fonts directory
 *   is missing or empty, or the frame rate is invalid (from the filter
 *   builder); CR-E3101 for a zero frame count.
 */
export function buildCaptionBurnArgs(options: BuildCaptionBurnArgsOptions): string[] {
  const { params } = options;
  // The cross-field rule is re-checked here because the builder is
  // also called directly by tests and future compiler code, bypassing
  // the zod boundary that `execute` normally parses through.
  if (options.assPath === '') {
    throw encodeFinalFailure(
      'CR-E3003',
      'Caption burn-in needs the ASS script path, but none was given.',
      'Wire the libass script the captions step produced to the captionsAss input.',
      { field: 'assPath', captionsEngine: params.captionsEngine },
    );
  }
  if (params.fontsDir === undefined || params.fontsDir === '') {
    throw encodeFinalFailure(
      'CR-E3003',
      'Caption burn-in needs the fonts directory, but none was given.',
      'Pass fontsDir naming the folder holding the caption fonts (assets/fonts).',
      { field: 'fontsDir', captionsEngine: params.captionsEngine },
    );
  }
  if (options.frameCount < 1) {
    throw encodeFinalFailure(
      'CR-E3101',
      `Caption burn-in needs at least one frame, got ${String(options.frameCount)}.`,
      'Probe the input again so the burn-in frame count is the input frame count.',
      { expectedFrameCount: Number(options.frameCount) },
    );
  }
  const burnFilter = subtitlesFilter({ filename: options.assPath, fontsDir: params.fontsDir });
  const durationSeconds = frameToSeconds(options.frameCount, options.frameRate);
  const args: string[] = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    options.inputPath,
    '-vf',
    burnFilter,
    '-map',
    '0:v:0',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-crf',
    String(CAPTION_BURN_VIDEO_CRF),
    '-preset',
    'veryfast',
  ];
  if (options.hasAudio) {
    args.push('-map', '0:a:0', '-c:a', 'copy');
  } else {
    args.push('-an');
  }
  args.push('-map_metadata', '-1', '-map_metadata:s:v', '-1');
  if (options.hasAudio) {
    args.push('-map_metadata:s:a', '-1');
  }
  args.push(
    '-map_chapters',
    '-1',
    '-frames:v',
    String(options.frameCount),
    '-t',
    durationSeconds.toFixed(DURATION_DECIMALS),
    options.outputPath,
  );
  return args;
}

/**
 * Options for {@link assertEncodeFinalOutput}.
 */
export interface AssertEncodeFinalOutputOptions {
  /** Output path named in a failure (the temp path the node wrote). */
  outputPath: string;
  /** Source file that was encoded, named in a failure. */
  sourcePath: string;
  /** Exact frame count the output must contain (the input count). */
  expectedFrameCount: number;
  /** Story profile width the output must have, when the params give one. */
  expectedWidth?: number | undefined;
  /** Story profile height the output must have, when the params give one. */
  expectedHeight?: number | undefined;
  /** True when the input carried audio the delivery encode must keep as AAC. */
  hasAudio: boolean;
  /** Probe result of the finished encode-final file. */
  outputProbe: MediaProbe;
}

/**
 * Asserts a finished encode-final output holds the exact frame count,
 * is H.264 at the profile size (when one was given) and carries AAC
 * audio (when the input had audio), throwing CR-E3101 on any mismatch.
 * Exported as the test seam for the post-encode guard `execute` runs
 * before the output is renamed into place: a normal encode cannot
 * disagree, so tests drive this guard directly.
 *
 * @param options - Output, source, expectations and the probed output.
 * @throws {CutwrightError} CR-E3101 when frames, codec, size or audio disagree.
 */
export function assertEncodeFinalOutput(options: AssertEncodeFinalOutputOptions): void {
  const actualFrames = Number(options.outputProbe.durationFrames);
  if (actualFrames !== options.expectedFrameCount) {
    throw encodeFinalFailure(
      'CR-E3101',
      `Final encode frame count mismatch for ${options.outputPath}: expected ${String(options.expectedFrameCount)} frames, got ${String(actualFrames)}.`,
      'Re-run the final encode so it is encoded again with the exact input frame count.',
      {
        outputPath: options.outputPath,
        sourcePath: options.sourcePath,
        expectedFrameCount: options.expectedFrameCount,
        actualFrameCount: actualFrames,
      },
    );
  }
  const widthMatches =
    options.expectedWidth === undefined || options.outputProbe.width === options.expectedWidth;
  const heightMatches =
    options.expectedHeight === undefined || options.outputProbe.height === options.expectedHeight;
  if (options.outputProbe.video?.codecName !== 'h264' || !widthMatches || !heightMatches) {
    throw encodeFinalFailure(
      'CR-E3101',
      `Final encode size or codec mismatch for ${options.outputPath}: expected h264 at ${String(options.expectedWidth)}x${String(options.expectedHeight)}, got ${String(options.outputProbe.video?.codecName)} at ${String(options.outputProbe.width)}x${String(options.outputProbe.height)}.`,
      'Re-run the final encode so it is encoded again at the story profile size.',
      {
        outputPath: options.outputPath,
        sourcePath: options.sourcePath,
        expectedWidth: options.expectedWidth ?? null,
        expectedHeight: options.expectedHeight ?? null,
        actualWidth: options.outputProbe.width,
        actualHeight: options.outputProbe.height,
        actualCodec: options.outputProbe.video?.codecName ?? null,
      },
    );
  }
  if (options.hasAudio && options.outputProbe.audio?.codecName !== 'aac') {
    throw encodeFinalFailure(
      'CR-E3101',
      `Final encode audio mismatch for ${options.outputPath}: expected AAC audio, got ${String(options.outputProbe.audio?.codecName)}.`,
      'Re-run the final encode so the delivery audio is encoded as AAC again.',
      {
        outputPath: options.outputPath,
        sourcePath: options.sourcePath,
        actualAudioCodec: options.outputProbe.audio?.codecName ?? null,
      },
    );
  }
}

/** Font file extensions libass can resolve from the fonts directory. */
export const FONT_FILE_PATTERN = /\.(ttf|otf|ttc|woff2?)$/i;

/**
 * Lists the font files of a fonts directory in sorted order, or an
 * empty list when the folder cannot be read: the files libass can
 * resolve from it, hashed into the cache key by the executor.
 *
 * @param fontsDir - Folder the burn resolves caption fonts from.
 * @returns Sorted absolute font file paths.
 */
export function fontFilesInDir(fontsDir: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(fontsDir);
  } catch {
    return [];
  }
  return entries
    .filter((entry) => FONT_FILE_PATTERN.test(entry))
    .sort()
    .map((entry) => join(fontsDir, entry));
}

/**
 * Lists the font files a libass burn resolves from `fontsDir` for
 * the cache key (finding 9): every font file in the directory, in
 * sorted order, so changing any bundled font content invalidates a
 * stale captioned encode (C3). Pure over the params shape apart
 * from the directory listing; non-libass params list nothing.
 *
 * @param params - Unparsed node params, as the executor holds them.
 * @returns Font file paths to hash, sorted.
 */
export function encodeFinalParamFilePaths(params: unknown): string[] {
  if (typeof params !== 'object' || params === null) {
    return [];
  }
  const record = params as { captionsEngine?: unknown; fontsDir?: unknown };
  if (record.captionsEngine !== 'libass') {
    return [];
  }
  if (typeof record.fontsDir !== 'string' || record.fontsDir === '') {
    return [];
  }
  return fontFilesInDir(record.fontsDir);
}
