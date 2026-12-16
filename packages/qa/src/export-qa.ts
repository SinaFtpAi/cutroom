import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';

import { CutroomError, finding } from '@cutroom/core';
import type { Finding } from '@cutroom/core';
import { run } from '@cutroom/media';
import { z } from 'zod';

/**
 * Export QA (task P6.06): the TypeScript port of Studio's
 * `system/studio/tools/export_qa.py`. It checks one rendered file
 * against the delivery profile: container and streams, video codec,
 * displayed size with rotation, frame rate, pixel format, square pixel
 * aspect, BT.709 colour tags, head and tail black or frozen frames,
 * AAC 48 kHz stereo audio, and integrated loudness and true peak.
 *
 * Every failed hard check becomes one registered `CR-E7xxx` finding
 * through the same check-to-code mapping the interim Python tool uses
 * (`CR-E7001` container/streams, `CR-E7002` video, `CR-E7003`
 * head/tail, `CR-E7004` audio stream, `CR-E7005` loudness), while the
 * report still carries every measured check. FFprobe and FFmpeg run as
 * separate capped programs through `@cutroom/media`'s `run` (C6, C9),
 * with only local protocols allowed.
 *
 * File-size reason (quality section 1): the probe boundary, geometry
 * checks, head/tail scan, loudness parser and finding mapping stay in
 * this one file because the task names one source file and they share
 * the delivery target, command runner and check-name vocabulary; a
 * split would duplicate that context across modules.
 */

/** Protocols FFprobe and FFmpeg may open; network protocols stay shut. */
const LOCAL_PROTOCOLS = 'file,pipe';

/** Prefix on every QA tool failure so nested wraps stay idempotent. */
const QA_FAILURE_PREFIX = 'Export QA could not run: ';

/** Allowed distance between the probed and expected frame rates. */
const FPS_TOLERANCE = 0.01;

/** Blackdetect pixel threshold of the Studio gate (unchanged). */
const BLACK_PIXEL_THRESHOLD = 0.1;

/** Shortest black interval the head/tail scan reports (Studio gate). */
const BLACK_MINIMUM_SECONDS = 0.1;

/** Freezedetect noise threshold of the Studio gate (unchanged). */
const FREEZE_NOISE_THRESHOLD = 0.003;

/** Shortest frozen interval the head/tail scan reports (Studio gate). */
const FREEZE_MINIMUM_SECONDS = 0.5;

/** Ebur128 summary pattern carrying the integrated loudness (Studio gate). */
const INTEGRATED_LOUDNESS_RE = /Integrated loudness:[\s\S]*?I:\s*(-?[0-9]+(?:\.[0-9]+)?)\s*LUFS/;

/** Ebur128 summary pattern carrying the true peak (Studio gate). */
const TRUE_PEAK_RE = /True peak:[\s\S]*?Peak:\s*(-?[0-9]+(?:\.[0-9]+)?)\s*dBFS/;

/** Memory cap for one export QA run in megabytes (C9). */
export const EXPORT_QA_MEMORY_MB = 512;

/**
 * Finding code per failed check name, grouped by gate area. The codes
 * match the interim Python tool so both ports produce one vocabulary.
 */
export const EXPORT_QA_CHECK_CODES = {
  container: 'CR-E7001',
  video_stream: 'CR-E7001',
  audio_stream: 'CR-E7001',
  video_codec: 'CR-E7002',
  resolution: 'CR-E7002',
  fps: 'CR-E7002',
  pixel_format: 'CR-E7002',
  sample_aspect_ratio: 'CR-E7002',
  color_primaries: 'CR-E7002',
  color_transfer: 'CR-E7002',
  color_space: 'CR-E7002',
  color_range: 'CR-E7002',
  head_tail_black: 'CR-E7003',
  head_tail_freeze: 'CR-E7003',
  audio_codec: 'CR-E7004',
  audio_sample_rate: 'CR-E7004',
  audio_channels: 'CR-E7004',
  loudness: 'CR-E7005',
  true_peak: 'CR-E7005',
} as const;

/** Stable name of one export QA check. */
export type ExportQaCheckName = keyof typeof EXPORT_QA_CHECK_CODES;

/**
 * The delivery profile an export is checked against. Every field has
 * the Studio `export_qa.py` default in {@link DEFAULT_EXPORT_QA_TARGET}.
 */
export interface ExportQaTarget {
  /** Expected displayed width in pixels. */
  width: number;
  /** Expected displayed height in pixels. */
  height: number;
  /** Expected frame rate. */
  fps: number;
  /** Expected pixel format, such as `yuv420p`. */
  pixelFormat: string;
  /** Expected video codec name. */
  videoCodec: string;
  /** Expected audio codec name. */
  audioCodec: string;
  /** Expected audio sample rate in Hz. */
  sampleRate: number;
  /** Expected audio channel count. */
  channels: number;
  /** Expected primaries tag. */
  colorPrimaries: string;
  /** Expected transfer tag. */
  colorTransfer: string;
  /** Expected matrix tag. */
  colorSpace: string;
  /** Expected range tag. */
  colorRange: string;
  /** Expected integrated loudness in LUFS. */
  loudness: number;
  /** Allowed distance from the loudness target in LU. */
  loudnessTolerance: number;
  /** Highest allowed true peak in dBTP. */
  truePeakMax: number;
  /** Seconds at each end checked for black or frozen frames. */
  headTailSeconds: number;
}

/** Default delivery profile for an Instagram reel (Studio gate defaults). */
export const DEFAULT_EXPORT_QA_TARGET: Readonly<ExportQaTarget> = Object.freeze({
  width: 1080,
  height: 1920,
  fps: 30,
  pixelFormat: 'yuv420p',
  videoCodec: 'h264',
  audioCodec: 'aac',
  sampleRate: 48_000,
  channels: 2,
  colorPrimaries: 'bt709',
  colorTransfer: 'bt709',
  colorSpace: 'bt709',
  colorRange: 'tv',
  loudness: -14,
  loudnessTolerance: 1,
  truePeakMax: -1,
  headTailSeconds: 0.5,
});

/** One named check result in a report. */
export interface ExportQaCheck {
  /** Short stable check name, such as `resolution`. */
  name: ExportQaCheckName;
  /** Whether the file satisfies the check. */
  ok: boolean;
  /** Measured values and the expectation in one readable line. */
  detail: string;
  /** Whether a failure makes the export invalid. */
  hard: boolean;
}

/** The whole QA result for one file, ready to serialize as JSON. */
export interface ExportQaReport {
  /** Resolved path of the checked file. */
  file: string;
  /** Whether every hard check passed. */
  ok: boolean;
  /** Full delivery profile the file was checked against. */
  target: ExportQaTarget;
  /** Every check in reading order. */
  checks: ExportQaCheck[];
  /** Names of failed hard checks. */
  errors: string[];
  /** Names of failed soft checks. */
  warnings: string[];
}

/** QA report plus the findings for its failed hard checks. */
export interface ExportQaResult {
  /** Complete measured report. */
  report: ExportQaReport;
  /** One registered finding per failed hard check, in check order. */
  findings: Finding[];
}

/** Options passed to one media command runner call. */
export interface ExportQaCommandOptions {
  /** Aborts the child process when fired. */
  signal?: AbortSignal;
  /** Memory cap in megabytes applied to the child. */
  memoryMb?: number;
}

/** Captured output of one media command. */
export interface ExportQaCommandResult {
  /** Standard output text. */
  stdout: string;
  /** Standard error text. */
  stderr: string;
}

/** Runs one complete media command and resolves with its captured output. */
export type ExportQaCommandRunner = (
  command: readonly string[],
  options: ExportQaCommandOptions,
) => Promise<ExportQaCommandResult>;

/** Options for {@link checkExportQa}. */
export interface ExportQaOptions {
  /** Cancels the probe and media scans. */
  signal?: AbortSignal;
  /** Memory cap in megabytes for each child; defaults to {@link EXPORT_QA_MEMORY_MB}. */
  memoryMb?: number;
  /** Injected command runner for tests; the real capped runner by default. */
  runner?: ExportQaCommandRunner;
}

/** One numeric ffprobe field: numbers, numeric strings, or JSON null. */
const NumericFieldSchema = z.union([z.number(), z.string(), z.null()]);

/** One ffprobe stream's fields the QA gate reads; unknown fields strip. */
const ProbeStreamSchema = z.object({
  index: NumericFieldSchema.optional(),
  codec_type: z.string().optional(),
  codec_name: z.string().optional(),
  width: NumericFieldSchema.optional(),
  height: NumericFieldSchema.optional(),
  pix_fmt: z.string().optional(),
  color_primaries: z.string().optional(),
  color_transfer: z.string().optional(),
  color_space: z.string().optional(),
  color_range: z.string().optional(),
  sample_aspect_ratio: z.string().optional(),
  avg_frame_rate: z.string().optional(),
  r_frame_rate: z.string().optional(),
  duration: NumericFieldSchema.optional(),
  sample_rate: NumericFieldSchema.optional(),
  channels: NumericFieldSchema.optional(),
  tags: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
  side_data_list: z.array(z.object({ rotation: NumericFieldSchema.optional() })).optional(),
  disposition: z.object({ attached_pic: NumericFieldSchema.optional() }).optional(),
});

type ProbeStream = z.infer<typeof ProbeStreamSchema>;

/** The parts of the ffprobe JSON document export QA reads. */
const ProbePayloadSchema = z.object({
  streams: z.array(ProbeStreamSchema).default([]),
  format: z
    .object({
      format_name: z.string().optional(),
      duration: NumericFieldSchema.optional(),
    })
    .optional(),
});

type ProbePayload = z.infer<typeof ProbePayloadSchema>;

/** One start/end interval parsed from FFmpeg filter output, in seconds. */
type Interval = readonly [number, number];

/** A parsed probe with its video and audio stream lists. */
interface ParsedProbe {
  /** Resolved file path the probe describes. */
  file: string;
  /** Container format name, or `unknown` when absent. */
  containerName: string;
  /** Container duration in seconds, 0 when missing or malformed. */
  duration: number;
  /** Container format object was present. */
  hasContainer: boolean;
  /** Video streams excluding attached cover art. */
  videoStreams: ProbeStream[];
  /** Audio streams in file order. */
  audioStreams: ProbeStream[];
}

/** Checks plus the head/tail counts that depend on the media commands. */
interface VideoCheckResult {
  /** Stream metadata checks in report order. */
  metadataChecks: ExportQaCheck[];
  /** Head and tail black/freeze checks; empty without a video stream. */
  headTailChecks: ExportQaCheck[];
}

/**
 * Builds one registered `CR-E2001` tool failure carrying a clear
 * message and hint, so a missing file or failed media command never
 * escapes as a bare error or stack trace (constitution C4).
 *
 * @param message - What stopped the QA run.
 * @param data - Machine-readable detail for tooling.
 * @param cause - Underlying error, when there is one.
 * @returns The CR-E2001 error.
 */
function qaToolFailure(
  message: string,
  data: Record<string, unknown> = {},
  cause?: unknown,
): CutroomError {
  const sentence = message.endsWith('.') ? message : `${message}.`;
  // Keep a message that already carries the QA prefix unchanged so a
  // wrapped QA error never gains a second identical prefix.
  const text = sentence.startsWith(QA_FAILURE_PREFIX)
    ? sentence
    : `${QA_FAILURE_PREFIX}${sentence}`;
  const built = finding('CR-E2001', {
    message: text,
    hint: 'Check that the video file exists and FFmpeg is installed, then run again.',
    data,
  });
  return cause === undefined ? new CutroomError(built) : new CutroomError(built, { cause });
}

/**
 * Runs one media command through the shared capped process runner
 * from `@cutroom/media`, converting its stderr tail back into text.
 * `run` errors pass through unchanged so {@link runCommand} is the
 * single wrapping point and keeps the underlying finding data,
 * including `stderrTail`.
 *
 * @param command - Executable and arguments, never a shell string.
 * @param options - Signal and memory cap.
 * @returns Captured stdout and stderr text.
 */
async function runMediaCommand(
  command: readonly string[],
  options: ExportQaCommandOptions,
): Promise<ExportQaCommandResult> {
  const [executable, ...args] = command;
  if (executable === undefined) {
    return Promise.reject(
      qaToolFailure('the media command was empty', { reason: 'empty-command' }),
    );
  }
  const result = await run(executable, args, {
    memoryMb: options.memoryMb ?? EXPORT_QA_MEMORY_MB,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  return { stdout: result.stdout, stderr: result.stderrTail.join('\n') };
}

/**
 * Runs one media command through the given runner and wraps every
 * failure except other Cutroom codes as one QA `CR-E2001`, keeping the
 * underlying finding data (stderr tail, argv, exit code) alongside the
 * command name.
 *
 * @param runner - Command runner to invoke.
 * @param command - Executable and arguments.
 * @param options - Signal and memory cap.
 * @returns Captured stdout and stderr text.
 */
async function runCommand(
  runner: ExportQaCommandRunner,
  command: readonly string[],
  options: ExportQaCommandOptions,
): Promise<ExportQaCommandResult> {
  try {
    return await runner(command, options);
  } catch (error) {
    if (error instanceof CutroomError && error.finding.code !== 'CR-E2001') {
      throw error;
    }
    const detail =
      error instanceof CutroomError
        ? error.finding.message
        : error instanceof Error
          ? error.message
          : String(error);
    const underlyingData = error instanceof CutroomError ? error.finding.data : undefined;
    throw qaToolFailure(detail, { ...(underlyingData ?? {}), command: command[0] ?? '' }, error);
  }
}

/**
 * Resolves a partial delivery profile over the Studio defaults.
 *
 * @param overrides - Profile values to replace.
 * @returns The complete target.
 */
export function resolveExportQaTarget(overrides: Partial<ExportQaTarget> = {}): ExportQaTarget {
  return { ...DEFAULT_EXPORT_QA_TARGET, ...overrides };
}

/**
 * Parses one ffprobe JSON document at the boundary.
 *
 * @param path - File the JSON came from, for error messages.
 * @param stdout - Raw ffprobe standard output.
 * @returns The validated probe payload.
 */
function parseProbePayload(path: string, stdout: string): ProbePayload {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout) as unknown;
  } catch (error) {
    throw qaToolFailure(`ffprobe printed invalid JSON for ${path}`, { path }, error);
  }
  const parsed = ProbePayloadSchema.safeParse(raw);
  if (!parsed.success) {
    throw qaToolFailure(`ffprobe printed an unexpected value for ${path}`, { path }, parsed.error);
  }
  return parsed.data;
}

/**
 * Reads one ffprobe integer field, defaulting malformed values to 0
 * exactly like the Python tool's `_int_value`.
 *
 * @param value - Raw JSON value from a probe stream.
 * @returns The integer, or 0 when missing or malformed.
 */
function intValue(value: unknown): number {
  if (typeof value === 'number') {
    return Number.isInteger(value) ? value : 0;
  }
  if (typeof value === 'string' && /^\s*[+-]?\d+\s*$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : 0;
  }
  return 0;
}

/**
 * Reads one ffprobe float field, defaulting malformed values to null.
 *
 * @param value - Raw JSON value from a probe stream.
 * @returns The finite number, or null.
 */
function floatValue(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Formats a number for check details without trailing `.0`, matching
 * the Python `:g` spelling used by the Studio gate.
 *
 * @param value - Number to format.
 * @returns The readable number text.
 */
function formatNumber(value: number | null): string {
  return value === null ? 'unknown' : String(value);
}

/**
 * Reads display rotation: side-data display matrix first, then the
 * legacy `rotate` stream tag, normalized to 0 to 360 degrees.
 *
 * @param stream - One probed video stream.
 * @returns Rotation in degrees, or 0 when not tagged.
 */
function rotationOf(stream: ProbeStream): number {
  for (const entry of stream.side_data_list ?? []) {
    if (entry.rotation === undefined) {
      continue;
    }
    const rotation = floatValue(entry.rotation);
    if (rotation === null) {
      break;
    }
    return ((rotation % 360) + 360) % 360;
  }
  const tagRotation = floatValue(stream.tags?.rotate);
  return tagRotation === null ? 0 : ((tagRotation % 360) + 360) % 360;
}

/**
 * Returns the width and height a viewer sees after display rotation.
 *
 * @param width - Coded width.
 * @param height - Coded height.
 * @param rotation - Display rotation in degrees.
 * @returns The displayed width and height.
 */
function displayDimensions(width: number, height: number, rotation: number): [number, number] {
  return Math.round(rotation) % 180 === 90 ? [height, width] : [width, height];
}

/**
 * Reads the average or nominal frame rate of a video stream.
 *
 * @param stream - One probed video stream.
 * @returns The frame rate, or null when neither field is usable.
 */
function frameRateOf(stream: ProbeStream): number | null {
  for (const key of ['avg_frame_rate', 'r_frame_rate'] as const) {
    const raw = stream[key];
    if (raw === undefined) {
      continue;
    }
    const slashIndex = raw.indexOf('/');
    if (slashIndex < 0) {
      continue;
    }
    const numerator = floatValue(raw.slice(0, slashIndex));
    const denominator = floatValue(raw.slice(slashIndex + 1));
    if (numerator !== null && denominator !== null && numerator > 0 && denominator > 0) {
      return numerator / denominator;
    }
  }
  return null;
}

/**
 * Judges sample aspect ratio against the square profile: undeclared or
 * malformed ratios read as square, matching coded pixels, while a
 * declared non-square ratio fails.
 *
 * @param stream - One probed video stream.
 * @returns Whether the ratio is square and its readable spelling.
 */
function sampleAspectRatioOf(stream: ProbeStream): { ok: boolean; text: string } {
  const raw = stream.sample_aspect_ratio;
  if (raw === undefined || raw === '' || raw === 'N/A') {
    return { ok: true, text: 'unknown (treated as square)' };
  }
  const colonIndex = raw.indexOf(':');
  if (colonIndex < 0) {
    return { ok: true, text: raw };
  }
  const numerator = intValue(raw.slice(0, colonIndex));
  const denominator = intValue(raw.slice(colonIndex + 1));
  if (numerator <= 0 || denominator <= 0) {
    return { ok: true, text: raw };
  }
  return { ok: numerator === denominator, text: raw };
}

/**
 * Builds one colour-tag check result.
 *
 * @param name - Tag check name, such as `color_primaries`.
 * @param actual - Value read from ffprobe.
 * @param expected - Expected tag value.
 * @returns The check result.
 */
function colorCheck(
  name: 'color_primaries' | 'color_transfer' | 'color_space' | 'color_range',
  actual: unknown,
  expected: string,
): ExportQaCheck {
  const value =
    typeof actual === 'string' && actual !== ''
      ? actual
      : typeof actual === 'number'
        ? String(actual)
        : 'unknown';
  return { name, ok: value === expected, detail: `${value} (expected ${expected})`, hard: true };
}

/**
 * Builds all per-stream metadata checks for the video streams.
 *
 * @param streams - Non-attached video streams.
 * @param target - Delivery profile.
 * @returns Checks in report order, before the head/tail checks.
 */
function videoMetadataChecks(
  streams: readonly ProbeStream[],
  target: ExportQaTarget,
): ExportQaCheck[] {
  if (streams.length === 0) {
    return [{ name: 'video_stream', ok: false, detail: '0 video stream(s)', hard: true }];
  }
  const codecDetails: string[] = [];
  const resolutionDetails: string[] = [];
  const fpsDetails: string[] = [];
  const pixelDetails: string[] = [];
  const sarDetails: string[] = [];
  const colorDetails: Record<string, string[]> = {
    color_primaries: [],
    color_transfer: [],
    color_space: [],
    color_range: [],
  };
  const colorOk: Record<string, boolean> = {
    color_primaries: true,
    color_transfer: true,
    color_space: true,
    color_range: true,
  };
  let codecOk = true;
  let resolutionOk = true;
  let fpsOk = true;
  let pixelOk = true;
  let sarOk = true;
  for (const stream of streams) {
    const width = intValue(stream.width);
    const height = intValue(stream.height);
    const rotation = rotationOf(stream);
    const [displayWidth, displayHeight] = displayDimensions(width, height, rotation);
    const codec =
      typeof stream.codec_name === 'string' && stream.codec_name !== ''
        ? stream.codec_name
        : 'unknown';
    codecDetails.push(`${codec} (expected ${target.videoCodec})`);
    codecOk = codecOk && codec === target.videoCodec;
    resolutionOk = resolutionOk && displayWidth === target.width && displayHeight === target.height;
    resolutionDetails.push(
      `displayed ${String(displayWidth)}x${String(displayHeight)} (coded ${String(width)}x${String(height)}, rotation ${String(rotation)}) expected ${String(target.width)}x${String(target.height)}`,
    );
    const frameRate = frameRateOf(stream);
    fpsOk = fpsOk && frameRate !== null && Math.abs(frameRate - target.fps) <= FPS_TOLERANCE;
    fpsDetails.push(`${formatNumber(frameRate)} fps (expected ${formatNumber(target.fps)})`);
    const pixelFormat =
      typeof stream.pix_fmt === 'string' && stream.pix_fmt !== '' ? stream.pix_fmt : 'unknown';
    pixelOk = pixelOk && pixelFormat === target.pixelFormat;
    pixelDetails.push(`${pixelFormat} (expected ${target.pixelFormat})`);
    const sar = sampleAspectRatioOf(stream);
    sarOk = sarOk && sar.ok;
    sarDetails.push(`SAR ${sar.text} (expected square 1:1)`);
    const colorChecks = [
      colorCheck('color_primaries', stream.color_primaries, target.colorPrimaries),
      colorCheck('color_transfer', stream.color_transfer, target.colorTransfer),
      colorCheck('color_space', stream.color_space, target.colorSpace),
      colorCheck('color_range', stream.color_range, target.colorRange),
    ];
    for (const check of colorChecks) {
      colorDetails[check.name]?.push(check.detail);
      colorOk[check.name] = (colorOk[check.name] ?? true) && check.ok;
    }
  }
  const checks: ExportQaCheck[] = [
    {
      name: 'video_stream',
      ok: streams.length === 1,
      detail: `${String(streams.length)} video stream(s)`,
      hard: true,
    },
    { name: 'video_codec', ok: codecOk, detail: codecDetails.join('; '), hard: true },
    { name: 'resolution', ok: resolutionOk, detail: resolutionDetails.join('; '), hard: true },
    { name: 'fps', ok: fpsOk, detail: fpsDetails.join('; '), hard: true },
    { name: 'pixel_format', ok: pixelOk, detail: pixelDetails.join('; '), hard: true },
    { name: 'sample_aspect_ratio', ok: sarOk, detail: sarDetails.join('; '), hard: true },
  ];
  for (const name of ['color_primaries', 'color_transfer', 'color_space', 'color_range'] as const) {
    checks.push({
      name,
      ok: colorOk[name] ?? false,
      detail: (colorDetails[name] ?? []).join('; '),
      hard: true,
    });
  }
  return checks;
}

/**
 * Parses start/end event pairs from FFmpeg filter output in print
 * order. An unmatched start closes at the scan window end, so a
 * freeze running through EOF still fails the tail gate.
 *
 * @param text - FFmpeg standard error text.
 * @param patternSource - Event pattern with event name and time groups.
 * @param closeAt - Seconds at which an unmatched start closes.
 * @returns The intervals in seconds, in print order.
 */
function parseIntervals(text: string, patternSource: string, closeAt: number): Interval[] {
  const pattern = new RegExp(patternSource, 'g');
  const intervals: Interval[] = [];
  let pendingStart: number | null = null;
  for (const match of text.matchAll(pattern)) {
    const eventName = match[1] ?? '';
    const eventTime = Number(match[2]);
    if (eventName.endsWith('_start')) {
      if (pendingStart !== null) {
        intervals.push([pendingStart, eventTime]);
      }
      pendingStart = eventTime;
    } else if (pendingStart !== null) {
      intervals.push([pendingStart, eventTime]);
      pendingStart = null;
    }
  }
  if (pendingStart !== null) {
    intervals.push([pendingStart, closeAt]);
  }
  return intervals;
}

/**
 * Tests whether any interval overlaps a time window.
 *
 * @param intervals - Measured intervals.
 * @param start - Window start in seconds.
 * @param end - Window end in seconds.
 * @returns True when an interval shares time with the window.
 */
function intervalTouches(intervals: readonly Interval[], start: number, end: number): boolean {
  return intervals.some(
    ([intervalStart, intervalEnd]) => intervalStart < end && intervalEnd > start,
  );
}

/**
 * Finds black and frozen intervals in the head and tail windows only,
 * seeking the tail and capping both decodes so no whole-file decode
 * runs (constitution C9).
 *
 * @param path - Resolved video file.
 * @param duration - Selected video stream duration in seconds.
 * @param headTailSeconds - Seconds checked at each end.
 * @param videoIndex - Absolute ffprobe index of the stream to scan.
 * @param runner - Command runner.
 * @param options - Signal and memory cap.
 * @returns Black and frozen findings as readable sentences.
 */
async function detectHeadTailIssues(
  path: string,
  duration: number,
  headTailSeconds: number,
  videoIndex: number,
  runner: ExportQaCommandRunner,
  options: ExportQaCommandOptions,
): Promise<{ black: string[]; freeze: string[] }> {
  if (headTailSeconds <= 0 || duration <= 0) {
    return { black: [], freeze: [] };
  }
  const filterChain =
    `blackdetect=d=${String(BLACK_MINIMUM_SECONDS)}:pix_th=${String(BLACK_PIXEL_THRESHOLD)},` +
    `freezedetect=n=${String(FREEZE_NOISE_THRESHOLD)}:d=${String(FREEZE_MINIMUM_SECONDS)}`;
  const headEnd = Math.min(duration, headTailSeconds);
  const tailStart = Math.max(0, duration - headTailSeconds);
  const windows: { offset: number; seconds: number; seekArgs: string[] }[] = [
    { offset: 0, seconds: headEnd, seekArgs: [] },
  ];
  if (tailStart > 0) {
    windows.push({
      offset: tailStart,
      seconds: Math.min(duration - tailStart, headTailSeconds),
      seekArgs: ['-ss', tailStart.toFixed(3)],
    });
  }
  const blackIntervals: Interval[] = [];
  const freezeIntervals: Interval[] = [];
  for (const window of windows) {
    const result = await runCommand(
      runner,
      [
        'ffmpeg',
        '-nostdin',
        '-hide_banner',
        '-v',
        'info',
        '-protocol_whitelist',
        LOCAL_PROTOCOLS,
        '-threads',
        '2',
        ...window.seekArgs,
        '-i',
        path,
        '-t',
        window.seconds.toFixed(3),
        '-map',
        `0:${String(videoIndex)}`,
        '-vf',
        filterChain,
        '-an',
        '-f',
        'null',
        '-',
      ],
      options,
    );
    for (const [start, end] of parseIntervals(
      result.stderr,
      /(black_start|black_end):\s*([0-9]+(?:\.[0-9]+)?)/.source,
      window.seconds,
    )) {
      blackIntervals.push([start + window.offset, end + window.offset]);
    }
    for (const [start, end] of parseIntervals(
      result.stderr,
      /(freeze_start|freeze_end):\s*([0-9]+(?:\.[0-9]+)?)/.source,
      window.seconds,
    )) {
      freezeIntervals.push([start + window.offset, end + window.offset]);
    }
  }
  const black: string[] = [];
  if (intervalTouches(blackIntervals, 0, headEnd)) {
    black.push(`black frames in the first ${headEnd.toFixed(2)}s`);
  }
  if (intervalTouches(blackIntervals, tailStart, duration)) {
    black.push(`black frames in the last ${(duration - tailStart).toFixed(2)}s`);
  }
  const freeze: string[] = [];
  if (intervalTouches(freezeIntervals, 0, headEnd)) {
    freeze.push(`frozen frames in the first ${headEnd.toFixed(2)}s`);
  }
  if (intervalTouches(freezeIntervals, tailStart, duration)) {
    freeze.push(`frozen frames in the last ${(duration - tailStart).toFixed(2)}s`);
  }
  return { black, freeze };
}

/**
 * Builds every video check: stream metadata plus head/tail scans.
 *
 * @param probe - Parsed probe result.
 * @param target - Delivery profile.
 * @param runner - Command runner.
 * @param options - Signal and memory cap.
 * @returns Metadata and head/tail checks in report order.
 */
async function videoChecks(
  probe: ParsedProbe,
  target: ExportQaTarget,
  runner: ExportQaCommandRunner,
  options: ExportQaCommandOptions,
): Promise<VideoCheckResult> {
  const metadataChecks = videoMetadataChecks(probe.videoStreams, target);
  const primary = probe.videoStreams[0];
  if (primary === undefined) {
    return { metadataChecks, headTailChecks: [] };
  }
  const streamDuration = floatValue(primary.duration);
  const scanDuration =
    streamDuration !== null && streamDuration > 0 ? streamDuration : probe.duration;
  const issues = await detectHeadTailIssues(
    probe.file,
    scanDuration,
    target.headTailSeconds,
    intValue(primary.index),
    runner,
    options,
  );
  const blackDetail = issues.black.length > 0 ? issues.black.join(', ') : 'clean head and tail';
  const freezeDetail =
    issues.freeze.length > 0 ? issues.freeze.join(', ') : 'no frozen head or tail';
  return {
    metadataChecks,
    headTailChecks: [
      { name: 'head_tail_black', ok: issues.black.length === 0, detail: blackDetail, hard: true },
      {
        name: 'head_tail_freeze',
        ok: issues.freeze.length === 0,
        detail: freezeDetail,
        hard: true,
      },
    ],
  };
}

/**
 * Measures integrated loudness and true peak with FFmpeg's ebur128
 * filter on the probed primary audio stream.
 *
 * @param path - Resolved video file.
 * @param audioIndex - Absolute ffprobe index of the audio stream.
 * @param runner - Command runner.
 * @param options - Signal and memory cap.
 * @returns Loudness in LUFS and true peak in dBTP, null when unreadable.
 */
async function measureLoudness(
  path: string,
  audioIndex: number,
  runner: ExportQaCommandRunner,
  options: ExportQaCommandOptions,
): Promise<{ loudness: number | null; truePeak: number | null }> {
  const result = await runCommand(
    runner,
    [
      'ffmpeg',
      '-nostdin',
      '-hide_banner',
      '-v',
      'info',
      '-protocol_whitelist',
      LOCAL_PROTOCOLS,
      '-threads',
      '2',
      '-i',
      path,
      '-map',
      `0:${String(audioIndex)}`,
      '-af',
      'ebur128=peak=true',
      '-f',
      'null',
      '-',
    ],
    options,
  );
  const loudnessMatch = INTEGRATED_LOUDNESS_RE.exec(result.stderr);
  const peakMatch = TRUE_PEAK_RE.exec(result.stderr);
  return {
    loudness: loudnessMatch?.[1] === undefined ? null : Number(loudnessMatch[1]),
    truePeak: peakMatch?.[1] === undefined ? null : Number(peakMatch[1]),
  };
}

/**
 * Builds every audio check: stream count and codec checks across all
 * audio streams, plus loudness and true peak (which also fail when no
 * audio stream exists, so a silent file cannot pass the loudness gate).
 *
 * @param probe - Parsed probe result.
 * @param target - Delivery profile.
 * @param runner - Command runner.
 * @param options - Signal and memory cap.
 * @returns Audio checks in report order.
 */
async function audioChecks(
  probe: ParsedProbe,
  target: ExportQaTarget,
  runner: ExportQaCommandRunner,
  options: ExportQaCommandOptions,
): Promise<ExportQaCheck[]> {
  const checks: ExportQaCheck[] = [
    {
      name: 'audio_stream',
      ok: probe.audioStreams.length === 1,
      detail:
        probe.audioStreams.length > 0
          ? `${String(probe.audioStreams.length)} audio stream(s)`
          : 'no audio stream',
      hard: true,
    },
  ];
  if (probe.audioStreams.length === 0) {
    checks.push(
      {
        name: 'loudness',
        ok: false,
        detail: `no audio stream to measure (expected ${formatNumber(target.loudness)} +/- ${formatNumber(target.loudnessTolerance)} LUFS)`,
        hard: true,
      },
      {
        name: 'true_peak',
        ok: false,
        detail: `no audio stream to measure (maximum ${formatNumber(target.truePeakMax)} dBTP)`,
        hard: true,
      },
    );
    return checks;
  }
  const codecDetails: string[] = [];
  const sampleRateDetails: string[] = [];
  const channelDetails: string[] = [];
  let codecOk = true;
  let sampleRateOk = true;
  let channelsOk = true;
  for (const stream of probe.audioStreams) {
    const codec =
      typeof stream.codec_name === 'string' && stream.codec_name !== ''
        ? stream.codec_name
        : 'unknown';
    codecDetails.push(`${codec} (expected ${target.audioCodec})`);
    codecOk = codecOk && codec === target.audioCodec;
    const sampleRate = intValue(stream.sample_rate);
    sampleRateOk = sampleRateOk && sampleRate === target.sampleRate;
    sampleRateDetails.push(`${String(sampleRate)} Hz (expected ${String(target.sampleRate)} Hz)`);
    const channels = intValue(stream.channels);
    channelsOk = channelsOk && channels === target.channels;
    channelDetails.push(`${String(channels)} channel(s) (expected ${String(target.channels)})`);
  }
  checks.push(
    { name: 'audio_codec', ok: codecOk, detail: codecDetails.join('; '), hard: true },
    {
      name: 'audio_sample_rate',
      ok: sampleRateOk,
      detail: sampleRateDetails.join('; '),
      hard: true,
    },
    { name: 'audio_channels', ok: channelsOk, detail: channelDetails.join('; '), hard: true },
  );
  const primaryAudio = probe.audioStreams[0];
  if (primaryAudio === undefined) {
    return checks;
  }
  const { loudness, truePeak } = await measureLoudness(
    probe.file,
    intValue(primaryAudio.index),
    runner,
    options,
  );
  const loudnessOk =
    loudness !== null && Math.abs(loudness - target.loudness) <= target.loudnessTolerance;
  const peakOk = truePeak !== null && truePeak <= target.truePeakMax;
  checks.push(
    {
      name: 'loudness',
      ok: loudnessOk,
      detail: `${formatNumber(loudness)} LUFS (expected ${formatNumber(target.loudness)} +/- ${formatNumber(target.loudnessTolerance)})`,
      hard: true,
    },
    {
      name: 'true_peak',
      ok: peakOk,
      detail: `${formatNumber(truePeak)} dBTP (maximum ${formatNumber(target.truePeakMax)})`,
      hard: true,
    },
  );
  return checks;
}

/**
 * Maps failed hard checks to their registered `CR-E7xxx` findings.
 *
 * @param report - Finished QA report.
 * @returns One finding per failed hard check, in check order.
 */
export function exportQaFindings(report: ExportQaReport): Finding[] {
  return report.checks
    .filter((check) => check.hard && !check.ok)
    .map((check) =>
      finding(EXPORT_QA_CHECK_CODES[check.name], {
        message: `Export QA check '${check.name}' failed: ${check.detail}.`,
        data: { check: check.name },
      }),
    );
}

/**
 * Runs every export QA check against one rendered file.
 *
 * @param filePath - Rendered video file to check.
 * @param targetOverrides - Delivery profile values replacing Studio defaults.
 * @param options - Signal, memory cap and optional command runner.
 * @returns The measured report and its E7xxx findings.
 * @throws {CutroomError} CR-E2001 when the file or a media command fails;
 *   CR-E9101 when a capped child dies of its memory cap.
 */
export async function checkExportQa(
  filePath: string,
  targetOverrides: Partial<ExportQaTarget> = {},
  options: ExportQaOptions = {},
): Promise<ExportQaResult> {
  const resolved = resolve(filePath);
  const target = resolveExportQaTarget(targetOverrides);
  const runner = options.runner ?? runMediaCommand;
  const commandOptions: ExportQaCommandOptions = {
    memoryMb: options.memoryMb ?? EXPORT_QA_MEMORY_MB,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
  let isFile = false;
  try {
    isFile = (await stat(resolved)).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) {
    throw qaToolFailure(`video file not found: ${resolved}`, { path: resolved });
  }
  const probeResult = await runCommand(
    runner,
    [
      'ffprobe',
      '-v',
      'error',
      '-protocol_whitelist',
      LOCAL_PROTOCOLS,
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      resolved,
    ],
    commandOptions,
  );
  const payload = parseProbePayload(resolved, probeResult.stdout);
  const videoStreams = payload.streams.filter(
    (stream) => stream.codec_type === 'video' && intValue(stream.disposition?.attached_pic) !== 1,
  );
  const audioStreams = payload.streams.filter((stream) => stream.codec_type === 'audio');
  const durationRaw = floatValue(payload.format?.duration);
  const duration = durationRaw !== null && durationRaw > 0 ? durationRaw : 0;
  const containerName =
    payload.format?.format_name !== undefined && payload.format.format_name !== ''
      ? payload.format.format_name
      : 'unknown';
  const probe: ParsedProbe = {
    file: resolved,
    containerName,
    duration,
    hasContainer: payload.format !== undefined,
    videoStreams,
    audioStreams,
  };
  const checks: ExportQaCheck[] = [
    {
      name: 'container',
      ok: probe.hasContainer && probe.duration > 0,
      detail: `${probe.containerName}, duration ${probe.duration.toFixed(3)}s`,
      hard: true,
    },
  ];
  const video = await videoChecks(probe, target, runner, commandOptions);
  checks.push(...video.metadataChecks, ...video.headTailChecks);
  checks.push(...(await audioChecks(probe, target, runner, commandOptions)));
  const errors = checks.filter((check) => check.hard && !check.ok).map((check) => check.name);
  const warnings = checks.filter((check) => !check.hard && !check.ok).map((check) => check.name);
  const report: ExportQaReport = {
    file: resolved,
    ok: errors.length === 0,
    target,
    checks,
    errors,
    warnings,
  };
  return { report, findings: exportQaFindings(report) };
}
