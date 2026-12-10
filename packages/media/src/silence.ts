import { highpass } from './filters/audio.js';
import { invalidFilterArgumentError } from './filters/errors.js';
import {
  formatNonNegativeNumber,
  formatNumberInRange,
  formatPositiveNumber,
} from './filters/validate.js';
import { run } from './spawn.js';

/**
 * Silence and RMS measurement on raw microphone audio (task P3.01):
 * {@link measureSilences} runs `ffmpeg` with `highpass=f=100` ahead of
 * `silencedetect` (the Siavash story 01 measurement chain, PLAN.md
 * section 2), so low rumble cannot bridge a pause into false speech,
 * and {@link measureRmsDb} measures one exact window with `astats` for
 * the cut-edge proof in `cut-report.json`. Parsing is pure and split
 * from spawning, so every line shape is unit-testable without ffmpeg;
 * spawning goes through the shared capped {@link run} (architecture
 * section 9) like every other media command.
 */

/**
 * Memory cap for one silence or RMS measurement, in megabytes. Both
 * passes decode one audio stream to the null muxer and keep no frames,
 * so half a gigabyte is generous headroom over ffmpeg's own footprint.
 */
export const SILENCE_MEMORY_MB = 512;

/**
 * Default silence threshold in decibels: the -40 dB floor the story
 * measurement record and the base presets use (PLAN.md section 3).
 */
export const DEFAULT_SILENCE_NOISE_DB = -40;

/**
 * Default minimum silence duration in seconds: 0.12 s, the same
 * recorded measurement duration as the story record.
 */
export const DEFAULT_SILENCE_MIN_SECONDS = 0.12;

/**
 * Highpass cutoff in hertz ahead of `silencedetect`, fixed at 100 Hz
 * by the story measurement chain so room rumble under speech does not
 * count as speech.
 */
export const SILENCE_MEASURE_HIGHPASS_HZ = 100;

/** Decimal places for ffmpeg time arguments: ffmpeg times are microseconds. */
const TIME_DECIMALS = 6;

/** Every `silence_start: <seconds>` marker on a report line (`matchAll` needs the global flag). */
const SILENCE_START_PATTERN = /silence_start:\s*([0-9]+(?:\.[0-9]*)?)/g;
/** Every `silence_end: <seconds>` marker on a report line. */
const SILENCE_END_PATTERN = /silence_end:\s*([0-9]+(?:\.[0-9]*)?)/g;
/** One `RMS level dB: <value>` line from `astats`, value may be `-inf`. */
const RMS_LEVEL_PATTERN = /RMS level dB:\s*(-inf|-?[0-9]+(?:\.[0-9]*)?)/;

/**
 * One continuous span of seconds: a silence the detector reported, or
 * a speech span derived as its complement.
 */
export interface SilenceSpan {
  /** Span start in seconds from the file head. */
  startSeconds: number;
  /** Span end in seconds from the file head (exclusive on the timeline). */
  endSeconds: number;
}

/**
 * Options for {@link buildSilenceDetectArgs}.
 */
export interface BuildSilenceDetectArgsOptions {
  /** Media file to measure, exactly as passed to ffmpeg. */
  inputPath: string;
  /** Silence threshold in dB; defaults to {@link DEFAULT_SILENCE_NOISE_DB}. */
  noiseDb?: number;
  /** Minimum silence duration in seconds; defaults to {@link DEFAULT_SILENCE_MIN_SECONDS}. */
  minDurationSeconds?: number;
  /** Highpass cutoff in Hz; defaults to {@link SILENCE_MEASURE_HIGHPASS_HZ}. */
  highpassHz?: number;
}

/**
 * Options for {@link measureSilences}: the measurement settings plus
 * the shared spawn controls.
 */
export interface SilenceMeasureOptions {
  /** Silence threshold in dB; defaults to {@link DEFAULT_SILENCE_NOISE_DB}. */
  noiseDb?: number;
  /** Minimum silence duration in seconds; defaults to {@link DEFAULT_SILENCE_MIN_SECONDS}. */
  minDurationSeconds?: number;
  /** Highpass cutoff in Hz; defaults to {@link SILENCE_MEASURE_HIGHPASS_HZ}. */
  highpassHz?: number;
  /** Memory cap in megabytes; defaults to {@link SILENCE_MEMORY_MB}. */
  memoryMb?: number;
  /** Cancellation signal forwarded to the capped runner. */
  signal?: AbortSignal;
}

/**
 * One finished silence measurement: the parsed spans, the
 * `silencedetect` lines behind them (log prefix stripped, see
 * {@link stripSilenceLogPrefix}, because a phrase-edge proofing
 * failure must show the operator the exact detector lines without
 * run-varying bytes, PLAN.md section 2), and the settings that
 * produced them.
 */
export interface SilenceReport {
  /** Silence spans in file order. */
  spans: SilenceSpan[];
  /** Detector lines from `silence_` onward, carrying `silence_start` or `silence_end`. */
  lines: string[];
  /** Silence threshold in dB actually used. */
  noiseDb: number;
  /** Minimum silence duration in seconds actually used. */
  minDurationSeconds: number;
  /** Highpass cutoff in Hz actually used. */
  highpassHz: number;
}

/**
 * Options for {@link buildRmsMeasureArgs}.
 */
export interface BuildRmsMeasureArgsOptions {
  /** Media file to measure, exactly as passed to ffmpeg. */
  inputPath: string;
  /** Window start in seconds from the file head. */
  startSeconds: number;
  /** Window end in seconds from the file head; must be after the start. */
  endSeconds: number;
}

/**
 * Options for {@link measureRmsDb}: the window plus spawn controls.
 */
export interface RmsMeasureOptions {
  /** Window start in seconds from the file head. */
  startSeconds: number;
  /** Window end in seconds from the file head; must be after the start. */
  endSeconds: number;
  /** Memory cap in megabytes; defaults to {@link SILENCE_MEMORY_MB}. */
  memoryMb?: number;
  /** Cancellation signal forwarded to the capped runner. */
  signal?: AbortSignal;
}

/**
 * Formats one ffmpeg time argument at microsecond precision without
 * float noise (`0.6 - 0.5` must spell `0.1`, not `0.099999...`).
 *
 * @param seconds - Time in seconds.
 * @returns The compact decimal spelling.
 */
function formatTimeArgument(seconds: number): string {
  return String(Number(seconds.toFixed(TIME_DECIMALS)));
}

/**
 * Asserts a measurement input path is usable before spawning.
 *
 * @param inputPath - Caller-supplied media path.
 * @throws {CutroomError} CR-E3003 when the path is empty.
 */
function assertInputPath(inputPath: string): void {
  if (typeof inputPath !== 'string' || inputPath.trim() === '') {
    throw invalidFilterArgumentError(
      `Measurement input path must not be empty; got ${JSON.stringify(inputPath)}.`,
      'Pass the media file path to measure.',
    );
  }
}

/**
 * Parses `silencedetect` stderr lines into silence spans. ffmpeg
 * prints `silence_start` and `silence_end` as separate lines, but a
 * line carrying both markers (as callers that join detector output
 * fabricate) is honoured too: every marker on a line is replayed in
 * the order it appears, so a combined line pairs its own span. A
 * start whose end never arrives (a truncated log) is dropped rather
 * than guessed, because a cut planner must only trust paired spans.
 *
 * @param lines - Complete stderr lines from one measurement run.
 * @returns Silence spans in the order ffmpeg reported them.
 */
export function parseSilenceDetectOutput(lines: readonly string[]): SilenceSpan[] {
  const spans: SilenceSpan[] = [];
  let openStartSeconds: number | null = null;
  for (const line of lines) {
    // Collect every marker on the line first, then replay them in
    // appearance order: stopping at the first marker would drop the
    // span whenever start and end share a line.
    const markers: { index: number; isStart: boolean; seconds: number }[] = [];
    for (const startMatch of line.matchAll(SILENCE_START_PATTERN)) {
      if (startMatch[1] !== undefined) {
        markers.push({ index: startMatch.index, isStart: true, seconds: Number(startMatch[1]) });
      }
    }
    for (const endMatch of line.matchAll(SILENCE_END_PATTERN)) {
      if (endMatch[1] !== undefined) {
        markers.push({ index: endMatch.index, isStart: false, seconds: Number(endMatch[1]) });
      }
    }
    markers.sort((first, second) => first.index - second.index);
    for (const marker of markers) {
      if (marker.isStart) {
        openStartSeconds = marker.seconds;
        continue;
      }
      if (openStartSeconds !== null) {
        if (marker.seconds > openStartSeconds) {
          spans.push({ startSeconds: openStartSeconds, endSeconds: marker.seconds });
        }
        openStartSeconds = null;
      }
    }
  }
  return spans;
}

/**
 * Computes the speech spans between silences over `[0, duration]`.
 * Silences are clamped into the file and walked in start order, so a
 * detector span that overruns the probed duration cannot invent
 * speech past the file end. Zero-length speech spans are dropped.
 *
 * @param silences - Silence spans as parsed by {@link parseSilenceDetectOutput}.
 * @param durationSeconds - File duration in seconds.
 * @returns Speech spans in file order.
 * @throws {CutroomError} CR-E3003 when the duration is negative or not finite.
 */
export function speechSpansFromSilences(
  silences: readonly SilenceSpan[],
  durationSeconds: number,
): SilenceSpan[] {
  if (!Number.isFinite(durationSeconds) || durationSeconds < 0) {
    throw invalidFilterArgumentError(
      `File duration must be a finite number of seconds at or above zero; got ${String(durationSeconds)}.`,
      'Probe the file duration and pass it to speechSpansFromSilences.',
    );
  }
  const clamped = silences
    .map((silence) => ({
      startSeconds: Math.max(0, Math.min(silence.startSeconds, durationSeconds)),
      endSeconds: Math.max(0, Math.min(silence.endSeconds, durationSeconds)),
    }))
    .filter((silence) => silence.endSeconds > silence.startSeconds)
    .sort((first, second) => first.startSeconds - second.startSeconds);
  const speech: SilenceSpan[] = [];
  let cursorSeconds = 0;
  for (const silence of clamped) {
    if (silence.startSeconds > cursorSeconds) {
      speech.push({ startSeconds: cursorSeconds, endSeconds: silence.startSeconds });
    }
    cursorSeconds = Math.max(cursorSeconds, silence.endSeconds);
  }
  if (cursorSeconds < durationSeconds) {
    speech.push({ startSeconds: cursorSeconds, endSeconds: durationSeconds });
  }
  return speech;
}

/**
 * Builds ffmpeg arguments for one silence measurement on the raw
 * microphone audio: video dropped, `highpass` ahead of
 * `silencedetect`, decoded to the null muxer. Pure: the same options
 * always give the same arguments.
 *
 * @param options - Input path and measurement settings.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutroomError} CR-E3003 when the path is empty, the noise
 *   floor is outside ffmpeg's -150..0 dB range, the duration is not
 *   positive, or the highpass cutoff is negative (the last three via
 *   the shared filter validators).
 */
export function buildSilenceDetectArgs(options: BuildSilenceDetectArgsOptions): string[] {
  assertInputPath(options.inputPath);
  const noiseDb = formatNumberInRange(
    options.noiseDb ?? DEFAULT_SILENCE_NOISE_DB,
    -150,
    0,
    'silencedetect noiseDb',
  );
  const minDuration = formatPositiveNumber(
    options.minDurationSeconds ?? DEFAULT_SILENCE_MIN_SECONDS,
    'silencedetect minDurationSeconds',
  );
  const highpassFilter = highpass({
    frequencyHz: options.highpassHz ?? SILENCE_MEASURE_HIGHPASS_HZ,
  });
  return [
    '-hide_banner',
    '-i',
    options.inputPath,
    '-vn',
    '-af',
    `${highpassFilter},silencedetect=noise=${noiseDb}dB:d=${minDuration}`,
    '-f',
    'null',
    '-',
  ];
}

/**
 * Strips the ffmpeg log prefix from one `silencedetect` line, keeping
 * everything from `silence_` onward. The prefix (`[Parsed_silencedetect_1
 * @ 0x...]`) carries a pointer address that changes between runs, so
 * keeping it would make reports and their hashes differ between
 * identical runs and break determinism (constitution C3).
 *
 * @param line - One stderr line from a silence measurement.
 * @returns The line from `silence_` onward, or the line unchanged when
 *   it carries no `silence_` marker.
 */
export function stripSilenceLogPrefix(line: string): string {
  const markerIndex = line.indexOf('silence_');
  return markerIndex >= 0 ? line.slice(markerIndex) : line;
}

/**
 * Measures the silences of one media file by running ffmpeg under the
 * shared memory cap. The detector lines arrive on stderr; only the
 * `silence_*` lines are kept in the report (prefix stripped by
 * {@link stripSilenceLogPrefix}), because a full ffmpeg log would
 * bloat every downstream finding and report file.
 *
 * @param inputPath - Media file to measure on its raw audio.
 * @param options - Measurement settings and spawn controls.
 * @returns The silence spans, their raw lines and the settings used.
 * @throws {CutroomError} CR-E3003 for invalid measurement settings;
 *   CR-E2001 or CR-E9101 from the capped runner when ffmpeg fails,
 *   is aborted, or exceeds its memory cap.
 */
export async function measureSilences(
  inputPath: string,
  options: SilenceMeasureOptions = {},
): Promise<SilenceReport> {
  const resolvedOptions: BuildSilenceDetectArgsOptions = {
    inputPath,
    noiseDb: options.noiseDb ?? DEFAULT_SILENCE_NOISE_DB,
    minDurationSeconds: options.minDurationSeconds ?? DEFAULT_SILENCE_MIN_SECONDS,
    highpassHz: options.highpassHz ?? SILENCE_MEASURE_HIGHPASS_HZ,
  };
  const args = buildSilenceDetectArgs(resolvedOptions);
  const silenceLines: string[] = [];
  await run('ffmpeg', args, {
    memoryMb: options.memoryMb ?? SILENCE_MEMORY_MB,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    onStderrLine: (line) => {
      if (line.includes('silence_')) {
        silenceLines.push(stripSilenceLogPrefix(line));
      }
    },
  });
  return {
    spans: parseSilenceDetectOutput(silenceLines),
    lines: silenceLines,
    noiseDb: resolvedOptions.noiseDb ?? DEFAULT_SILENCE_NOISE_DB,
    minDurationSeconds: resolvedOptions.minDurationSeconds ?? DEFAULT_SILENCE_MIN_SECONDS,
    highpassHz: resolvedOptions.highpassHz ?? SILENCE_MEASURE_HIGHPASS_HZ,
  };
}

/**
 * Builds ffmpeg arguments measuring one exact audio window with
 * `astats`: input seeking to the window start, `-t` for its length,
 * and the overall (all-channel) statistics only, because the edge
 * proof reports one RMS number per window. The window is measured
 * unfiltered: the 100 Hz highpass belongs to the `silencedetect`
 * chain, not to the raw-audio RMS proof (PLAN.md section 2). Pure.
 *
 * @param options - Input path and window bounds.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutroomError} CR-E3003 when the path is empty, a bound is
 *   negative or not finite, or the window end is not after its start.
 */
export function buildRmsMeasureArgs(options: BuildRmsMeasureArgsOptions): string[] {
  assertInputPath(options.inputPath);
  const startText = formatNonNegativeNumber(options.startSeconds, 'RMS window startSeconds');
  const endText = formatNonNegativeNumber(options.endSeconds, 'RMS window endSeconds');
  if (options.endSeconds <= options.startSeconds) {
    throw invalidFilterArgumentError(
      `RMS window end (${endText} s) must be after its start (${startText} s).`,
      'Pass endSeconds greater than startSeconds for the RMS window.',
    );
  }
  const durationText = formatTimeArgument(options.endSeconds - options.startSeconds);
  return [
    '-hide_banner',
    '-ss',
    formatTimeArgument(options.startSeconds),
    '-t',
    durationText,
    '-i',
    options.inputPath,
    '-vn',
    '-af',
    'astats=measure_perchannel=0',
    '-f',
    'null',
    '-',
  ];
}

/**
 * Parses the overall RMS level in dB from `astats` output. With
 * per-channel measurement off ffmpeg prints one `Overall` section;
 * when a log carries channel sections too, the first RMS line after
 * the `Overall` header wins, because that section is the whole-window
 * figure the edge proof reports. A silent window measures `-inf`,
 * which has no JSON or frame representation downstream, so it maps
 * to null (the report records the window as silent, not a number).
 *
 * @param lines - Complete stderr lines from one measurement run.
 * @returns The overall RMS level in dB, or null for silence or no stats.
 */
export function parseRmsLevelDb(lines: readonly string[]): number | null {
  const overallIndex = lines.findIndex((line) => line.trim().endsWith('Overall'));
  const candidates = overallIndex >= 0 ? lines.slice(overallIndex + 1) : lines;
  for (const line of candidates) {
    const match = RMS_LEVEL_PATTERN.exec(line);
    if (match?.[1] !== undefined) {
      return match[1] === '-inf' ? null : Number(match[1]);
    }
  }
  return null;
}

/**
 * Measures the RMS level of one exact audio window by running ffmpeg
 * under the shared memory cap.
 *
 * @param inputPath - Media file to measure on its raw audio.
 * @param options - Window bounds and spawn controls.
 * @returns The window RMS level in dB, or null when the window is silent.
 * @throws {CutroomError} CR-E3003 for an invalid window; CR-E2001 or
 *   CR-E9101 from the capped runner when ffmpeg fails, is aborted, or
 *   exceeds its memory cap.
 */
export async function measureRmsDb(
  inputPath: string,
  options: RmsMeasureOptions,
): Promise<number | null> {
  const args = buildRmsMeasureArgs({
    inputPath,
    startSeconds: options.startSeconds,
    endSeconds: options.endSeconds,
  });
  const stderrLines: string[] = [];
  await run('ffmpeg', args, {
    memoryMb: options.memoryMb ?? SILENCE_MEMORY_MB,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    onStderrLine: (line) => {
      stderrLines.push(line);
    },
  });
  return parseRmsLevelDb(stderrLines);
}
