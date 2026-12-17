import { CutwrightError } from '@cutwright/core';
import { MATCH_INPUT_CODE, matchFinding } from '@cutwright/takes';
import type { SpeechBurst } from '@cutwright/takes';
import { probeMedia, run } from '@cutwright/media';

/**
 * Audio-level silence measurement for the `match-takes` node (task
 * P4.01): the ffmpeg silencedetect arguments, the stderr parsing that
 * turns them into speech bursts, and the shared input-failure helper
 * the node kind raises `CR-E3701` with. Split from `match-takes.ts`
 * so the node kind itself stays the thin wiring over discovery,
 * bridge scoring and the takes document.
 */

/**
 * Memory cap for one match-takes run, in megabytes. The window search
 * holds the prepared words of one reel in RAM and ffmpeg decodes one
 * audio stream for silence detection; 512 MB mirrors the compiler's
 * provisional budget for this kind. Shared by the silence measure
 * below and the bridge call in `match-takes.ts`.
 */
export const MATCH_TAKES_MEMORY_MB = 512;

/**
 * Builds a thrown CR-E3701 error for a match-takes input failure.
 *
 * @param message - One sentence naming what is wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @param cause - Underlying error, when this failure wraps another one.
 * @returns A CutwrightError carrying the finding.
 */
export function matchInputFailure(
  message: string,
  hint: string,
  data: Record<string, unknown>,
  cause?: unknown,
): CutwrightError {
  const built = matchFinding(MATCH_INPUT_CODE, { message, hint, data });
  return cause === undefined ? new CutwrightError(built) : new CutwrightError(built, { cause });
}

/**
 * Default silence threshold for the audio-level burst search, in dB: the
 * preset example value (`cut.silence_db`, architecture section 3.2).
 */
export const DEFAULT_SILENCE_DB = -40;

/**
 * Default minimum silence, in seconds, that splits speech bursts: word
 * gaps inside speech are mostly under 0.35 s, while pauses between
 * takes are longer.
 */
export const DEFAULT_SILENCE_MIN_SECONDS = 0.35;

/**
 * Builds the ffmpeg arguments that measure silence on the first audio
 * stream, without the `ffmpeg` executable. Pure: the same options
 * always give the same arguments.
 *
 * @param audioPath - Audio file to measure.
 * @param silenceDb - Silence threshold in decibels.
 * @param silenceMinSeconds - Minimum silence in seconds that counts.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutwrightError} `CR-E3701` for a non-finite threshold or a
 *   non-positive minimum silence.
 */
export function buildSilenceDetectArgs(
  audioPath: string,
  silenceDb: number,
  silenceMinSeconds: number,
): string[] {
  if (!Number.isFinite(silenceDb)) {
    throw matchInputFailure(
      `Silence threshold must be a finite decibel value; got ${String(silenceDb)}.`,
      'Pass a silence threshold such as -40.',
      { silenceDb },
    );
  }
  if (!Number.isFinite(silenceMinSeconds) || silenceMinSeconds <= 0) {
    throw matchInputFailure(
      `Silence minimum must be a positive number of seconds; got ${String(silenceMinSeconds)}.`,
      'Pass a silence minimum such as 0.35.',
      { silenceMinSeconds },
    );
  }
  return [
    '-hide_banner',
    '-i',
    audioPath,
    '-map',
    '0:a:0',
    '-af',
    `silencedetect=noise=${String(silenceDb)}dB:d=${String(silenceMinSeconds)}`,
    '-f',
    'null',
    '-',
  ];
}

/** One measured silence span; `end` is null when silence runs to EOF. */
export interface SilenceSpan {
  /** Silence start in seconds. */
  start: number;
  /** Silence end in seconds, or null when it runs past the last line. */
  end: number | null;
}

/**
 * Pairs `silence_start` and `silence_end` lines from ffmpeg stderr into
 * silence spans, in order. An end line without a pending start is
 * dropped (ffmpeg can open with one), a second start while one is
 * pending keeps the first (the missed end belongs to the same
 * silence), and a start left open at the end of the log stays open
 * (`end: null`).
 *
 * @param lines - Stderr lines of one silencedetect run.
 * @returns The silence spans in order.
 */
export function parseSilenceLines(lines: readonly string[]): SilenceSpan[] {
  const spans: SilenceSpan[] = [];
  let pendingStart: number | undefined;
  for (const line of lines) {
    const startMatch = /silence_start:\s*([0-9]+(?:\.[0-9]+)?)/.exec(line);
    if (startMatch !== null) {
      // A second start while one is pending means the end line was
      // missed; keep the earliest start so the silence is not split.
      if (pendingStart === undefined) {
        const value = startMatch[1];
        if (value !== undefined) {
          pendingStart = Number(value);
        }
      }
      continue;
    }
    const endMatch = /silence_end:\s*([0-9]+(?:\.[0-9]+)?)/.exec(line);
    if (endMatch !== null && pendingStart !== undefined) {
      const value = endMatch[1];
      if (value !== undefined) {
        spans.push({ start: pendingStart, end: Number(value) });
      }
      pendingStart = undefined;
    }
  }
  if (pendingStart !== undefined) {
    spans.push({ start: pendingStart, end: null });
  }
  return spans;
}

/**
 * Turns silence spans into the speech bursts between them, from the
 * file start to `durationSeconds`. A silence with no end runs to the
 * duration, so trailing silence yields no trailing burst.
 *
 * @param silences - Silence spans in any order.
 * @param durationSeconds - Audio duration in seconds.
 * @returns The speech bursts in time order.
 */
export function speechBurstsFromSilences(
  silences: readonly SilenceSpan[],
  durationSeconds: number,
): SpeechBurst[] {
  const sorted = [...silences].sort((first, second) => first.start - second.start);
  const bursts: SpeechBurst[] = [];
  let cursor = 0;
  for (const silence of sorted) {
    if (silence.start > cursor) {
      bursts.push({ start: cursor, end: silence.start });
    }
    cursor = Math.max(cursor, silence.end ?? durationSeconds);
  }
  if (durationSeconds > cursor) {
    bursts.push({ start: cursor, end: durationSeconds });
  }
  return bursts.filter((burst) => burst.end > burst.start);
}

/**
 * Options handed to the speech-burst measure of one run.
 */
export interface MeasureSpeechBurstsOptions {
  /** Silence threshold in decibels for silencedetect. */
  silenceDb: number;
  /** Minimum silence in seconds that splits speech bursts. */
  silenceMinSeconds: number;
  /** Cancellation signal forwarded to the ffmpeg run. */
  signal: AbortSignal;
}

/**
 * Measures the speech bursts of one audio file from its level: the
 * real ffmpeg silencedetect measure by default, a fake in tests.
 */
export type MeasureSpeechBursts = (
  audioPath: string,
  options: MeasureSpeechBurstsOptions,
) => Promise<SpeechBurst[]>;

/**
 * The default burst measure: probe the duration, run silencedetect
 * under the node memory cap, and complement the silences.
 *
 * @param audioPath - Audio file to measure.
 * @param options - Silence threshold, minimum and cancellation signal.
 * @returns The speech bursts of the audio, in time order.
 * @throws {CutwrightError} From the media run or probe on failure.
 */
export async function measureSpeechBurstsWithFfmpeg(
  audioPath: string,
  options: MeasureSpeechBurstsOptions,
): Promise<SpeechBurst[]> {
  const probe = await probeMedia(audioPath, { signal: options.signal });
  const stderrLines: string[] = [];
  await run(
    'ffmpeg',
    buildSilenceDetectArgs(audioPath, options.silenceDb, options.silenceMinSeconds),
    {
      memoryMb: MATCH_TAKES_MEMORY_MB,
      signal: options.signal,
      onStderrLine: (line) => {
        stderrLines.push(line);
      },
    },
  );
  const silences = parseSilenceLines(stderrLines);
  // Without a probed duration the last measured silence end is the only
  // honest end for the final cursor; trailing speech after it is then
  // not offered, which the untimed assignment tolerates.
  const durationSeconds =
    probe.durationSeconds ??
    silences.reduce((latest, silence) => Math.max(latest, silence.end ?? silence.start), 0);
  return speechBurstsFromSilences(silences, durationSeconds);
}
