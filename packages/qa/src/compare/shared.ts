/**
 * Shared comparison types, probe schemas, rational time arithmetic and
 * capped command runner for frame and image comparison.
 */
import { CutwrightError, finding } from '@cutwright/core';
import { run } from '@cutwright/media';
import { z } from 'zod';

export const LOCAL_PROTOCOLS = 'file,pipe';

/** Memory cap for one comparison child process, in megabytes (C9). */
export const COMPARE_MEMORY_MB = 1024;

/** Canonical identity display matrix ffprobe reports for unrotated video. */
export const IDENTITY_DISPLAY_MATRIX = '65536,0,0;0,65536,0;0,0,1073741824';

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
export const NumericFieldSchema = z.union([z.number(), z.string()]);

/** One `side_data_list` entry read for rotation and display matrix. */
export const SideDataSchema = z.object({
  rotation: NumericFieldSchema.optional(),
  displaymatrix: z.string().optional(),
});

/** The subset of one ffprobe stream the format comparison reads. */
export const ProbeStreamSchema = z.object({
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
export const ProbePayloadSchema = z.object({
  streams: z.array(ProbeStreamSchema),
  format: z
    .object({
      duration: NumericFieldSchema.optional(),
      start_time: NumericFieldSchema.optional(),
    })
    .optional(),
});

/** Boundary schema for ffprobe's pixel-format descriptor list. */
export const PixelFormatsPayloadSchema = z.object({
  pixel_formats: z.array(
    z.object({
      name: z.string().optional(),
      log2_chroma_w: NumericFieldSchema.optional(),
      log2_chroma_h: NumericFieldSchema.optional(),
    }),
  ),
});

export type ProbePayloadStream = z.infer<typeof ProbeStreamSchema>;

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
export function compareFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
  cause?: unknown,
): CutwrightError {
  const built = finding(code, { message, hint, data });
  return cause === undefined ? new CutwrightError(built) : new CutwrightError(built, { cause });
}

/**
 * Finds the greatest common divisor of two positive bigints.
 *
 * @param left - First value.
 * @param right - Second value.
 * @returns Their greatest common divisor.
 */
export function bigintGcd(left: bigint, right: bigint): bigint {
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
export function normaliseFraction(num: bigint, den: bigint): ExactFraction {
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
export function parseFractionText(rawText: string): ExactFraction | null {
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
export function ptsFromTicks(ticks: bigint, timeBase: ExactFraction): ExactFraction {
  return normaliseFraction(ticks * timeBase.num, timeBase.den);
}

/**
 * Formats an exact fraction the way Python's `Fraction` string does:
 * a reduced ratio, or a plain integer when the denominator is 1.
 *
 * @param value - Exact fraction to format.
 * @returns Canonical seconds string.
 */
export function formatFraction(value: ExactFraction): string {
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
export function fractionToSeconds(value: ExactFraction): number {
  return Number(value.num) / Number(value.den);
}

/**
 * Adds two exact fractions.
 *
 * @param left - First addend.
 * @param right - Second addend.
 * @returns Their exact sum.
 */
export function addFractions(left: ExactFraction, right: ExactFraction): ExactFraction {
  return normaliseFraction(left.num * right.den + right.num * left.den, left.den * right.den);
}

/**
 * Subtracts `right` from `left`.
 *
 * @param left - Minuend.
 * @param right - Subtrahend.
 * @returns Their exact difference.
 */
export function subtractFractions(left: ExactFraction, right: ExactFraction): ExactFraction {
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
 * @throws {CutwrightError} CR-E3002 on process failure; CR-E9101 stays
 *   untouched because a memory-cap kill keeps its own finding.
 */
export async function runCompareCommand(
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
    if (error instanceof CutwrightError && error.finding.code === 'CR-E9101') {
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
 * `@cutwright/media`, keeping stdout and the bounded stderr tail.
 *
 * @param command - Executable name.
 * @param args - Arguments without the executable.
 * @param options - Memory cap and cancellation signal.
 * @returns Captured stdout and stderr text.
 */
export const defaultCompareRunner: CompareCommandRunner = async (command, args, options) => {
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
export function extractRotation(stream: ProbePayloadStream): number {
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
export function extractDisplayMatrix(stream: ProbePayloadStream): string {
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
export function parseStreamEnd(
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
 * @throws {CutwrightError} CR-E3001 when the file is missing; CR-E3002
 *   when ffprobe fails or the document is not a usable video stream.
 */
