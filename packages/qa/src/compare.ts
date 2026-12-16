import { existsSync } from 'node:fs';

import { CutroomError, finding } from '@cutroom/core';
import { run } from '@cutroom/media';
import { z } from 'zod';

/**
 * Frame comparison (task P6.07): the TypeScript port of Studio's
 * `system/studio/tools/compare_frames.py` plus the PSNR still check the
 * golden suites use. Videos are compared at zero offset on their first
 * video stream: format metadata must match exactly, every frame is
 * hashed from its native decoded pixels (no pixel-format conversion),
 * and presentation timestamps are compared as exact rational seconds.
 * PSNR compares two same-size images with FFmpeg's `psnr` filter for
 * browser-path goldens (PSNR floor 45 dB per `plan/testing.md` section
 * 3).
 *
 * FFprobe and FFmpeg run as separate capped programs through
 * `@cutroom/media`'s `run` (C6, C9), with only local protocols open.
 * Every comparison failure becomes a registered `CR-E3002` finding
 * (or `CR-E3001` for a missing file), never a raw process error.
 *
 * File-size reason (quality section 1): the probe schema, rational time
 * arithmetic, framehash reader, PSNR helper and finding builders share
 * one comparison vocabulary and stay in this one task-named module.
 */

/** Protocols FFprobe and FFmpeg may open; network protocols stay shut. */
const LOCAL_PROTOCOLS = 'file,pipe';

/** Memory cap for one comparison child process, in megabytes (C9). */
export const COMPARE_MEMORY_MB = 1024;

/** Canonical identity display matrix ffprobe reports for unrotated video. */
const IDENTITY_DISPLAY_MATRIX = '65536,0,0;0,65536,0;0,0,1073741824';

/**
 * Exact rational time in canonical form: the denominator is always
 * positive and the fraction is reduced, so two equal PTS values always
 * format to the same string.
 */
export interface ExactFraction {
  /** Numerator in bigint so large PTS ticks never lose precision. */
  num: bigint;
  /** Positive denominator. */
  den: bigint;
}

/**
 * Video stream format metadata compared before any frame is decoded.
 * Unset colour and presentation fields are normalised to the same words
 * the Python tool uses, so equivalent streams compare equal.
 */
export interface VideoFormat {
  /** Coded picture width in pixels. */
  width: number;
  /** Coded picture height in pixels. */
  height: number;
  /** Native pixel format, such as `yuv420p`. */
  pixelFormat: string;
  /** Sample aspect ratio, such as `1:1`. */
  sampleAspectRatio: string;
  /** Colour range tag, such as `tv` or `unknown`. */
  colorRange: string;
  /** Colour matrix tag, such as `bt709` or `unknown`. */
  colorSpace: string;
  /** Transfer characteristic tag, such as `bt709` or `unknown`. */
  colorTransfer: string;
  /** Colour primaries tag, such as `bt709` or `unknown`. */
  colorPrimaries: string;
  /** Field order tag, such as `progressive` or `unknown`. */
  fieldOrder: string;
  /** Display rotation normalised to 0 through 360 degrees. */
  rotation: number;
  /** Canonical display matrix text, or `identity`. */
  displayMatrix: string;
}

/** One decoded frame's presentation time and native-pixel digest. */
export interface ComparedFrameRecord {
  /** Zero-based decoded frame index in the file. */
  index: number;
  /** Presentation timestamp as a canonical rational seconds string. */
  pts: string;
  /** Presentation timestamp in seconds. */
  ptsSeconds: number;
  /** SHA-256 digest of the frame's native pixels. */
  digest: string;
}

/** Probe result for one comparison input. */
export interface VideoComparisonProbe {
  /** Format metadata the two files must share. */
  format: VideoFormat;
  /** Stream end time (`start_time + duration`), or null when unknown. */
  streamEnd: ExactFraction | null;
}

/** One compared frame pair in {@link VideoCompareResult.frames}. */
export interface ComparedFramePair {
  /** Zero-based frame index in the file, offset by `startFrame`. */
  index: number;
  /** Baseline presentation timestamp in canonical rational seconds. */
  baselinePts: string;
  /** Candidate presentation timestamp in canonical rational seconds. */
  candidatePts: string;
  /** Baseline PTS in seconds. */
  baselinePtsSeconds: number;
  /** Candidate PTS in seconds. */
  candidatePtsSeconds: number;
  /** Whether the native pixel digests are equal. */
  pixelsMatch: boolean;
  /** Whether the exact presentation timestamps are equal. */
  ptsMatch: boolean;
  /** Baseline native-pixel SHA-256 digest. */
  baselineDigest: string;
  /** Candidate native-pixel SHA-256 digest. */
  candidateDigest: string;
}

/** Result of comparing two videos over one decoded frame range. */
export interface VideoCompareResult {
  /** True when every requested frame matches in pixels and PTS. */
  ok: boolean;
  /** Zero-based first compared frame. */
  startFrame: number;
  /** Number of frames requested and compared. */
  frameCount: number;
  /** Baseline format metadata. */
  baselineFormat: VideoFormat;
  /** Candidate format metadata. */
  candidateFormat: VideoFormat;
  /** Per-frame comparison rows in frame order. */
  frames: ComparedFramePair[];
  /** Number of frames with a pixel or PTS difference. */
  mismatches: number;
  /** Final-frame hold report for each side, as the Python tool prints it. */
  finalFrameHold: { baseline: string; candidate: string };
}

/** Rectangular crop in source pixels. */
export interface CompareCrop {
  /** Left edge in pixels. */
  x: number;
  /** Top edge in pixels. */
  y: number;
  /** Crop width in pixels. */
  width: number;
  /** Crop height in pixels. */
  height: number;
}

/** Options passed to one injected comparison command. */
export interface CompareCommandOptions {
  /** Aborts the child process when fired. */
  signal?: AbortSignal | undefined;
  /** Memory cap in megabytes applied to the child. */
  memoryMb: number;
}

/** Output captured from one injected comparison command. */
export interface CompareCommandOutput {
  /** Standard output text. */
  stdout: string;
  /** Standard error text. */
  stderr: string;
}

/** Runs one complete comparison command and resolves with its output. */
export type CompareCommandRunner = (
  command: string,
  args: readonly string[],
  options: CompareCommandOptions,
) => Promise<CompareCommandOutput>;

/** Shared options for comparison entry points. */
export interface CompareRunOptions {
  /** Cancels spawned FFprobe/FFmpeg children. */
  signal?: AbortSignal | undefined;
  /** Memory cap in megabytes; defaults to {@link COMPARE_MEMORY_MB}. */
  memoryMb?: number | undefined;
  /** Injected command runner for tests; the capped media runner by default. */
  runner?: CompareCommandRunner | undefined;
}

/** Options for {@link compareVideoFrames}. */
export interface CompareVideoFramesOptions extends CompareRunOptions {
  /** Baseline video file. */
  baselinePath: string;
  /** Candidate video file. */
  candidatePath: string;
  /** Zero-based first decoded frame; defaults to 0. */
  startFrame?: number | undefined;
  /** Number of decoded frames to compare, at least 1. */
  frames: number;
  /** Optional crop applied identically to both inputs. */
  crop?: CompareCrop | undefined;
}

/** Options for {@link compareImages}. */
export interface CompareImagesOptions extends CompareRunOptions {
  /** Baseline still or video file. */
  baselinePath: string;
  /** Candidate still or video file. */
  candidatePath: string;
  /** Lowest passing average PSNR in decibels. */
  minPsnrDb: number;
}

/** Result of a PSNR comparison. */
export interface ImageCompareResult {
  /** True when `psnrDb >= minPsnrDb`. */
  ok: boolean;
  /** Average PSNR in decibels, `Infinity` for identical pictures. */
  psnrDb: number;
  /** Threshold the comparison was judged against. */
  minPsnrDb: number;
  /** Baseline path as given. */
  baselinePath: string;
  /** Candidate path as given. */
  candidatePath: string;
}

/** One numeric ffprobe field: numbers or numeric strings. */
const NumericFieldSchema = z.union([z.number(), z.string()]);

/** One `side_data_list` entry read for rotation and display matrix. */
const SideDataSchema = z.object({
  rotation: NumericFieldSchema.optional(),
  displaymatrix: z.string().optional(),
});

/** The subset of one ffprobe stream the format comparison reads. */
const ProbeStreamSchema = z.object({
  width: NumericFieldSchema.optional(),
  height: NumericFieldSchema.optional(),
  pix_fmt: z.string().optional(),
  sample_aspect_ratio: z.string().optional(),
  color_range: z.string().optional(),
  color_space: z.string().optional(),
  color_transfer: z.string().optional(),
  color_primaries: z.string().optional(),
  field_order: z.string().optional(),
  start_time: NumericFieldSchema.optional(),
  duration: NumericFieldSchema.optional(),
  nb_frames: NumericFieldSchema.optional(),
  tags: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
  side_data_list: z.array(SideDataSchema).optional(),
});

/** Boundary schema for one comparison ffprobe document. */
const ProbePayloadSchema = z.object({
  streams: z.array(ProbeStreamSchema),
  format: z
    .object({
      duration: NumericFieldSchema.optional(),
      start_time: NumericFieldSchema.optional(),
    })
    .optional(),
});

/** Boundary schema for ffprobe's pixel-format descriptor list. */
const PixelFormatsPayloadSchema = z.object({
  pixel_formats: z.array(
    z.object({
      name: z.string().optional(),
      log2_chroma_w: NumericFieldSchema.optional(),
      log2_chroma_h: NumericFieldSchema.optional(),
    }),
  ),
});

type ProbePayloadStream = z.infer<typeof ProbeStreamSchema>;

/**
 * Builds one registered comparison error.
 *
 * @param code - Registered finding code, `CR-E3001` or `CR-E3002`.
 * @param message - One sentence naming what failed.
 * @param hint - One sentence naming the exact fix.
 * @param data - Machine-readable context for tooling.
 * @param cause - Underlying error, when wrapping a process failure.
 * @returns The error to throw.
 */
function compareFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
  cause?: unknown,
): CutroomError {
  const built = finding(code, { message, hint, data });
  return cause === undefined ? new CutroomError(built) : new CutroomError(built, { cause });
}

/**
 * Finds the greatest common divisor of two positive bigints.
 *
 * @param left - First value.
 * @param right - Second value.
 * @returns Their greatest common divisor.
 */
function bigintGcd(left: bigint, right: bigint): bigint {
  let a = left < 0n ? -left : left;
  let b = right < 0n ? -right : right;
  while (b !== 0n) {
    const remainder = a % b;
    a = b;
    b = remainder;
  }
  return a === 0n ? 1n : a;
}

/**
 * Normalises a rational so the denominator is positive and reduced.
 *
 * @param num - Numerator.
 * @param den - Denominator, non-zero.
 * @returns The canonical fraction.
 */
function normaliseFraction(num: bigint, den: bigint): ExactFraction {
  if (den === 0n) {
    throw new Error('rational denominator must not be zero');
  }
  const sign = den < 0n ? -1n : 1n;
  const signedNum = num * sign;
  const signedDen = den * sign;
  const divisor = bigintGcd(signedNum, signedDen);
  return { num: signedNum / divisor, den: signedDen / divisor };
}

/**
 * Parses one ffprobe duration/start time or frame time base into an exact
 * fraction. Handles integers, decimals (the shape ffprobe reports) and
 * `n/d` ratios (the shape framehash time bases use).
 *
 * @param rawText - Text value from ffprobe or framehash.
 * @returns The exact fraction, or null when the text is missing or unusable.
 */
function parseFractionText(rawText: string): ExactFraction | null {
  const text = rawText.trim();
  if (text === '' || text === 'N/A') {
    return null;
  }
  const slashIndex = text.indexOf('/');
  if (slashIndex !== -1) {
    const numeratorText = text.slice(0, slashIndex).trim();
    const denominatorText = text.slice(slashIndex + 1).trim();
    if (!/^[+-]?\d+$/.test(numeratorText) || !/^[+-]?\d+$/.test(denominatorText)) {
      return null;
    }
    const denominator = BigInt(denominatorText);
    if (denominator === 0n) {
      return null;
    }
    return normaliseFraction(BigInt(numeratorText), denominator);
  }
  const decimalMatch = /^([+-])?(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (decimalMatch === null) {
    return null;
  }
  const sign = decimalMatch[1] === '-' ? -1n : 1n;
  const integerDigits = decimalMatch[2] ?? '';
  const fractionDigits = decimalMatch[3] ?? '';
  if (integerDigits === '' && fractionDigits === '') {
    return null;
  }
  const exponent = decimalMatch[4] === undefined ? 0 : Number(decimalMatch[4]);
  if (!Number.isInteger(exponent)) {
    return null;
  }
  const combined = BigInt(`${integerDigits || '0'}${fractionDigits}` || '0');
  // A decimal with f digits is combined / 10^f; a positive exponent
  // multiplies the numerator and a negative one grows the denominator.
  const scale = fractionDigits.length - exponent;
  const numerator = sign * combined;
  if (scale >= 0) {
    return normaliseFraction(numerator, 10n ** BigInt(scale));
  }
  return normaliseFraction(numerator * 10n ** BigInt(-scale), 1n);
}

/**
 * Multiplies an integer PTS tick count by its frame time base.
 *
 * @param ticks - Integer PTS field from the framehash muxer.
 * @param timeBase - Framehash time base such as `1/30`.
 * @returns The exact PTS fraction in seconds.
 */
function ptsFromTicks(ticks: bigint, timeBase: ExactFraction): ExactFraction {
  return normaliseFraction(ticks * timeBase.num, timeBase.den);
}

/**
 * Formats an exact fraction the way Python's `Fraction` string does:
 * a reduced ratio, or a plain integer when the denominator is 1.
 *
 * @param value - Exact fraction to format.
 * @returns Canonical seconds string.
 */
function formatFraction(value: ExactFraction): string {
  return value.den === 1n
    ? value.num.toString()
    : `${value.num.toString()}/${value.den.toString()}`;
}

/**
 * Converts an exact fraction to a floating-point seconds value for
 * human-facing JSON fields.
 *
 * @param value - Exact fraction.
 * @returns Seconds as a number.
 */
function fractionToSeconds(value: ExactFraction): number {
  return Number(value.num) / Number(value.den);
}

/**
 * Adds two exact fractions.
 *
 * @param left - First addend.
 * @param right - Second addend.
 * @returns Their exact sum.
 */
function addFractions(left: ExactFraction, right: ExactFraction): ExactFraction {
  return normaliseFraction(left.num * right.den + right.num * left.den, left.den * right.den);
}

/**
 * Subtracts `right` from `left`.
 *
 * @param left - Minuend.
 * @param right - Subtrahend.
 * @returns Their exact difference.
 */
function subtractFractions(left: ExactFraction, right: ExactFraction): ExactFraction {
  return normaliseFraction(left.num * right.den - right.num * left.den, left.den * right.den);
}

/**
 * Runs one comparison child through the injected runner, translating a
 * non-OOM failure into `CR-E3002` naming the command and affected input.
 *
 * @param runner - Command runner to invoke.
 * @param command - Executable name.
 * @param args - Arguments without the executable.
 * @param options - Memory cap, signal and input path for messages.
 * @returns Captured stdout and stderr.
 * @throws {CutroomError} CR-E3002 on process failure; CR-E9101 stays
 *   untouched because a memory-cap kill keeps its own finding.
 */
async function runCompareCommand(
  runner: CompareCommandRunner,
  command: string,
  args: readonly string[],
  options: CompareCommandOptions & { inputPath: string },
): Promise<CompareCommandOutput> {
  try {
    return await runner(command, args, {
      memoryMb: options.memoryMb,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    if (error instanceof CutroomError && error.finding.code === 'CR-E9101') {
      throw error;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw compareFailure(
      'CR-E3002',
      `${command} failed for ${options.inputPath}: ${detail}`,
      'Check that the file is readable media and that ffmpeg and ffprobe are installed, then try again.',
      { command, path: options.inputPath },
      error,
    );
  }
}

/**
 * The default command runner: the capped media runner from
 * `@cutroom/media`, keeping stdout and the bounded stderr tail.
 *
 * @param command - Executable name.
 * @param args - Arguments without the executable.
 * @param options - Memory cap and cancellation signal.
 * @returns Captured stdout and stderr text.
 */
const defaultCompareRunner: CompareCommandRunner = async (command, args, options) => {
  const result = await run(command, args, {
    memoryMb: options.memoryMb,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  return { stdout: result.stdout, stderr: result.stderrTail.join('\n') };
};

/**
 * Extracts the normalised display rotation from stream side data, with
 * the legacy `rotate` tag as fallback.
 *
 * @param stream - Parsed ffprobe stream.
 * @returns Rotation in degrees, 0 when none is stored.
 */
function extractRotation(stream: ProbePayloadStream): number {
  for (const entry of stream.side_data_list ?? []) {
    if (entry.rotation !== undefined) {
      const rotation = Number(entry.rotation);
      if (Number.isFinite(rotation)) {
        return ((rotation % 360) + 360) % 360;
      }
      break;
    }
  }
  const tagRotation = stream.tags?.rotate;
  if (tagRotation !== undefined) {
    const rotation = Number(tagRotation);
    if (Number.isFinite(rotation)) {
      return ((rotation % 360) + 360) % 360;
    }
  }
  return 0;
}

/**
 * Parses and canonicalises the 3x3 display matrix from stream side data,
 * matching the Python tool's `identity` normalisation.
 *
 * @param stream - Parsed ffprobe stream.
 * @returns Canonical matrix text, or `identity`.
 */
function extractDisplayMatrix(stream: ProbePayloadStream): string {
  for (const entry of stream.side_data_list ?? []) {
    const rawMatrix = entry.displaymatrix;
    if (typeof rawMatrix !== 'string') {
      continue;
    }
    const rows: [number, number, number][] = [];
    let valid = true;
    for (const rawLine of rawMatrix.split(/\r?\n/)) {
      const stripped = rawLine.trim();
      if (stripped === '') {
        continue;
      }
      const colonIndex = stripped.indexOf(':');
      const valuesPart = colonIndex === -1 ? stripped : stripped.slice(colonIndex + 1);
      const tokens = valuesPart
        .trim()
        .split(/\s+/)
        .filter((token) => token !== '');
      if (tokens.length !== 3) {
        valid = false;
        break;
      }
      const rowValues = tokens.map((token) => Number(token));
      if (rowValues.some((value) => !Number.isInteger(value))) {
        valid = false;
        break;
      }
      rows.push([rowValues[0] ?? 0, rowValues[1] ?? 0, rowValues[2] ?? 0]);
    }
    if (valid && rows.length === 3) {
      const canonical = rows.map((row) => row.join(',')).join(';');
      return canonical === IDENTITY_DISPLAY_MATRIX ? 'identity' : canonical;
    }
  }
  return 'identity';
}

/**
 * Parses stream end time from `start_time + duration`, falling back to
 * the container duration only when the stream starts at zero.
 *
 * @param stream - Parsed ffprobe stream.
 * @param container - Parsed ffprobe container format block.
 * @returns Stream end as an exact fraction, or null when unknown.
 */
function parseStreamEnd(
  stream: ProbePayloadStream,
  container: z.infer<typeof ProbePayloadSchema>['format'],
): ExactFraction | null {
  const rawStart = stream.start_time;
  const startTime =
    rawStart === undefined ? { num: 0n, den: 1n } : parseFractionText(String(rawStart));
  if (startTime === null) {
    return null;
  }
  if (stream.duration !== undefined) {
    const duration = parseFractionText(String(stream.duration));
    if (duration !== null && duration.num > 0n) {
      return addFractions(startTime, duration);
    }
  }
  const rawContainerDuration = container?.duration;
  if (rawContainerDuration !== undefined && startTime.num === 0n && startTime.den === 1n) {
    const duration = parseFractionText(String(rawContainerDuration));
    if (duration !== null && duration.num > 0n) {
      return duration;
    }
  }
  return null;
}

/**
 * Probes one video's format metadata and stream end time, ignoring
 * attached cover art by selecting `V:0` (as the Python tool does).
 * Runs past 50 lines because command building, JSON validation and
 * field normalisation share one boundary flow, as in the Python tool.
 *
 * @param filePath - Local video file.
 * @param options - Runner, memory cap and signal.
 * @returns The format and stream end time.
 * @throws {CutroomError} CR-E3001 when the file is missing; CR-E3002
 *   when ffprobe fails or the document is not a usable video stream.
 */
export async function probeVideoComparison(
  filePath: string,
  options: CompareRunOptions = {},
): Promise<VideoComparisonProbe> {
  if (!existsSync(filePath)) {
    throw compareFailure(
      'CR-E3001',
      `Video file not found: ${filePath}.`,
      'Check the path and that the media file exists, then try again.',
      { path: filePath },
    );
  }
  const runner = options.runner ?? defaultCompareRunner;
  const memoryMb = options.memoryMb ?? COMPARE_MEMORY_MB;
  const args = [
    '-v',
    'error',
    '-protocol_whitelist',
    LOCAL_PROTOCOLS,
    '-select_streams',
    'V:0',
    '-show_entries',
    'format=duration,start_time:stream=width,height,pix_fmt,sample_aspect_ratio,color_range,color_space,color_transfer,color_primaries,field_order,start_time,duration,nb_frames,tags:stream_side_data=displaymatrix,rotation',
    '-of',
    'json',
    filePath,
  ];
  const output = await runCompareCommand(runner, 'ffprobe', args, {
    memoryMb,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    inputPath: filePath,
  });
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(output.stdout) as unknown;
  } catch (error) {
    throw compareFailure(
      'CR-E3002',
      `ffprobe did not return JSON for ${filePath}.`,
      'Check that the file is a complete video file, then try again.',
      { path: filePath },
      error,
    );
  }
  const parsed = ProbePayloadSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw compareFailure(
      'CR-E3002',
      `Unexpected ffprobe JSON for ${filePath}.`,
      'Check that the file is a complete video file, then try again.',
      { path: filePath },
    );
  }
  const stream = parsed.data.streams[0];
  if (stream === undefined) {
    throw compareFailure(
      'CR-E3002',
      `No video stream in ${filePath}.`,
      'Choose a file with a video stream, then try again.',
      { path: filePath },
    );
  }
  const width = stream.width === undefined ? NaN : Number(stream.width);
  const height = stream.height === undefined ? NaN : Number(stream.height);
  if (
    stream.pix_fmt === undefined ||
    stream.pix_fmt === '' ||
    !Number.isInteger(width) ||
    width < 1 ||
    !Number.isInteger(height) ||
    height < 1
  ) {
    throw compareFailure(
      'CR-E3002',
      `Unknown native video format in ${filePath}.`,
      'Check that the file is a complete video file, then try again.',
      { path: filePath },
    );
  }
  let sampleAspectRatio = stream.sample_aspect_ratio ?? '1:1';
  if (sampleAspectRatio === '' || sampleAspectRatio === '0:1') {
    sampleAspectRatio = '1:1';
  }
  const format: VideoFormat = {
    width,
    height,
    pixelFormat: stream.pix_fmt,
    sampleAspectRatio,
    colorRange: stream.color_range ?? 'unknown',
    colorSpace: stream.color_space ?? 'unknown',
    colorTransfer: stream.color_transfer ?? 'unknown',
    colorPrimaries: stream.color_primaries ?? 'unknown',
    fieldOrder: stream.field_order ?? 'unknown',
    rotation: extractRotation(stream),
    displayMatrix: extractDisplayMatrix(stream),
  };
  return { format, streamEnd: parseStreamEnd(stream, parsed.data.format) };
}

/**
 * Lists every format field that differs between two probed videos in the
 * Python tool's field order.
 *
 * @param baseline - Baseline format.
 * @param candidate - Candidate format.
 * @returns One description per differing field.
 */
function formatDifferences(baseline: VideoFormat, candidate: VideoFormat): string[] {
  const fields: (keyof VideoFormat)[] = [
    'width',
    'height',
    'pixelFormat',
    'sampleAspectRatio',
    'colorRange',
    'colorSpace',
    'colorTransfer',
    'colorPrimaries',
    'fieldOrder',
    'rotation',
    'displayMatrix',
  ];
  const differences: string[] = [];
  for (const field of fields) {
    if (baseline[field] !== candidate[field]) {
      differences.push(
        `${field}: baseline=${JSON.stringify(baseline[field])} vs candidate=${JSON.stringify(candidate[field])}`,
      );
    }
  }
  return differences;
}

/**
 * Reads the chroma sample spacing of one pixel format from ffprobe's
 * pixel-format descriptors, so a crop never crosses a chroma block.
 *
 * @param pixelFormat - Native pixel format, such as `yuv420p`.
 * @param runner - Command runner.
 * @param options - Memory cap and signal.
 * @returns Horizontal and vertical chroma block sizes in pixels.
 */
async function chromaGrid(
  pixelFormat: string,
  runner: CompareCommandRunner,
  options: CompareCommandOptions & { inputPath: string },
): Promise<{ horizontal: number; vertical: number }> {
  const args = [
    '-v',
    'error',
    '-show_pixel_formats',
    '-show_entries',
    'pixel_format=name,log2_chroma_w,log2_chroma_h',
    '-of',
    'json',
  ];
  const output = await runCompareCommand(runner, 'ffprobe', args, options);
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(output.stdout) as unknown;
  } catch (error) {
    throw compareFailure(
      'CR-E3002',
      `ffprobe did not return pixel format information for ${options.inputPath}.`,
      'Check that ffprobe is installed and working, then try again.',
      { path: options.inputPath, pixelFormat },
      error,
    );
  }
  const parsed = PixelFormatsPayloadSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw compareFailure(
      'CR-E3002',
      `Unexpected pixel format information from ffprobe for ${options.inputPath}.`,
      'Check that ffprobe is installed and working, then try again.',
      { path: options.inputPath, pixelFormat },
    );
  }
  const layout = parsed.data.pixel_formats.find((entry) => entry.name === pixelFormat);
  if (layout === undefined) {
    throw compareFailure(
      'CR-E3002',
      `No crop alignment information for pixel format ${pixelFormat}.`,
      'Compare files in a standard pixel format such as yuv420p or yuv444p.',
      { path: options.inputPath, pixelFormat },
    );
  }
  return {
    horizontal: 1 << Number(layout.log2_chroma_w ?? 0),
    vertical: 1 << Number(layout.log2_chroma_h ?? 0),
  };
}

/**
 * Builds the decode trim and optional crop filter, enforcing crop bounds
 * and chroma-block alignment exactly as `compare_frames.py` does.
 *
 * @param startFrame - Zero-based first decoded frame.
 * @param crop - Optional crop rectangle.
 * @param video - Format metadata of the source.
 * @param runner - Command runner for the pixel-format probe.
 * @param options - Memory cap, signal and input path for errors.
 * @returns Comma-joined FFmpeg video filter chain.
 */
async function frameFilter(
  startFrame: number,
  crop: CompareCrop | undefined,
  video: VideoFormat,
  runner: CompareCommandRunner,
  options: CompareCommandOptions & { inputPath: string },
): Promise<string> {
  const filters = [`trim=start_frame=${String(startFrame)}`];
  if (crop !== undefined) {
    if (
      crop.x < 0 ||
      crop.y < 0 ||
      crop.width < 1 ||
      crop.height < 1 ||
      crop.x + crop.width > video.width ||
      crop.y + crop.height > video.height
    ) {
      throw compareFailure(
        'CR-E3002',
        `Crop must fit inside ${String(video.width)}x${String(video.height)} for ${options.inputPath}.`,
        'Pass a crop rectangle with non-negative origin and a positive size inside the picture.',
        { path: options.inputPath, crop, videoWidth: video.width, videoHeight: video.height },
      );
    }
    const grid = await chromaGrid(video.pixelFormat, runner, options);
    if (
      crop.x % grid.horizontal !== 0 ||
      crop.width % grid.horizontal !== 0 ||
      crop.y % grid.vertical !== 0 ||
      crop.height % grid.vertical !== 0
    ) {
      throw compareFailure(
        'CR-E3002',
        `${video.pixelFormat} crop must align to ${String(grid.horizontal)}x${String(grid.vertical)} pixel blocks for ${options.inputPath}.`,
        `Round the crop origin and size to multiples of ${String(grid.horizontal)} by ${String(grid.vertical)}.`,
        {
          path: options.inputPath,
          crop,
          pixelFormat: video.pixelFormat,
          horizontalBlock: grid.horizontal,
          verticalBlock: grid.vertical,
        },
      );
    }
    filters.push(
      `crop=${String(crop.width)}:${String(crop.height)}:${String(crop.x)}:${String(crop.y)}:exact=1`,
    );
  }
  return filters.join(',');
}

/**
 * Hashes a requested frame slice from one local video with FFmpeg's
 * framehash muxer, preserving input timestamps and native pixels, and
 * reports whether the slice reached the stream end.
 *
 * @param filePath - Video file to decode.
 * @param filters - Video filter chain (trim and optional crop).
 * @param count - Number of frames requested.
 * @param runner - Command runner.
 * @param options - Memory cap and signal.
 * @returns Frame records and whether the file ended at or before `count`.
 */
async function readFrameHashes(
  filePath: string,
  filters: string,
  count: number,
  runner: CompareCommandRunner,
  options: CompareCommandOptions & { inputPath: string },
): Promise<{ frames: ComparedFrameRecord[]; reachedEnd: boolean }> {
  const args = [
    '-nostdin',
    '-v',
    'error',
    '-xerror',
    '-protocol_whitelist',
    LOCAL_PROTOCOLS,
    '-copyts',
    '-threads',
    '2',
    '-noautorotate',
    '-reinit_filter',
    '0',
    '-i',
    filePath,
    '-map',
    '0:V:0',
    '-vf',
    filters,
    '-frames:v',
    String(count + 1),
    '-fps_mode',
    'passthrough',
    '-enc_time_base',
    'demux',
    '-c:v',
    'rawvideo',
    '-pix_fmt',
    '+',
    '-threads:v',
    '1',
    '-f',
    'framehash',
    '-hash',
    'sha256',
    '-',
  ];
  const output = await runCompareCommand(runner, 'ffmpeg', args, options);
  let timeBase: ExactFraction | null = null;
  const frames: ComparedFrameRecord[] = [];
  for (const line of output.stdout.split(/\r?\n/)) {
    if (line.startsWith('#tb 0:')) {
      timeBase = parseFractionText(line.slice('#tb 0:'.length));
      continue;
    }
    if (line === '' || line.startsWith('#')) {
      continue;
    }
    const fields = line.split(',').map((field) => field.trim());
    const ptsText = fields[2];
    const digest = fields[5];
    if (
      timeBase === null ||
      fields.length < 6 ||
      ptsText === undefined ||
      digest === undefined ||
      !/^-?\d+$/.test(ptsText) ||
      digest === ''
    ) {
      throw compareFailure(
        'CR-E3002',
        `Incomplete FFmpeg frame hash record for ${filePath}.`,
        'Check that the file is a complete video file and ffmpeg can decode it, then try again.',
        { path: filePath, frame: frames.length },
      );
    }
    const pts = ptsFromTicks(BigInt(ptsText), timeBase);
    frames.push({
      index: frames.length,
      pts: formatFraction(pts),
      ptsSeconds: fractionToSeconds(pts),
      digest,
    });
  }
  if (frames.length < count) {
    throw compareFailure(
      'CR-E3002',
      `${filePath}: requested ${String(count)} frames, decoded ${String(frames.length)} in the range.`,
      'Lower the frame count or start frame so the range fits inside the video.',
      { path: filePath, requestedFrames: count, decodedFrames: frames.length },
    );
  }
  // One extra frame was requested: receiving only `count` means the
  // slice reached the stream end, matching the Python tool's report.
  const reachedEnd = frames.length === count;
  return { frames: frames.slice(0, count), reachedEnd };
}

/**
 * Compares the first video stream of two local files over a decoded frame
 * range at zero offset: formats must match, then every requested frame is
 * compared on native pixel digest and exact PTS. Mismatches are returned
 * as data (`ok: false`) rather than thrown; invalid inputs or process
 * failures throw registered findings. Runs past 50 lines because the
 * probe, decode, hold report and per-frame comparison form one ordered
 * comparison transaction over the same options.
 *
 * @param options - Paths, frame range, optional crop, runner and cap.
 * @returns Per-frame comparison rows and the overall verdict.
 * @throws {CutroomError} CR-E3001 for a missing file; CR-E3002 for an
 *   invalid range, differing format, bad crop, short decode or failed
 *   comparison command.
 */
export async function compareVideoFrames(
  options: CompareVideoFramesOptions,
): Promise<VideoCompareResult> {
  const startFrame = options.startFrame ?? 0;
  if (!Number.isInteger(startFrame) || startFrame < 0) {
    throw compareFailure(
      'CR-E3002',
      `Invalid start frame ${String(startFrame)}: it must be a whole frame at or after 0.`,
      'Pass a non-negative whole startFrame.',
      { startFrame },
    );
  }
  if (!Number.isInteger(options.frames) || options.frames < 1) {
    throw compareFailure(
      'CR-E3002',
      `Invalid frame count ${String(options.frames)}: it must be a positive whole number.`,
      'Pass a whole frame count of at least 1.',
      { frames: options.frames },
    );
  }
  const runner = options.runner ?? defaultCompareRunner;
  const memoryMb = options.memoryMb ?? COMPARE_MEMORY_MB;
  const runOptions = {
    memoryMb,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
  const baselineProbe = await probeVideoComparison(options.baselinePath, {
    ...runOptions,
    runner,
  });
  const candidateProbe = await probeVideoComparison(options.candidatePath, {
    ...runOptions,
    runner,
  });
  const differences = formatDifferences(baselineProbe.format, candidateProbe.format);
  if (differences.length > 0) {
    throw compareFailure(
      'CR-E3002',
      `Video formats differ: ${differences.join('; ')}.`,
      'Compare videos encoded with the same size, pixel format, colour tags and rotation.',
      {
        baselinePath: options.baselinePath,
        candidatePath: options.candidatePath,
        differences,
      },
    );
  }
  const filters = await frameFilter(startFrame, options.crop, baselineProbe.format, runner, {
    ...runOptions,
    inputPath: options.baselinePath,
  });
  const baseline = await readFrameHashes(options.baselinePath, filters, options.frames, runner, {
    ...runOptions,
    inputPath: options.baselinePath,
  });
  const candidate = await readFrameHashes(options.candidatePath, filters, options.frames, runner, {
    ...runOptions,
    inputPath: options.candidatePath,
  });

  /**
   * Formats the final-frame hold report for one side, matching the
   * Python tool's human summary.
   *
   * @param streamEnd - Stream end timestamp, or null when unknown.
   * @param frames - Decoded frames on that side.
   * @param reachedEnd - Whether the slice ran to the stream end.
   * @returns Readable hold report.
   */
  const formatHold = (
    streamEnd: ExactFraction | null,
    frames: readonly ComparedFrameRecord[],
    reachedEnd: boolean,
  ): string => {
    if (!reachedEnd) {
      return 'n/a (partial slice)';
    }
    const lastFrame = frames[frames.length - 1];
    if (streamEnd === null || lastFrame === undefined) {
      return 'unknown';
    }
    const lastPts = parseFractionText(lastFrame.pts);
    if (lastPts === null) {
      return 'unknown';
    }
    const hold = subtractFractions(streamEnd, lastPts);
    if (hold.num < 0n) {
      return 'unknown';
    }
    return `${formatFraction(hold)}s (${fractionToSeconds(hold).toFixed(6)}s)`;
  };

  const comparedFrames: ComparedFramePair[] = [];
  let mismatches = 0;
  for (let offset = 0; offset < options.frames; offset += 1) {
    const expected = baseline.frames[offset];
    const actual = candidate.frames[offset];
    if (expected === undefined || actual === undefined) {
      continue;
    }
    const pixelsMatch = expected.digest === actual.digest;
    const ptsMatch = expected.pts === actual.pts;
    if (!pixelsMatch || !ptsMatch) {
      mismatches += 1;
    }
    comparedFrames.push({
      index: startFrame + offset,
      baselinePts: expected.pts,
      candidatePts: actual.pts,
      baselinePtsSeconds: expected.ptsSeconds,
      candidatePtsSeconds: actual.ptsSeconds,
      pixelsMatch,
      ptsMatch,
      baselineDigest: expected.digest,
      candidateDigest: actual.digest,
    });
  }

  return {
    ok: mismatches === 0,
    startFrame,
    frameCount: options.frames,
    baselineFormat: baselineProbe.format,
    candidateFormat: candidateProbe.format,
    frames: comparedFrames,
    mismatches,
    finalFrameHold: {
      baseline: formatHold(baselineProbe.streamEnd, baseline.frames, baseline.reachedEnd),
      candidate: formatHold(candidateProbe.streamEnd, candidate.frames, candidate.reachedEnd),
    },
  };
}

/**
 * Measures the average PSNR in decibels between two same-size images and
 * judges it against a floor (45 dB for browser-path goldens per
 * `plan/testing.md` section 3). Identical pictures report `Infinity`.
 * Runs past 50 lines because input checks, FFmpeg invocation and summary
 * parsing share the same option and error context.
 *
 * @param options - Image paths, floor and optional runner/cap/signal.
 * @returns The measured PSNR and threshold verdict.
 * @throws {CutroomError} CR-E3001 for a missing file; CR-E3002 when the
 *   images cannot be compared or FFmpeg reports no PSNR summary.
 */
export async function compareImages(options: CompareImagesOptions): Promise<ImageCompareResult> {
  if (!Number.isFinite(options.minPsnrDb)) {
    throw compareFailure(
      'CR-E3002',
      `Invalid PSNR threshold ${String(options.minPsnrDb)}: it must be a finite number.`,
      'Pass a finite decibel threshold such as 45.',
      { minPsnrDb: options.minPsnrDb },
    );
  }
  for (const filePath of [options.baselinePath, options.candidatePath]) {
    if (!existsSync(filePath)) {
      throw compareFailure(
        'CR-E3001',
        `Image file not found: ${filePath}.`,
        'Check the path and that the image file exists, then try again.',
        { path: filePath },
      );
    }
  }
  const runner = options.runner ?? defaultCompareRunner;
  const memoryMb = options.memoryMb ?? COMPARE_MEMORY_MB;
  const args = [
    '-nostdin',
    '-hide_banner',
    '-i',
    options.baselinePath,
    '-i',
    options.candidatePath,
    '-filter_complex',
    '[0:v][1:v]psnr',
    '-frames:v',
    '1',
    '-f',
    'null',
    '-',
  ];
  const output = await runCompareCommand(runner, 'ffmpeg', args, {
    memoryMb,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    inputPath: options.baselinePath,
  });
  const summary = `${output.stdout}\n${output.stderr}`;
  let averageText: string | undefined;
  for (const match of summary.matchAll(/average:([0-9.]+|inf)/g)) {
    averageText = match[1];
  }
  if (averageText === undefined) {
    throw compareFailure(
      'CR-E3002',
      `ffmpeg psnr produced no summary for ${options.baselinePath} vs ${options.candidatePath}.`,
      'Check that both files are readable images of the same size, then try again.',
      {
        baselinePath: options.baselinePath,
        candidatePath: options.candidatePath,
        stderr: output.stderr.slice(-500),
      },
    );
  }
  const psnrDb = averageText === 'inf' ? Number.POSITIVE_INFINITY : Number.parseFloat(averageText);
  return {
    ok: psnrDb >= options.minPsnrDb,
    psnrDb,
    minPsnrDb: options.minPsnrDb,
    baselinePath: options.baselinePath,
    candidatePath: options.candidatePath,
  };
}
