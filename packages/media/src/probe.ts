import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';

import { CutwrightError, secondsToFrame, toFrame } from '@cutwright/core';
import type { Finding, Frame, Rate } from '@cutwright/core';
import { z } from 'zod';

/**
 * Media probing with `ffprobe` (task P2.01): the metadata-only read every
 * later media task starts from. Runs
 * `ffprobe -v error -show_streams -show_format -of json <path>`, parses
 * the JSON at the boundary with zod, and returns duration in frames for
 * the stream's own rate, rotation, colour tags, HDR kind, Apple Log
 * detection, and the first audio stream's channels and sample rate.
 *
 * No frames are decoded and no packets counted: `-show_frames` would
 * scan or decode the file, and frame counts come from container header
 * metadata cross-checked against duration times rate (see
 * {@link durationFramesOf} for why the header alone is not trusted).
 */

/**
 * HDR kinds recognised from the colour transfer tag: HLG
 * (`arib-std-b67`) and PQ (`smpte2084`), or `none` for SDR/untagged.
 */
export type HdrKind = 'none' | 'hlg' | 'pq';

/**
 * Apple Log verdicts: proven by an app metadata tag, excluded by a known
 * non-log transfer, or `unknown` when neither hint is present.
 */
export type AppleLogDetection = 'apple-log' | 'not-apple-log' | 'unknown';

/**
 * Colour tags of the primary video stream, exactly as ffprobe names
 * them. Each is null when ffprobe does not report the tag (including
 * ffprobe builds that emit the literal `unknown`).
 */
export interface ColorInfo {
  /** Colour primaries, for example `bt709` or `bt2020`. */
  primaries: string | null;
  /** Transfer characteristic, for example `bt709`, `arib-std-b67` (HLG). */
  transfer: string | null;
  /** Colour space (matrix), for example `bt709` or `bt2020nc`. */
  space: string | null;
  /** Colour range, `tv` or `pc`. */
  range: string | null;
}

/**
 * Probe result for the first video stream of a file.
 */
export interface VideoStreamProbe {
  /** Stream index in the file, as ffprobe numbers streams. */
  index: number;
  /** Codec name such as `hevc`, or null when ffprobe omits it. */
  codecName: string | null;
  /** Pixel format such as `yuv420p`, or null when ffprobe omits it. */
  pixelFormat: string | null;
  /** Coded picture width in pixels, before display rotation. */
  width: number | null;
  /** Coded picture height in pixels, before display rotation. */
  height: number | null;
  /** Display rotation in degrees from side data; 0 when none is stored. */
  rotation: number;
  /**
   * Sample aspect ratio as a reduced rational (`sample_aspect_ratio`,
   * such as `4:3` for anamorphic NTSC), or null when ffprobe reports
   * none (`N/A`, `0:1`, or absent) so callers read square pixels.
   * Optional so hand-built probe fixtures keep compiling.
   */
  sampleAspectRatio?: Rate | null;
  /**
   * Stream frame rate as a reduced rational: `avg_frame_rate` first,
   * then `r_frame_rate` (the usual preference order), or null when
   * neither is a usable positive ratio.
   */
  frameRate: Rate | null;
  /** Stream duration in seconds, or null when ffprobe omits it. */
  durationSeconds: number | null;
  /** Duration in frames at {@link VideoStreamProbe.frameRate}. */
  durationFrames: Frame;
  /** Raw header frame count (`nb_frames`), kept for transparency. */
  reportedFrameCount: number | null;
  /** Colour tags of the stream. */
  color: ColorInfo;
  /** HDR kind from the transfer tag. */
  hdr: HdrKind;
  /** Apple Log detection for the stream. */
  appleLog: AppleLogDetection;
}

/**
 * Probe result for the first audio stream of a file.
 */
export interface AudioStreamProbe {
  /** Stream index in the file, as ffprobe numbers streams. */
  index: number;
  /** Codec name such as `pcm_f32le` or `aac`, or null when omitted. */
  codecName: string | null;
  /** Channel count, or null when ffprobe omits it. */
  channels: number | null;
  /** Sample rate in Hz, or null when ffprobe omits it. */
  sampleRate: number | null;
  /** Channel layout such as `mono` or `stereo`, or null when omitted. */
  channelLayout: string | null;
  /** Stream duration in seconds, or null when ffprobe omits it. */
  durationSeconds: number | null;
}

/**
 * Probe result for one media file. The flat fields mirror the primary
 * (first) video stream so ingest-style callers read one level; the
 * nested `video` and `audio` carry the full per-stream detail. Without
 * a video stream the flat video fields are neutral (nulls, 0 frames,
 * `rotation` 0, `hdr` `none`, `appleLog` `unknown`).
 */
export interface MediaProbe {
  /** File path, exactly as passed to the probe. */
  path: string;
  /** Container format names from ffprobe, for example `mov,mp4,...`. */
  formatName: string | null;
  /** Primary duration in seconds: video stream, else audio stream, else format, else null. */
  durationSeconds: number | null;
  /** Primary duration in frames; 0 without a video stream. */
  durationFrames: Frame;
  /** Primary video frame rate, or null without a usable ratio. */
  frameRate: Rate | null;
  /** Primary video display rotation in degrees; 0 when none. */
  rotation: number;
  /** Primary video coded width, or null without a video stream. */
  width: number | null;
  /** Primary video coded height, or null without a video stream. */
  height: number | null;
  /** Primary video colour tags; null without a video stream. */
  color: ColorInfo | null;
  /** Primary video HDR kind. */
  hdr: HdrKind;
  /** Primary video Apple Log detection. */
  appleLog: AppleLogDetection;
  /** First video stream detail, or null when the file has none. */
  video: VideoStreamProbe | null;
  /** First audio stream detail, or null when the file has none. */
  audio: AudioStreamProbe | null;
  /**
   * Non-fatal findings from probing. Currently only CR-I3001 (info)
   * when a video stream's Apple Log detection is `unknown`.
   */
  findings: Finding[];
}

/**
 * Options for {@link probeMedia}.
 */
export interface ProbeOptions {
  /** Cancels the ffprobe run; an aborted probe throws CR-E3002. */
  signal?: AbortSignal;
}

/** Missing input file (task P2.01). Registered by Lane A in the registry. */
const MISSING_FILE_CODE = 'CR-E3001';
/** Corrupt, unreadable, or unprobeable media (task P2.01). */
const UNREADABLE_MEDIA_CODE = 'CR-E3002';
/** Info finding emitted when Apple Log detection stays `unknown`. */
const APPLE_LOG_UNKNOWN_CODE = 'CR-I3001';

/**
 * Frames a header `nb_frames` may disagree with duration-times-rate and
 * still be trusted. The RW-1 fixture KOTK8601.MOV proves the header can
 * be far off (271 stored, 17284 packets read back from the same file),
 * while sane headers land within a frame or two of the computed value,
 * so 2 frames separates rounding noise from a broken header.
 */
const HEADER_FRAME_TOLERANCE = 2;

/** Upper bound on ffprobe stdout kept in memory (its JSON is small). */
const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
/** Characters of ffprobe stderr kept in a finding's `data` on failure. */
const STDERR_TAIL_CHARS = 500;

/**
 * One numeric ffprobe field: counts and rates arrive as strings,
 * dimensions as numbers, so both shapes are accepted at the boundary.
 */
const NumericFieldSchema = z.union([z.number(), z.string()]);

/** ffprobe tag block: values are text, occasionally bare numbers. */
const TagsSchema = z.record(z.string(), z.union([z.string(), z.number()]));

/** One `side_data_list` entry; only display rotation is read here. */
const SideDataSchema = z.object({
  rotation: NumericFieldSchema.optional(),
});

/** The ffprobe stream fields this probe reads; unknown fields strip. */
const StreamSchema = z.object({
  index: NumericFieldSchema.optional(),
  codec_type: z.string().optional(),
  codec_name: z.string().optional(),
  pix_fmt: z.string().optional(),
  width: NumericFieldSchema.optional(),
  height: NumericFieldSchema.optional(),
  color_range: z.string().optional(),
  color_space: z.string().optional(),
  color_transfer: z.string().optional(),
  color_primaries: z.string().optional(),
  sample_aspect_ratio: z.string().optional(),
  avg_frame_rate: z.string().optional(),
  r_frame_rate: z.string().optional(),
  duration: NumericFieldSchema.optional(),
  nb_frames: NumericFieldSchema.optional(),
  sample_rate: NumericFieldSchema.optional(),
  channels: NumericFieldSchema.optional(),
  channel_layout: z.string().optional(),
  tags: TagsSchema.optional(),
  side_data_list: z.array(SideDataSchema).optional(),
});

/** The ffprobe format fields this probe reads. */
const FormatSchema = z.object({
  format_name: z.string().optional(),
  duration: NumericFieldSchema.optional(),
  tags: TagsSchema.optional(),
});

/** Boundary schema for one whole ffprobe JSON document. */
const FfprobeOutputSchema = z.object({
  streams: z.array(StreamSchema),
  format: FormatSchema.optional(),
});

type FfprobeStream = z.infer<typeof StreamSchema>;
type FfprobeFormat = z.infer<typeof FormatSchema>;

/**
 * Builds a CR-E3001 error for a path that does not exist.
 *
 * @param filePath - Missing file path.
 * @returns The error to throw.
 */
function missingFileError(filePath: string): CutwrightError {
  return new CutwrightError({
    code: MISSING_FILE_CODE,
    severity: 'error',
    message: `Media file not found: ${filePath}.`,
    hint: 'Check the path and file name, then try again.',
    location: { file: filePath },
  });
}

/**
 * Builds a CR-E3002 error for media that cannot be probed.
 *
 * @param filePath - File that could not be read as media.
 * @param detail - One-sentence what-went-wrong for the message.
 * @param data - Extra structured detail (stderr tail, aborted flag).
 * @param cause - Underlying error, when there is one.
 * @returns The error to throw.
 */
function unreadableMediaError(
  filePath: string,
  detail: string,
  data?: Record<string, unknown>,
  cause?: unknown,
): CutwrightError {
  return new CutwrightError(
    {
      code: UNREADABLE_MEDIA_CODE,
      severity: 'error',
      message: `${detail}: ${filePath}.`,
      hint: 'Check that the file is a complete media file, or re-export it and try again.',
      location: { file: filePath },
      ...(data !== undefined ? { data } : {}),
    },
    cause === undefined ? undefined : { cause },
  );
}

/**
 * Builds the CR-I3001 info finding for an `unknown` Apple Log verdict.
 *
 * @param filePath - File whose colour origin is unclear.
 * @returns The info finding to attach to the probe result.
 */
function appleLogUnknownFinding(filePath: string): Finding {
  return {
    code: APPLE_LOG_UNKNOWN_CODE,
    severity: 'info',
    message: `Could not tell whether ${filePath} is Apple Log footage.`,
    hint: 'Check the camera colour setting, or set the source colour in the preset.',
    location: { file: filePath },
  };
}

/**
 * Converts one numeric ffprobe field to a finite number.
 *
 * @param value - Number, numeric string, `N/A`, or absent.
 * @returns The number, or null when absent or not finite.
 */
function numericValue(value: number | string | undefined): number | null {
  if (value === undefined) {
    return null;
  }
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Converts one numeric ffprobe field to a whole number.
 *
 * @param value - Number, numeric string, or absent.
 * @returns The integer, or null when absent, non-finite, or fractional.
 */
function integerValue(value: number | string | undefined): number | null {
  const parsed = numericValue(value);
  return parsed !== null && Number.isInteger(parsed) ? parsed : null;
}

/**
 * Converts a duration field to a usable non-negative second count.
 *
 * @param value - Number, numeric string, `N/A`, or absent.
 * @returns Seconds, or null when absent or negative.
 */
function durationValue(value: number | string | undefined): number | null {
  const parsed = numericValue(value);
  return parsed !== null && parsed >= 0 ? parsed : null;
}

/**
 * Normalises one optional text field: empty and literal `unknown`
 * ffprobe values become null, so colour logic sees one absence shape.
 *
 * @param value - Text field, or absent.
 * @returns The text, or null when absent, empty, or `unknown`.
 */
function stringValue(value: string | undefined): string | null {
  return value === undefined || value === '' || value === 'unknown' ? null : value;
}

/**
 * Greatest common divisor, for reducing a frame-rate fraction.
 *
 * @param first - First integer.
 * @param second - Second integer.
 * @returns Their greatest common divisor (1 when both are 0).
 */
function gcd(first: number, second: number): number {
  let a = Math.abs(first);
  let b = Math.abs(second);
  while (b !== 0) {
    const remainder = a % b;
    a = b;
    b = remainder;
  }
  return a === 0 ? 1 : a;
}

/**
 * Parses an ffprobe rational into a reduced pair: frame rates arrive
 * as `num/den`, sample aspect ratios as `num:den`. `0/0` (ffprobe's
 * "no rate") and non-positive parts yield null.
 *
 * @param raw - Rational text such as `30000/1001` or `4:3`, or absent.
 * @param separator - Character between numerator and denominator.
 * @returns The reduced rational, or null when unusable.
 */
function parseRate(raw: string | undefined, separator = '/'): Rate | null {
  if (raw === undefined) {
    return null;
  }
  const slashIndex = raw.indexOf(separator);
  if (slashIndex < 0) {
    return null;
  }
  const num = integerValue(raw.slice(0, slashIndex));
  const den = integerValue(raw.slice(slashIndex + 1));
  if (num === null || den === null || num <= 0 || den <= 0) {
    return null;
  }
  const divisor = gcd(num, den);
  return { num: num / divisor, den: den / divisor };
}

/**
 * Picks the stream frame rate: average rate first, nominal rate as the
 * fallback, matching the probe tools this replaces.
 *
 * @param stream - Parsed ffprobe stream.
 * @returns The chosen rate, or null when neither field is usable.
 */
function frameRateOf(stream: FfprobeStream): Rate | null {
  return parseRate(stream.avg_frame_rate) ?? parseRate(stream.r_frame_rate);
}

/**
 * Reads display rotation: side-data display matrix first (Blackmagic
 * MOV stores -90 there), then the legacy `rotate` stream tag, else 0.
 *
 * @param stream - Parsed ffprobe stream.
 * @returns Rotation in degrees, with negative zero normalised to 0.
 */
function rotationOf(stream: FfprobeStream): number {
  for (const entry of stream.side_data_list ?? []) {
    const rotation = numericValue(entry.rotation);
    if (rotation !== null) {
      return rotation === 0 ? 0 : rotation;
    }
  }
  const tagRotation = stream.tags?.rotate;
  const parsedTag = tagRotation === undefined ? null : numericValue(tagRotation);
  return parsedTag === null || parsedTag === 0 ? 0 : parsedTag;
}

/**
 * Reads the four colour tags of a stream into a {@link ColorInfo}.
 *
 * @param stream - Parsed ffprobe stream.
 * @returns The colour tags, nulls where ffprobe reported none.
 */
function colorOf(stream: FfprobeStream): ColorInfo {
  return {
    primaries: stringValue(stream.color_primaries),
    transfer: stringValue(stream.color_transfer),
    space: stringValue(stream.color_space),
    range: stringValue(stream.color_range),
  };
}

/**
 * Maps a transfer tag to its HDR kind: HLG and PQ only, per P2.01.
 *
 * @param color - Colour tags of the stream.
 * @returns The HDR kind.
 */
function hdrOf(color: ColorInfo): HdrKind {
  const transfer = color.transfer?.toLowerCase();
  if (transfer === 'arib-std-b67') {
    return 'hlg';
  }
  return transfer === 'smpte2084' ? 'pq' : 'none';
}

/**
 * Detects Apple Log the way the grade check does: an app metadata
 * tag mentioning Apple Log proves it (`com.apple.proapps.imageFormat`
 * holds `Apple Log` on real captures); a log transfer or an S-Log/V-Log
 * tag is only a hint of some camera log curve, so the verdict stays
 * `unknown`; any other known transfer rules Apple Log out.
 *
 * @param stream - Parsed ffprobe video stream.
 * @param format - Parsed ffprobe format, for its tags.
 * @param color - Colour tags of the stream.
 * @returns The Apple Log detection.
 */
function appleLogOf(
  stream: FfprobeStream,
  format: FfprobeFormat | undefined,
  color: ColorInfo,
): AppleLogDetection {
  const tagEntries = [...Object.entries(format?.tags ?? {}), ...Object.entries(stream.tags ?? {})];
  const tagBlob = tagEntries
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(' ')
    .toLowerCase();
  if (tagBlob.includes('apple log')) {
    return 'apple-log';
  }
  const transfer = color.transfer?.toLowerCase();
  const logHint =
    (transfer?.includes('log') ?? false) || tagBlob.includes('slog') || tagBlob.includes('vlog');
  if (logHint) {
    return 'unknown';
  }
  return transfer === undefined ? 'unknown' : 'not-apple-log';
}

/**
 * Chooses the frame count for one video stream. The header count is
 * trusted only when it agrees with duration-times-rate within rounding
 * distance (see {@link HEADER_FRAME_TOLERANCE}); otherwise the computed
 * count wins, falling back to whichever value exists, else 0 frames.
 *
 * @param stream - Parsed ffprobe stream.
 * @param format - Parsed ffprobe format, for the duration fallback.
 * @param frameRate - Chosen stream rate, or null.
 * @param streamDuration - Stream duration in seconds, or null.
 * @returns The chosen frame count and the raw header count.
 */
function durationFramesOf(
  stream: FfprobeStream,
  format: FfprobeFormat | undefined,
  frameRate: Rate | null,
  streamDuration: number | null,
): { frames: Frame; reported: number | null } {
  const reportedRaw = integerValue(stream.nb_frames);
  const reported = reportedRaw !== null && reportedRaw >= 0 ? reportedRaw : null;
  const seconds = streamDuration ?? durationValue(format?.duration);
  const computed =
    seconds !== null && frameRate !== null ? secondsToFrame(seconds, frameRate, 'nearest') : null;
  if (
    reported !== null &&
    computed !== null &&
    Math.abs(reported - computed) <= HEADER_FRAME_TOLERANCE
  ) {
    return { frames: toFrame(reported), reported };
  }
  if (computed !== null) {
    return { frames: computed, reported };
  }
  return { frames: toFrame(reported ?? 0), reported };
}

/**
 * Parses one raw ffprobe JSON document into a {@link MediaProbe}.
 * Pure and synchronous so tests can drive every detection branch
 * without spawning ffprobe; {@link probeMedia} is the spawning wrapper.
 *
 * @param filePath - Path the document was probed from, for results and errors.
 * @param raw - Unparsed JSON value, as `JSON.parse` produced it.
 * @returns The probe result.
 * @throws {CutwrightError} CR-E3002 when the document is not ffprobe
 *   streams/format JSON, or carries no streams at all.
 */
export function parseProbeOutput(filePath: string, raw: unknown): MediaProbe {
  let parsed: z.infer<typeof FfprobeOutputSchema>;
  try {
    parsed = FfprobeOutputSchema.parse(raw);
  } catch (error) {
    throw unreadableMediaError(filePath, 'Could not parse ffprobe output for', undefined, error);
  }
  if (parsed.streams.length === 0) {
    throw unreadableMediaError(filePath, 'No media streams found in');
  }

  const videoStream = parsed.streams.find((stream) => stream.codec_type === 'video') ?? null;
  const audioStream = parsed.streams.find((stream) => stream.codec_type === 'audio') ?? null;
  const formatDuration = durationValue(parsed.format?.duration);

  let video: VideoStreamProbe | null = null;
  let findings: Finding[] = [];
  if (videoStream !== null) {
    const color = colorOf(videoStream);
    const frameRate = frameRateOf(videoStream);
    const streamDuration = durationValue(videoStream.duration);
    const durationFrames = durationFramesOf(videoStream, parsed.format, frameRate, streamDuration);
    const appleLog = appleLogOf(videoStream, parsed.format, color);
    video = {
      index: integerValue(videoStream.index) ?? 0,
      codecName: stringValue(videoStream.codec_name),
      pixelFormat: stringValue(videoStream.pix_fmt),
      width: integerValue(videoStream.width),
      height: integerValue(videoStream.height),
      rotation: rotationOf(videoStream),
      sampleAspectRatio: parseRate(videoStream.sample_aspect_ratio, ':'),
      frameRate,
      durationSeconds: streamDuration,
      durationFrames: durationFrames.frames,
      reportedFrameCount: durationFrames.reported,
      color,
      hdr: hdrOf(color),
      appleLog,
    };
    // Only a picture can be Apple Log; audio-only files stay silent.
    if (appleLog === 'unknown') {
      findings = [appleLogUnknownFinding(filePath)];
    }
  }

  const audio: AudioStreamProbe | null =
    audioStream === null
      ? null
      : {
          index: integerValue(audioStream.index) ?? 0,
          codecName: stringValue(audioStream.codec_name),
          channels: integerValue(audioStream.channels),
          sampleRate: integerValue(audioStream.sample_rate),
          channelLayout: stringValue(audioStream.channel_layout),
          durationSeconds: durationValue(audioStream.duration),
        };

  const audioDuration = audioStream === null ? null : durationValue(audioStream.duration);

  return {
    path: filePath,
    formatName: stringValue(parsed.format?.format_name),
    durationSeconds: video?.durationSeconds ?? audioDuration ?? formatDuration,
    durationFrames: video?.durationFrames ?? toFrame(0),
    frameRate: video?.frameRate ?? null,
    rotation: video?.rotation ?? 0,
    width: video?.width ?? null,
    height: video?.height ?? null,
    color: video?.color ?? null,
    hdr: video?.hdr ?? 'none',
    appleLog: video?.appleLog ?? 'unknown',
    video,
    audio,
    findings,
  };
}

/** Outcome of one ffprobe spawn, with every failure kept as data. */
interface FfprobeRun {
  stdout: string;
  stderrTail: string;
  exitCode: number | null;
  spawnError: string | null;
  aborted: boolean;
  tooLarge: boolean;
}

/**
 * Runs ffprobe and collects its output. Never rejects: spawn failure,
 * abort, oversized output, and non-zero exit all resolve as data so the
 * caller maps each to the right finding code in one place.
 *
 * @param args - ffprobe arguments, input path last.
 * @param signal - Caller cancellation signal, when given.
 * @returns The collected run outcome.
 */
function runFfprobe(args: string[], signal: AbortSignal | undefined): Promise<FfprobeRun> {
  return new Promise<FfprobeRun>((resolveRun) => {
    const child = spawn('ffprobe', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderr = '';
    let aborted = false;
    let tooLarge = false;
    let settled = false;

    const settle = (exitCode: number | null, spawnError: string | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolveRun({
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderrTail: stderr.slice(-STDERR_TAIL_CHARS),
        exitCode,
        spawnError,
        aborted,
        tooLarge,
      });
    };
    const onAbort = (): void => {
      aborted = true;
      child.kill('SIGTERM');
    };
    if (signal !== undefined) {
      if (signal.aborted) {
        aborted = true;
        child.kill('SIGTERM');
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        tooLarge = true;
        child.kill('SIGTERM');
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-STDERR_TAIL_CHARS * 4);
    });
    child.on('error', (error: Error) => {
      settle(null, error.message);
    });
    child.on('close', (code: number | null) => {
      settle(code, null);
    });
  });
}

/**
 * Reads the `code` property of a Node filesystem error, when present.
 *
 * @param error - Value caught from a filesystem call.
 * @returns The error code such as `ENOENT`, or null.
 */
function errnoCodeOf(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return null;
  }
  const codeValue: unknown = error.code;
  return typeof codeValue === 'string' ? codeValue : null;
}

/**
 * Throws the CR-E3002 cancellation error when a signal is already aborted.
 *
 * @param signal - Caller cancellation signal, when given.
 * @param filePath - File that was about to be probed.
 * @throws {CutwrightError} CR-E3002 when the signal has aborted.
 */
function throwIfAborted(signal: AbortSignal | undefined, filePath: string): void {
  if (signal?.aborted === true) {
    throw unreadableMediaError(filePath, 'Probing was cancelled for', { aborted: true });
  }
}

/**
 * Probes one media file by running ffprobe over it.
 *
 * @param filePath - Media file to probe.
 * @param options - Optional cancellation signal.
 * @returns The probe result, including the CR-I3001 info finding when
 *   Apple Log detection is `unknown` for a video stream.
 * @throws {CutwrightError} CR-E3001 when the file does not exist;
 *   CR-E3002 when it exists but cannot be read as media (corrupt input,
 *   ffprobe failure or absence, oversized output, or aborted probe).
 */
export async function probeMedia(
  filePath: string,
  options: ProbeOptions = {},
): Promise<MediaProbe> {
  const signal = options.signal;
  throwIfAborted(signal, filePath);

  let isFile = false;
  try {
    isFile = (await stat(filePath)).isFile();
  } catch (error) {
    if (errnoCodeOf(error) === 'ENOENT') {
      throw missingFileError(filePath);
    }
    throw unreadableMediaError(filePath, 'Could not stat media file', undefined, error);
  }
  if (!isFile) {
    throw unreadableMediaError(filePath, 'Path is not a media file');
  }
  throwIfAborted(signal, filePath);

  // No `-show_frames`: dumping frames would scan or decode the whole
  // file, and this probe's contract is header metadata only. (The task
  // text's `-show_frames=0` spelling is not accepted by ffprobe, whose
  // `-show_frames` is a bare flag; omitting it is the same intent.)
  const run = await runFfprobe(
    ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', filePath],
    signal,
  );
  if (run.aborted) {
    throw unreadableMediaError(filePath, 'Probing was cancelled for', { aborted: true });
  }
  if (run.spawnError !== null) {
    throw unreadableMediaError(filePath, 'Could not run ffprobe for', {
      spawnError: run.spawnError,
      hint: 'Install ffmpeg with: sudo apt install ffmpeg',
    });
  }
  if (run.tooLarge) {
    throw unreadableMediaError(filePath, 'ffprobe output was unexpectedly large for');
  }
  if (run.exitCode !== 0) {
    throw unreadableMediaError(filePath, 'Could not read media file', {
      exitCode: run.exitCode,
      stderrTail: run.stderrTail,
    });
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(run.stdout);
  } catch (error) {
    throw unreadableMediaError(filePath, 'Could not parse ffprobe output for', undefined, error);
  }
  return parseProbeOutput(filePath, rawJson);
}

/**
 * Reads only the duration in seconds of one media file: the shared
 * probe every caller that needs just a duration (the picks proxy
 * probes in `@cutwright/takes`, `@cutwright/nodes` and `@cutwright/cli`)
 * goes through, so the missing-file and unreadable-media codes and
 * messages stay identical at every site instead of being
 * re-implemented per caller.
 *
 * @param filePath - Media file to probe.
 * @param options - Optional cancellation signal.
 * @returns The duration in seconds.
 * @throws {CutwrightError} `CR-E3001` when the file does not exist;
 *   `CR-E3002` when it exists but has no readable duration (or the
 *   probe itself fails or is aborted).
 */
export async function probeMediaDurationSeconds(
  filePath: string,
  options: ProbeOptions = {},
): Promise<number> {
  const probe = await probeMedia(filePath, options);
  if (probe.durationSeconds === null) {
    throw unreadableMediaError(filePath, 'No readable duration in');
  }
  return probe.durationSeconds;
}
