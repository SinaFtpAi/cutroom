/**
 * Export QA probe parsing and stream metadata checks: ffprobe payload
 * validation, numeric conversion, geometry and colour tag checks.
 */
import { FPS_TOLERANCE, ProbePayloadSchema } from './types.js';
import type {
  ExportQaCheck,
  ExportQaTarget,
  Interval,
  ProbePayload,
  ProbeStream,
} from './types.js';
import { qaToolFailure } from './runtime.js';

/**
 * Parses one ffprobe JSON document at the boundary.
 *
 * @param path - File the JSON came from, for error messages.
 * @param stdout - Raw ffprobe standard output.
 * @returns The validated probe payload.
 */
export function parseProbePayload(path: string, stdout: string): ProbePayload {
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
export function intValue(value: unknown): number {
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
export function floatValue(value: unknown): number | null {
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
export function formatNumber(value: number | null): string {
  return value === null ? 'unknown' : String(value);
}

/**
 * Reads display rotation: side-data display matrix first, then the
 * legacy `rotate` stream tag, normalized to 0 to 360 degrees.
 *
 * @param stream - One probed video stream.
 * @returns Rotation in degrees, or 0 when not tagged.
 */
export function rotationOf(stream: ProbeStream): number {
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
export function displayDimensions(
  width: number,
  height: number,
  rotation: number,
): [number, number] {
  return Math.round(rotation) % 180 === 90 ? [height, width] : [width, height];
}

/**
 * Reads the average or nominal frame rate of a video stream.
 *
 * @param stream - One probed video stream.
 * @returns The frame rate, or null when neither field is usable.
 */
export function frameRateOf(stream: ProbeStream): number | null {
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
export function sampleAspectRatioOf(stream: ProbeStream): { ok: boolean; text: string } {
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
export function colorCheck(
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
export function videoMetadataChecks(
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
export function parseIntervals(text: string, patternSource: string, closeAt: number): Interval[] {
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
export function intervalTouches(
  intervals: readonly Interval[],
  start: number,
  end: number,
): boolean {
  return intervals.some(
    ([intervalStart, intervalEnd]) => intervalStart < end && intervalEnd > start,
  );
}
