import { invalidFilterArgumentError } from './filters/errors.js';
import type { SilenceSpan } from './silence.js';
import type { EdgeWord } from './edges-types.js';
import {
  EDGE_FLOOR_PERCENTILE,
  EDGE_LEVEL_WINDOW_SECONDS,
  EDGE_QUIET_ABOVE_FLOOR_DB,
  EDGE_TAIL_HOLD_SECONDS,
  SILENT_LEVEL_DB,
} from './edges-types.js';

export function roundSeconds(seconds: number): number {
  return Number(seconds.toFixed(6));
}

/**
 * Asserts one seconds value is finite and at or above zero.
 *
 * @param value - Seconds to check.
 * @param label - Argument name for the message.
 */
export function assertSeconds(value: number, label: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw invalidFilterArgumentError(
      `${label} must be a finite number of seconds at or above zero; got ${String(value)}.`,
      `Pass ${label} as a finite number of seconds at or above zero.`,
    );
  }
}

/**
 * Validates and sorts aligned words by start time for the planner
 * and the checker, so callers may pass document order or any order.
 *
 * @param words - Words to check.
 * @returns The words in start order.
 */
export function sortedWords(words: readonly EdgeWord[]): EdgeWord[] {
  for (const [index, candidate] of words.entries()) {
    assertSeconds(candidate.startSeconds, `words[${String(index)}].startSeconds`);
    assertSeconds(candidate.endSeconds, `words[${String(index)}].endSeconds`);
    if (candidate.endSeconds < candidate.startSeconds) {
      throw invalidFilterArgumentError(
        `Word ${JSON.stringify(candidate.text)} ends (${String(candidate.endSeconds)} s) before it starts (${String(candidate.startSeconds)} s).`,
        'Pass aligned words whose end is at or after their start.',
      );
    }
  }
  return [...words].sort(
    (first, second) =>
      first.startSeconds - second.startSeconds || first.endSeconds - second.endSeconds,
  );
}

/**
 * Finds the speech span holding one instant, if any.
 *
 * @param spans - Speech spans in file order.
 * @param seconds - Instant in source seconds.
 * @returns The holding span, or undefined when the instant is silence.
 */
export function spanContaining(
  spans: readonly SilenceSpan[],
  seconds: number,
): SilenceSpan | undefined {
  return spans.find((span) => seconds >= span.startSeconds && seconds < span.endSeconds);
}

/**
 * Finds the first speech span overlapping a range, if any.
 *
 * @param spans - Speech spans in file order.
 * @param startSeconds - Range start in source seconds.
 * @param endSeconds - Range end in source seconds.
 * @returns The first overlapping span, or undefined.
 */
export function spanOverlapping(
  spans: readonly SilenceSpan[],
  startSeconds: number,
  endSeconds: number,
): SilenceSpan | undefined {
  return spans.find((span) => span.endSeconds > startSeconds && span.startSeconds < endSeconds);
}

/**
 * Reads one level window in dB: a null window (digital silence) and
 * any index outside the measured array read as -Infinity, so a
 * bound past the measured file never counts as sounding speech.
 *
 * @param levelsDb - Whole-file window levels in dB.
 * @param index - Window index to read.
 * @returns The window level in dB, or -Infinity for silence.
 */
export function levelAtDb(levelsDb: readonly (number | null)[], index: number): number {
  const level = levelsDb[index];
  return level !== null && level !== undefined && Number.isFinite(level) ? level : -Infinity;
}

/**
 * The kit quiet line for one whole-file level array: the
 * percentile-{@link EDGE_FLOOR_PERCENTILE} floor plus
 * {@link EDGE_QUIET_ABOVE_FLOOR_DB} dB. Silent windows enter the
 * percentile at {@link SILENT_LEVEL_DB}, matching the kit epsilon.
 *
 * @param levelsDb - Whole-file window levels in dB.
 * @returns The quiet line in dB; windows under it count as quiet.
 */
export function levelQuietDb(levelsDb: readonly (number | null)[]): number {
  const sortedLevels = levelsDb
    .map((level) => (level !== null && Number.isFinite(level) ? level : SILENT_LEVEL_DB))
    .sort((first, second) => first - second);
  const firstLevel = sortedLevels[0];
  if (firstLevel === undefined) {
    return SILENT_LEVEL_DB + EDGE_QUIET_ABOVE_FLOOR_DB;
  }
  const rank = (EDGE_FLOOR_PERCENTILE / 100) * (sortedLevels.length - 1);
  const lowerIndex = Math.floor(rank);
  const upperIndex = Math.ceil(rank);
  const lowerLevel = sortedLevels[lowerIndex] ?? firstLevel;
  const upperLevel = sortedLevels[upperIndex] ?? lowerLevel;
  const floorDb = lowerLevel + (upperLevel - lowerLevel) * (rank - lowerIndex);
  return floorDb + EDGE_QUIET_ABOVE_FLOOR_DB;
}

/**
 * Whether windows `index` onward hold the kit quiet hold: the
 * first {@link EDGE_TAIL_HOLD_SECONDS} of windows all sit under
 * the quiet line (a missing window past the array counts quiet).
 *
 * @param levelsDb - Whole-file window levels in dB.
 * @param quietDb - The kit quiet line in dB.
 * @param index - First window of the candidate hold.
 * @param windowSeconds - Level window length in seconds.
 * @returns True when the whole hold is quiet.
 */
export function hasQuietHold(
  levelsDb: readonly (number | null)[],
  quietDb: number,
  index: number,
  windowSeconds: number,
): boolean {
  const holdWindows = Math.max(1, Math.round(EDGE_TAIL_HOLD_SECONDS / windowSeconds));
  for (let offset = 0; offset < holdWindows; offset += 1) {
    if (levelAtDb(levelsDb, index + offset) >= quietDb) {
      return false;
    }
  }
  return true;
}

/**
 * One kit level walk result: the window the walk stopped at and
 * whether it stopped on measured quiet rather than on its bound.
 * An unresolved walk means no quiet window exists before the
 * bounding word, so callers fall back to the aligner word bounds
 * and the kit guards decide the edge.
 */
export interface LevelWalk {
  /** First window index after the walk's quiet (onset) or decay start window (decay). */
  index: number;
  /** True when the walk stopped on a quiet window, false at its bound. */
  resolved: boolean;
}

/**
 * Walks level windows back from one instant until a quiet window,
 * the kit in-edge walk: starts at the window holding
 * `fromSeconds` and steps back while windows sound, never before
 * the window holding `boundSeconds`.
 *
 * @param levelsDb - Whole-file window levels in dB.
 * @param quietDb - The kit quiet line in dB.
 * @param fromSeconds - Instant the walk starts from, in seconds.
 * @param boundSeconds - Earliest instant the walk may reach, in seconds.
 * @param windowSeconds - Level window length in seconds.
 * @returns The onset window index (first sounding window) and resolution.
 */
export function kitOnsetWindow(
  levelsDb: readonly (number | null)[],
  quietDb: number,
  fromSeconds: number,
  boundSeconds: number,
  windowSeconds: number,
): LevelWalk {
  const boundIndex = Math.floor(boundSeconds / windowSeconds);
  let index = Math.floor(fromSeconds / windowSeconds);
  while (index > boundIndex && levelAtDb(levelsDb, index) > quietDb) {
    index -= 1;
  }
  return { index: index + 1, resolved: levelAtDb(levelsDb, index) <= quietDb };
}

/**
 * Walks level windows forward from one instant until the quiet
 * hold proves decay, the kit out-edge walk: starts one window
 * after `fromSeconds` and steps forward while the hold is not
 * fully quiet, never reaching the window before `boundSeconds`.
 *
 * @param levelsDb - Whole-file window levels in dB.
 * @param quietDb - The kit quiet line in dB.
 * @param fromSeconds - Instant the walk starts from, in seconds.
 * @param boundSeconds - Word the walk may never reach, in seconds.
 * @param windowSeconds - Level window length in seconds.
 * @returns The decay window index and whether the hold was found.
 */
export function kitDecayWindow(
  levelsDb: readonly (number | null)[],
  quietDb: number,
  fromSeconds: number,
  boundSeconds: number,
  windowSeconds: number,
): LevelWalk {
  let index = Math.floor(fromSeconds / windowSeconds) + 1;
  const lastIndex = Math.floor(boundSeconds / windowSeconds) - 1;
  while (index < lastIndex && !hasQuietHold(levelsDb, quietDb, index, windowSeconds)) {
    index += 1;
  }
  return { index, resolved: index < lastIndex };
}

/**
 * Validates the level-window options shared by the planner and
 * checker and resolves the window length, so both report the same
 * invalid-window error.
 *
 * @param levelsDb - Whole-file window levels, when measured.
 * @param windowSeconds - Requested window length in seconds.
 * @returns The window length the walks use.
 * @throws {CutroomError} `CR-E3003` for a non-positive window.
 */
export function resolveLevelWindowSeconds(
  levelsDb: readonly (number | null)[] | undefined,
  windowSeconds: number | undefined,
): number {
  const resolvedWindowSeconds = windowSeconds ?? EDGE_LEVEL_WINDOW_SECONDS;
  if (
    levelsDb !== undefined &&
    levelsDb.length > 0 &&
    (!Number.isFinite(resolvedWindowSeconds) || resolvedWindowSeconds <= 0)
  ) {
    throw invalidFilterArgumentError(
      `Level window must be a positive number of seconds; got ${String(resolvedWindowSeconds)}.`,
      'Pass a positive level window in seconds.',
    );
  }
  return resolvedWindowSeconds;
}

/**
 * Plans the measured edges of picked choices. With level windows
 * measured (the production path) it uses the `edges.py` walks on
 * 20 ms RMS windows: the in edge walks back
 * from the pick start to the onset and keeps the lead, never
 * entering the previous spoken word. A separate breath can
 * shorten the lead to the quiet after it. The out edge follows the
 * measured decay of the last word, never reaching the next spoken
 * word. An untimed take (no aligned words inside the pick) decays
 * from 0.3 s before its end, like the kit `(untimed)` fallback.
 * Without level windows it falls back to the `silencedetect`
 * speech spans, whose measured bounds win over the aligner word
 * bounds (a stretched aligner end must never move an edge).
 *
 * @param choices - Picked ranges, in segment order.
 * @param words - Aligned words of the source file.
 * @param silences - Silence spans of the source file.
 * @param durationSeconds - File duration in seconds.
 * @param options - Lead override and level windows; defaults to
 *   {@link EDGE_LEAD_SECONDS} and the span fallback.
 * @returns One planned edge pair per choice, in input order.
 * @throws {CutroomError} `CR-E3003` for an invalid range, word,
 *   duration, lead or level window.
 */
