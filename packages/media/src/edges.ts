import { createReadStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afade } from './filters/audio.js';
import { invalidFilterArgumentError } from './filters/errors.js';
import { SILENCE_MEMORY_MB, measureRmsDb, speechSpansFromSilences } from './silence.js';
import type { SilenceSpan } from './silence.js';
import { run } from './spawn.js';

/**
 * Measured cut edges on the raw microphone audio (task P4.03), ported
 * from the Studio series kit `edges.py`: for each picked range, `in`
 * is the start of the quiet stretch just before the first word and
 * `out` is where the last word has decayed into the room floor, and
 * neither edge may run into a word outside the take. The kit caught
 * a pick that ran into a spoken verdict and a take that started on
 * the countdown (EDITING_PLAYBOOK 2026-11-14); cuts that are not
 * clean were the owner's 2026-11-27 complaint on reels 14 and 15, so
 * every edge here is proved against measured silence before audio
 * is joined, and a spoken verdict on camera never replaces the
 * owner's saved choices as the source of the range (2026-11-06).
 *
 * The planner uses the kit's walks on 20 ms RMS level
 * windows ({@link measureLevelWindowsDb}): the in edge walks back
 * from the pick start until a window at or under the quiet line
 * (`floor + 9 dB`, the kit percentile-8 floor), keeps the 0.06 s
 * lead unless it clips a separate breath, and never enters the
 * previous spoken word; the out edge
 * walks forward from the last word until 0.10 s of windows sit
 * under the quiet line, keeps 0.04 s past the decay, and never
 * reaches the next spoken word. Level windows resolve the ~40 ms
 * gaps between back-to-back takes that the 0.12 s `silencedetect`
 * spans of `silence.ts` merge into one speech span, and the
 * measured decay wins over an aligner word end that stretches
 * past the sound (reel 15, fix round). When a measurement carries
 * no level windows the planner and checker fall back to the
 * `silencedetect` speech spans, with the measured span bounds
 * still winning over the aligner word bounds. A requested edge
 * that cuts a measured word, sits inside sounding speech, or lets
 * a breath burst across it is reported by {@link checkEdgeSilence}
 * as an {@link EdgeViolation}; the node turns the first violation
 * into `CR-E3301` with an RMS edge trace from
 * {@link measureEdgeTrace} (the kit's printed trace).
 */

/** Finding code for a cut edge that does not sit in measured silence. */
export const EDGE_SILENCE_CODE = 'CR-E3301' as const;

/** Level window of the kit edge trace, in seconds (`edges.py` WIN). */
export const EDGE_LEVEL_WINDOW_SECONDS = 0.02;

/** Silence kept before the first word onset, in seconds (kit LEAD). */
export const EDGE_LEAD_SECONDS = 0.06;

/** Guard kept after the previous spoken word at the in edge (kit `lo + 0.02`). */
export const EDGE_IN_GUARD_SECONDS = 0.02;

/** Decay kept past the last offset, and guard before the next word (kit `+ 0.04` / `- 0.04`). */
export const EDGE_OUT_GUARD_SECONDS = 0.04;

/** Quiet hold that proves the last word decayed, in seconds (kit `TAIL_HOLD`). */
export const EDGE_TAIL_HOLD_SECONDS = 0.1;

/** Room-floor percentile of the whole-file levels (kit `percentile(lv, 8)`). */
export const EDGE_FLOOR_PERCENTILE = 8;

/** Quiet line offset above the room floor, in dB (kit `FLOOR_DB`). */
export const EDGE_QUIET_ABOVE_FLOOR_DB = 9;

/**
 * Sample rate of the mono decode behind {@link measureLevelWindowsDb}:
 * 48 kHz, the rate every cut-reel clip intermediate already carries,
 * so one 20 ms window is exactly 960 samples.
 */
export const EDGE_LEVEL_SAMPLE_RATE_HZ = 48_000;

/**
 * Level of an exactly silent window in dB for percentile purposes:
 * the kit adds a `1e-9` epsilon before the logarithm, which puts
 * digital silence at -180 dB.
 */
const SILENT_LEVEL_DB = -180;

/** Join fade at every cut, in seconds: 8 ms removes the splice click without eating a word onset. */
export const JOIN_FADE_SECONDS = 0.008;

/** Boundary tolerance in seconds: frame-quantized edges land within a millisecond of a span edge. */
const EDGE_EPSILON_SECONDS = 0.001;

/** Pick look-back for the previous word, in seconds (kit `end < s - 0.005`). */
const PREVIOUS_WORD_LOOKBACK_SECONDS = 0.005;

/** Pick look-ahead for the next word, in seconds (kit `start >= e - 0.02`). */
const NEXT_WORD_LOOKAHEAD_SECONDS = 0.02;

/**
 * One aligned word in source seconds, as the align node writes it.
 */
export interface EdgeWord {
  /** Spoken word text, carried into violations that name the word. */
  text: string;
  /** Word start in source seconds. */
  startSeconds: number;
  /** Word end in source seconds. */
  endSeconds: number;
}

/**
 * One picked range from the owner's choices: the segment span before
 * edge measurement. Skipped lines never reach the planner.
 */
export interface ChoiceRange {
  /** Segment id the choice belongs to, such as `L01`. */
  id: string;
  /** Picked range start in source seconds. */
  startSeconds: number;
  /** Picked range end in source seconds. */
  endSeconds: number;
}

/**
 * Options for {@link planChoiceEdges}.
 */
export interface PlanChoiceEdgesOptions {
  /** Silence kept before the first onset in seconds; defaults to {@link EDGE_LEAD_SECONDS}. */
  leadSeconds?: number;
  /**
   * Whole-file 20 ms RMS levels in dB (null for a silent window), as
   * {@link measureLevelWindowsDb} returns them. When present and
   * non-empty the planner walks the kit level algorithm; without
   * them it falls back to the `silencedetect` speech spans.
   */
  levelWindowsDb?: readonly (number | null)[] | undefined;
  /** Length of one level window in seconds; defaults to {@link EDGE_LEVEL_WINDOW_SECONDS}. */
  levelWindowSeconds?: number | undefined;
}

/**
 * One choice with its measured edges: the edges sit in the silence
 * before the first onset and after the last offset unless a guard
 * (previous or next word) clamped them, which the checker then
 * flags instead of quietly joining mid-word.
 */
export interface PlannedChoiceEdge {
  /** Segment id of the choice. */
  id: string;
  /** Planned in edge in source seconds. */
  inSeconds: number;
  /** Planned out edge in source seconds. */
  outSeconds: number;
  /** First onset the in edge came from, in source seconds. */
  onsetSeconds: number;
  /** Last offset the out edge came from, in source seconds. */
  offsetSeconds: number;
  /** End of the last word before the pick, or 0 when there is none. */
  previousWordEndSeconds: number;
  /** Start of the first word after the pick, or the file duration. */
  nextWordStartSeconds: number;
}

/**
 * Why an edge failed the measured-silence proof.
 */
export type EdgeViolationReason =
  'clipped-onset' | 'clipped-tail' | 'word-across-join' | 'burst-across-join' | 'edges-cross';

/**
 * One edge that does not sit in measured silence: the segment and
 * side, what crossed the join, and the word when a spoken word is
 * the cause (a verdict after the take is the kit's named case).
 */
export interface EdgeViolation {
  /** Segment id whose edge failed. */
  segmentId: string;
  /** Source file the segment cuts from. */
  sourcePath: string;
  /** Which edge failed. */
  side: 'in' | 'out';
  /** What crossed the join. */
  reason: EdgeViolationReason;
  /** Edge time in source seconds. */
  edgeSeconds: number;
  /** Spoken word across the join, when a word is the cause. */
  wordText?: string;
}

/**
 * One segment edge pair to prove, in source seconds.
 */
export interface EdgeCheckSegment {
  /** Segment id, such as `L01`. */
  id: string;
  /** Source file the segment cuts from; keys the measurement map. */
  sourcePath: string;
  /** Segment in edge in source seconds. */
  inSeconds: number;
  /** Segment out edge in source seconds. */
  outSeconds: number;
}

/**
 * The measurement of one source file the edge proof consumes: its
 * silence spans, its aligned words and its duration in seconds.
 */
export interface EdgeSourceMeasurement {
  /** Silence spans in seconds, in file order. */
  silences: readonly SilenceSpan[];
  /** Aligned words in source seconds, any order. */
  words: readonly EdgeWord[];
  /** File duration in seconds. */
  durationSeconds: number;
  /**
   * Whole-file RMS level windows in dB (null for a silent window),
   * `levelWindowsDb[i]` covering `[i * window, (i + 1) * window)`.
   * When present and non-empty the planner and checker measure
   * edges on these windows (the kit algorithm) instead of the
   * coarse `silencedetect` spans; measure with
   * {@link measureLevelWindowsDb}.
   */
  levelWindowsDb?: readonly (number | null)[] | undefined;
  /** Length of one level window in seconds; defaults to {@link EDGE_LEVEL_WINDOW_SECONDS}. */
  levelWindowSeconds?: number | undefined;
}

/**
 * Options for {@link measureEdgeTrace}.
 */
export interface MeasureEdgeTraceOptions {
  /** Trace window in seconds; defaults to {@link EDGE_LEVEL_WINDOW_SECONDS}. */
  windowSeconds?: number;
  /** Memory cap in megabytes; defaults to the silence measurement cap. */
  memoryMb?: number;
  /** Cancellation signal forwarded to the RMS measurements. */
  signal?: AbortSignal;
}

/**
 * Options for {@link buildLevelWindowsMeasureArgs}.
 */
export interface BuildLevelWindowsMeasureArgsOptions {
  /** Media file to measure, exactly as passed to ffmpeg. */
  inputPath: string;
  /** Raw PCM output file of the decode; the caller owns and removes it. */
  outputPath: string;
  /** Decode sample rate in hertz; defaults to {@link EDGE_LEVEL_SAMPLE_RATE_HZ}. */
  sampleRateHz?: number;
}

/**
 * Options for {@link measureLevelWindowsDb}: the shared spawn
 * controls of the silence measurement, plus the window length.
 */
export interface MeasureLevelWindowsOptions {
  /** Window length in seconds; defaults to {@link EDGE_LEVEL_WINDOW_SECONDS}. */
  windowSeconds?: number;
  /** Memory cap in megabytes; defaults to the silence measurement cap. */
  memoryMb?: number;
  /** Cancellation signal forwarded to the capped decode. */
  signal?: AbortSignal;
}

/**
 * Rounds seconds to microseconds so planned edges and filter times
 * are byte-stable for identical inputs (constitution C3).
 *
 * @param seconds - Seconds to round.
 * @returns The rounded seconds.
 */
function roundSeconds(seconds: number): number {
  return Number(seconds.toFixed(6));
}

/**
 * Asserts one seconds value is finite and at or above zero.
 *
 * @param value - Seconds to check.
 * @param label - Argument name for the message.
 */
function assertSeconds(value: number, label: string): void {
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
function sortedWords(words: readonly EdgeWord[]): EdgeWord[] {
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
function spanContaining(spans: readonly SilenceSpan[], seconds: number): SilenceSpan | undefined {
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
function spanOverlapping(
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
function levelAtDb(levelsDb: readonly (number | null)[], index: number): number {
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
function levelQuietDb(levelsDb: readonly (number | null)[]): number {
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
function hasQuietHold(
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
interface LevelWalk {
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
function kitOnsetWindow(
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
function kitDecayWindow(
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
function resolveLevelWindowSeconds(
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
export function planChoiceEdges(
  choices: readonly ChoiceRange[],
  words: readonly EdgeWord[],
  silences: readonly SilenceSpan[],
  durationSeconds: number,
  options: PlanChoiceEdgesOptions = {},
): PlannedChoiceEdge[] {
  assertSeconds(durationSeconds, 'durationSeconds');
  const leadSeconds = options.leadSeconds ?? EDGE_LEAD_SECONDS;
  assertSeconds(leadSeconds, 'leadSeconds');
  const orderedWords = sortedWords(words);
  const level = levelMeasurementFor(
    {
      durationSeconds,
      levelWindowsDb: options.levelWindowsDb,
      levelWindowSeconds: options.levelWindowSeconds,
    },
    orderedWords,
  );
  const speechSpans = speechSpansFromSilences(silences, durationSeconds);
  return choices.map((choice) => {
    if (choice.id.trim() === '') {
      throw invalidFilterArgumentError(
        'A choice range needs a segment id.',
        'Pass the segment id of every picked range.',
      );
    }
    assertSeconds(choice.startSeconds, `choice ${choice.id} startSeconds`);
    assertSeconds(choice.endSeconds, `choice ${choice.id} endSeconds`);
    if (choice.endSeconds <= choice.startSeconds || choice.endSeconds > durationSeconds) {
      throw invalidFilterArgumentError(
        `Choice "${choice.id}" range ${String(choice.startSeconds)}-${String(choice.endSeconds)} s is outside its ${String(durationSeconds)} s file.`,
        'Pass picked ranges inside the measured file, with the end after the start.',
      );
    }
    // The kit guards: the previous word's end bounds the in edge
    // and the next word's start bounds the out edge, so a verdict
    // spoken right before or after the take stays outside.
    const previousWord = [...orderedWords]
      .reverse()
      .find(
        (candidate) => candidate.endSeconds < choice.startSeconds - PREVIOUS_WORD_LOOKBACK_SECONDS,
      );
    const previousWordEndSeconds = previousWord?.endSeconds ?? 0;
    const nextWord = orderedWords.find(
      (candidate) =>
        candidate.startSeconds >= choice.endSeconds - NEXT_WORD_LOOKAHEAD_SECONDS &&
        candidate.startSeconds > choice.startSeconds,
    );
    const nextWordStartSeconds = nextWord?.startSeconds ?? durationSeconds;
    const insideWords = orderedWords.filter(
      (candidate) =>
        candidate.startSeconds >= choice.startSeconds - NEXT_WORD_LOOKAHEAD_SECONDS &&
        candidate.startSeconds <= choice.endSeconds + NEXT_WORD_LOOKAHEAD_SECONDS,
    );
    const firstInsideWord = insideWords[0];
    const lastInsideWord = insideWords.at(-1);
    if (level !== undefined) {
      const { levelsDb, quietDb, windowSeconds } = level;
      // Kit level walks (`edges.py`): the onset walk starts at the
      // pick start and the decay walk at the last word start (or
      // 0.3 s before the pick end for an untimed take), each bound
      // by the neighbouring spoken words. The measured decay wins
      // over a stretched aligner word end, and back-to-back takes
      // keep their guard edges in the unresolved gap.
      const onsetWalk = kitOnsetWindow(
        levelsDb,
        quietDb,
        choice.startSeconds,
        previousWordEndSeconds,
        windowSeconds,
      );
      const decayFromSeconds = lastInsideWord?.startSeconds ?? Math.max(0, choice.endSeconds - 0.3);
      const decayWalk = kitDecayWindow(
        levelsDb,
        quietDb,
        decayFromSeconds,
        nextWordStartSeconds,
        windowSeconds,
      );
      const levelOnsetSeconds = roundSeconds(onsetWalk.index * windowSeconds);
      const levelOffsetSeconds = roundSeconds(decayWalk.index * windowSeconds);
      const guardedInSeconds = roundSeconds(
        Math.max(previousWordEndSeconds + EDGE_IN_GUARD_SECONDS, levelOnsetSeconds - leadSeconds),
      );
      const clippedRun =
        onsetWalk.resolved && firstInsideWord !== undefined
          ? untimedRunAt(level, guardedInSeconds)
          : undefined;
      // Use the quiet after a clipped breath only when it still precedes the onset.
      const quietInSeconds =
        clippedRun === undefined
          ? guardedInSeconds
          : Math.max(clippedRun.endSeconds, roundSeconds(clippedRun.endSeconds));
      return {
        id: choice.id,
        inSeconds: quietInSeconds < levelOnsetSeconds ? quietInSeconds : guardedInSeconds,
        outSeconds: roundSeconds(
          Math.min(
            levelOffsetSeconds + EDGE_OUT_GUARD_SECONDS,
            nextWordStartSeconds - EDGE_OUT_GUARD_SECONDS,
          ),
        ),
        onsetSeconds: levelOnsetSeconds,
        offsetSeconds: levelOffsetSeconds,
        previousWordEndSeconds,
        nextWordStartSeconds,
      };
    }
    // Span fallback: the measured speech span bounds win over the
    // aligner word bounds. Aligned words can stretch past the
    // measured decay (reel 15 words ending over a second after the
    // sound died), and trusting that end capped the out edge
    // inside the stretched word; the aligner bound is only the
    // fallback when no span holds the word.
    const onsetSeconds =
      firstInsideWord !== undefined
        ? (spanContaining(speechSpans, firstInsideWord.startSeconds)?.startSeconds ??
          firstInsideWord.startSeconds)
        : (spanOverlapping(speechSpans, choice.startSeconds, choice.endSeconds)?.startSeconds ??
          choice.startSeconds);
    const offsetSeconds =
      lastInsideWord !== undefined
        ? (spanContaining(speechSpans, lastInsideWord.startSeconds)?.endSeconds ??
          lastInsideWord.endSeconds)
        : (spanOverlapping(
            speechSpans,
            Math.max(choice.startSeconds, choice.endSeconds - 0.3),
            choice.endSeconds,
          )?.endSeconds ?? choice.endSeconds);
    return {
      id: choice.id,
      inSeconds: roundSeconds(
        Math.max(previousWordEndSeconds + EDGE_IN_GUARD_SECONDS, onsetSeconds - leadSeconds),
      ),
      outSeconds: roundSeconds(
        Math.min(
          offsetSeconds + EDGE_OUT_GUARD_SECONDS,
          nextWordStartSeconds - EDGE_OUT_GUARD_SECONDS,
        ),
      ),
      onsetSeconds,
      offsetSeconds,
      previousWordEndSeconds,
      nextWordStartSeconds,
    };
  });
}

/**
 * Builds one violation, attaching the word only when one caused it
 * (exact optional fields keep the finding data shape honest).
 *
 * @param segment - Segment being proved.
 * @param side - Edge that failed.
 * @param reason - What crossed the join.
 * @param edgeSeconds - Edge time in source seconds.
 * @param wordText - Spoken word across the join, when applicable.
 * @returns The violation.
 */
function edgeViolation(
  segment: EdgeCheckSegment,
  side: 'in' | 'out',
  reason: EdgeViolationReason,
  edgeSeconds: number,
  wordText?: string,
): EdgeViolation {
  return {
    segmentId: segment.id,
    sourcePath: segment.sourcePath,
    side,
    reason,
    edgeSeconds,
    ...(wordText === undefined ? {} : { wordText }),
  };
}

/**
 * One aligned word with its measured bounds: the aligner interval
 * trimmed by the kit onset and decay walks, or the aligner bound
 * itself where a walk found no quiet window before the
 * neighbouring word (back-to-back takes).
 */
interface EffectiveWordInterval {
  /** The aligned word this interval measures. */
  word: EdgeWord;
  /** Measured word start in source seconds. */
  startSeconds: number;
  /** Measured word end (decay point) in source seconds. */
  endSeconds: number;
}

/**
 * The resolved level measurement of one source file: its
 * loud-window runs and every word's measured interval.
 */
interface LevelMeasurement {
  /** Whole-file window levels in dB. */
  levelsDb: readonly (number | null)[];
  /** Level window length in seconds. */
  windowSeconds: number;
  /** The kit quiet line in dB. */
  quietDb: number;
  /** Contiguous loud-window runs in file order. */
  loudRuns: SilenceSpan[];
  /** Measured interval per aligned word, in start order. */
  effectiveWords: EffectiveWordInterval[];
}

/**
 * Resolves the level measurement of one source, when it carries
 * level windows: loud runs are the contiguous windows over the
 * quiet line, and each word's measured interval comes from the
 * same onset and decay walks the planner uses, bounded by the
 * neighbouring aligner words. A word whose decay was measured
 * ends at the decay point even when the aligner stretches past
 * it; a word with no quiet window before its neighbour keeps its
 * aligner end, so the kit guard edges in a 40 ms gap still pass.
 *
 * @param measurement - Duration and level windows of one source file.
 * @param orderedWords - Aligned words in start order.
 * @returns The resolved level measurement, or undefined in span mode.
 * @throws {CutroomError} `CR-E3003` for an invalid level window.
 */
function levelMeasurementFor(
  measurement: Pick<
    EdgeSourceMeasurement,
    'durationSeconds' | 'levelWindowsDb' | 'levelWindowSeconds'
  >,
  orderedWords: readonly EdgeWord[],
): LevelMeasurement | undefined {
  const levelsDb = measurement.levelWindowsDb;
  if (levelsDb === undefined || levelsDb.length === 0) {
    return undefined;
  }
  const windowSeconds = resolveLevelWindowSeconds(levelsDb, measurement.levelWindowSeconds);
  const quietDb = levelQuietDb(levelsDb);
  const loudRuns: SilenceSpan[] = [];
  let runStartIndex: number | undefined;
  for (let index = 0; index < levelsDb.length; index += 1) {
    const isLoud = levelAtDb(levelsDb, index) > quietDb;
    if (isLoud && runStartIndex === undefined) {
      runStartIndex = index;
    } else if (!isLoud && runStartIndex !== undefined) {
      loudRuns.push({
        startSeconds: runStartIndex * windowSeconds,
        endSeconds: index * windowSeconds,
      });
      runStartIndex = undefined;
    }
  }
  if (runStartIndex !== undefined) {
    loudRuns.push({
      startSeconds: runStartIndex * windowSeconds,
      endSeconds: levelsDb.length * windowSeconds,
    });
  }
  const effectiveWords = orderedWords.map((candidate, wordIndex) => {
    const previousWordEndSeconds = orderedWords[wordIndex - 1]?.endSeconds ?? 0;
    const nextWordStartSeconds =
      orderedWords[wordIndex + 1]?.startSeconds ?? measurement.durationSeconds;
    const onsetWalk = kitOnsetWindow(
      levelsDb,
      quietDb,
      candidate.startSeconds,
      previousWordEndSeconds,
      windowSeconds,
    );
    const decayWalk = kitDecayWindow(
      levelsDb,
      quietDb,
      candidate.startSeconds,
      nextWordStartSeconds,
      windowSeconds,
    );
    const startSeconds = onsetWalk.resolved
      ? onsetWalk.index * windowSeconds
      : candidate.startSeconds;
    let endSeconds = decayWalk.resolved ? decayWalk.index * windowSeconds : candidate.endSeconds;
    // A word shorter than one window can resolve an onset after
    // its decay; keep the aligner end so the interval never inverts.
    if (endSeconds < startSeconds) {
      endSeconds = candidate.endSeconds;
    }
    return { word: candidate, startSeconds, endSeconds };
  });
  return { levelsDb, windowSeconds, quietDb, loudRuns, effectiveWords };
}

/**
 * An edge clips untimed audio when it lands in a loud run that
 * contains no part of a measured word. A continuous run can
 * carry across the guard gap between back-to-back words.
 *
 * @param level - Resolved level measurement of the source.
 * @param edgeSeconds - Edge time in source seconds.
 * @returns The loud run cut by the edge, when it is separate from any word.
 */
function untimedRunAt(level: LevelMeasurement, edgeSeconds: number): SilenceSpan | undefined {
  // Rounded cut times and window boundaries can differ by one floating-point step.
  const edgeRun = spanContaining(level.loudRuns, edgeSeconds + edgeSeconds * Number.EPSILON);
  return edgeRun !== undefined &&
    !level.effectiveWords.some(
      (candidate) =>
        candidate.endSeconds > edgeRun.startSeconds && candidate.startSeconds < edgeRun.endSeconds,
    )
    ? edgeRun
    : undefined;
}

/**
 * Proves one segment against a resolved level measurement: an
 * edge inside a measured word interval cuts that word (a stretched
 * aligner end does not count, the decay point does), an edge in
 * a loud run separate from any word clips the run, and a whole
 * loud run kept before the first word or after the last word's
 * decay is a breath across the join.
 *
 * @param segment - Segment being proved (edges do not cross).
 * @param level - Resolved level measurement of its source.
 * @returns The segment's violations, in edge order (in before out).
 */
function checkLevelSegment(segment: EdgeCheckSegment, level: LevelMeasurement): EdgeViolation[] {
  const violations: EdgeViolation[] = [];
  const overlapping = level.effectiveWords.filter(
    (candidate) =>
      candidate.endSeconds > segment.inSeconds + EDGE_EPSILON_SECONDS &&
      candidate.startSeconds < segment.outSeconds - EDGE_EPSILON_SECONDS,
  );
  const firstInterval = overlapping[0];
  const lastInterval = overlapping.at(-1);
  const inWord = level.effectiveWords.find(
    (candidate) =>
      candidate.startSeconds < segment.inSeconds - EDGE_EPSILON_SECONDS &&
      candidate.endSeconds > segment.inSeconds + EDGE_EPSILON_SECONDS,
  );
  if (inWord !== undefined) {
    violations.push(
      edgeViolation(segment, 'in', 'word-across-join', segment.inSeconds, inWord.word.text),
    );
  } else if (untimedRunAt(level, segment.inSeconds) !== undefined) {
    violations.push(edgeViolation(segment, 'in', 'clipped-onset', segment.inSeconds));
  } else if (firstInterval !== undefined) {
    const targetRun = level.loudRuns.find(
      (run) =>
        run.endSeconds > firstInterval.startSeconds && run.startSeconds < firstInterval.endSeconds,
    );
    const burst =
      targetRun === undefined
        ? undefined
        : level.loudRuns.find(
            (run) =>
              run !== targetRun &&
              run.startSeconds >= segment.inSeconds - EDGE_EPSILON_SECONDS &&
              run.endSeconds <= targetRun.startSeconds + EDGE_EPSILON_SECONDS,
          );
    if (burst !== undefined) {
      violations.push(edgeViolation(segment, 'in', 'burst-across-join', segment.inSeconds));
    }
  }
  const outWord = level.effectiveWords.find(
    (candidate) =>
      candidate.startSeconds < segment.outSeconds - EDGE_EPSILON_SECONDS &&
      candidate.endSeconds > segment.outSeconds + EDGE_EPSILON_SECONDS,
  );
  if (outWord !== undefined) {
    violations.push(
      edgeViolation(segment, 'out', 'word-across-join', segment.outSeconds, outWord.word.text),
    );
  } else if (untimedRunAt(level, segment.outSeconds) !== undefined) {
    violations.push(edgeViolation(segment, 'out', 'clipped-tail', segment.outSeconds));
  } else if (lastInterval !== undefined) {
    const burst = level.loudRuns.find(
      (run) =>
        run.startSeconds >= lastInterval.endSeconds - EDGE_EPSILON_SECONDS &&
        run.endSeconds <= segment.outSeconds + EDGE_EPSILON_SECONDS &&
        run.startSeconds < segment.outSeconds - EDGE_EPSILON_SECONDS,
    );
    if (burst !== undefined) {
      violations.push(edgeViolation(segment, 'out', 'burst-across-join', segment.outSeconds));
    }
  }
  return violations;
}

/**
 * Proves segment edges against measured silence on the raw mic: an
 * edge inside speech clips an onset or a tail, a word crossing the
 * edge puts a verdict or stray word across the join, and a separate
 * speech burst between the edge and the nearest picked word is a
 * breath or click crossing the join. Edges the planner placed in
 * real silence pass; edges clamped by a neighbouring word fail
 * here instead of joining mid-word. Measurements carrying level
 * windows are proved on the measured word intervals (see
 * {@link checkLevelSegment}); measurements without them keep the
 * `silencedetect` span proof, where a word interval only counts
 * across an edge that also sits inside measured speech, so a
 * stretched aligner end over measured silence still passes.
 *
 * @param segments - Segment edge pairs to prove.
 * @param measurementsBySourcePath - Measurement per source file path.
 * @returns Every violation found, in segment order (in before out).
 * @throws {CutroomError} `CR-E3003` when a segment has no
 *   measurement or invalid times, or a word or duration is invalid.
 */
export function checkEdgeSilence(
  segments: readonly EdgeCheckSegment[],
  measurementsBySourcePath: ReadonlyMap<string, EdgeSourceMeasurement>,
): EdgeViolation[] {
  const violations: EdgeViolation[] = [];
  for (const segment of segments) {
    assertSeconds(segment.inSeconds, `segment ${segment.id} inSeconds`);
    assertSeconds(segment.outSeconds, `segment ${segment.id} outSeconds`);
    const measurement = measurementsBySourcePath.get(segment.sourcePath);
    if (measurement === undefined) {
      throw invalidFilterArgumentError(
        `Segment "${segment.id}" has no edge measurement for source file ${segment.sourcePath}.`,
        'Measure the segment source file before proving its cut edges.',
      );
    }
    assertSeconds(measurement.durationSeconds, `segment ${segment.id} durationSeconds`);
    if (segment.inSeconds >= segment.outSeconds) {
      violations.push(edgeViolation(segment, 'in', 'edges-cross', segment.inSeconds));
      continue;
    }
    const orderedWords = sortedWords(measurement.words);
    const level = levelMeasurementFor(measurement, orderedWords);
    if (level !== undefined) {
      violations.push(...checkLevelSegment(segment, level));
      continue;
    }
    const speechSpans = speechSpansFromSilences(measurement.silences, measurement.durationSeconds);
    const overlappingWords = orderedWords.filter(
      (candidate) =>
        candidate.endSeconds > segment.inSeconds + EDGE_EPSILON_SECONDS &&
        candidate.startSeconds < segment.outSeconds - EDGE_EPSILON_SECONDS,
    );
    const firstWord = overlappingWords[0];
    const lastWord = overlappingWords.at(-1);
    const targetSpan =
      (firstWord === undefined ? undefined : spanContaining(speechSpans, firstWord.startSeconds)) ??
      speechSpans.find(
        (span) => span.endSeconds > segment.inSeconds && span.startSeconds < segment.outSeconds,
      );
    const inWord = orderedWords.find(
      (candidate) =>
        candidate.startSeconds < segment.inSeconds - EDGE_EPSILON_SECONDS &&
        candidate.endSeconds > segment.inSeconds + EDGE_EPSILON_SECONDS,
    );
    // A word only crosses the join when measured speech also
    // crosses it: an aligner interval stretched over measured
    // silence (the word already decayed) must not flag the edge.
    const inSpeech = speechSpans.some(
      (span) =>
        segment.inSeconds >= span.startSeconds - EDGE_EPSILON_SECONDS &&
        segment.inSeconds < span.endSeconds - EDGE_EPSILON_SECONDS,
    );
    if (inWord !== undefined && inSpeech) {
      violations.push(
        edgeViolation(segment, 'in', 'word-across-join', segment.inSeconds, inWord.text),
      );
    } else if (inWord === undefined && inSpeech) {
      violations.push(edgeViolation(segment, 'in', 'clipped-onset', segment.inSeconds));
    } else {
      const burstLimit = targetSpan?.startSeconds ?? firstWord?.startSeconds ?? segment.outSeconds;
      const burst = speechSpans.find(
        (span) =>
          span !== targetSpan &&
          span.startSeconds >= segment.inSeconds + EDGE_EPSILON_SECONDS &&
          span.endSeconds <= burstLimit + EDGE_EPSILON_SECONDS,
      );
      if (burst !== undefined) {
        violations.push(edgeViolation(segment, 'in', 'burst-across-join', segment.inSeconds));
      }
    }
    const outWord = orderedWords.find(
      (candidate) =>
        candidate.startSeconds < segment.outSeconds - EDGE_EPSILON_SECONDS &&
        candidate.endSeconds > segment.outSeconds + EDGE_EPSILON_SECONDS,
    );
    const outSpeech = speechSpans.some(
      (span) =>
        segment.outSeconds > span.startSeconds + EDGE_EPSILON_SECONDS &&
        segment.outSeconds < span.endSeconds - EDGE_EPSILON_SECONDS,
    );
    if (outWord !== undefined && outSpeech) {
      violations.push(
        edgeViolation(segment, 'out', 'word-across-join', segment.outSeconds, outWord.text),
      );
    } else if (outWord === undefined && outSpeech) {
      violations.push(edgeViolation(segment, 'out', 'clipped-tail', segment.outSeconds));
    } else {
      // The out burst is measured from the span holding the last
      // picked word, never from the first word's span: a take with
      // several sentences has several spans, and they are the take
      // itself, not a breath across the join. An untimed take has no
      // last word to anchor that measurement, so its spans cannot
      // read as a burst: the check runs only when one exists.
      const lastSpan =
        lastWord === undefined ? undefined : spanContaining(speechSpans, lastWord.startSeconds);
      const burstStartSeconds = lastSpan?.endSeconds ?? lastWord?.endSeconds;
      if (burstStartSeconds !== undefined) {
        const burst = speechSpans.find(
          (span) =>
            span !== targetSpan &&
            span.startSeconds >= burstStartSeconds - EDGE_EPSILON_SECONDS &&
            span.endSeconds <= segment.outSeconds + EDGE_EPSILON_SECONDS &&
            span.startSeconds < segment.outSeconds - EDGE_EPSILON_SECONDS,
        );
        if (burst !== undefined) {
          violations.push(edgeViolation(segment, 'out', 'burst-across-join', segment.outSeconds));
        }
      }
    }
  }
  return violations;
}

/**
 * Builds the join fade chain for one audio clip: a fade in at the
 * head and a fade out ending at the clip tail, each the join fade
 * (8 ms by default) clamped to half the clip so a very short clip
 * never fades past its middle. Times round to microseconds so the
 * filter spelling is byte-stable.
 *
 * @param clipDurationSeconds - Clip duration in seconds.
 * @param fadeSeconds - Fade length in seconds; defaults to {@link JOIN_FADE_SECONDS}, 0 builds no fade.
 * @returns Filter text such as `afade=t=in:d=0.008,afade=t=out:st=1.992:d=0.008`, or '' for no fade.
 * @throws {CutroomError} `CR-E3003` for a non-positive duration or a negative fade.
 */
export function buildJoinFadeFilter(
  clipDurationSeconds: number,
  fadeSeconds: number = JOIN_FADE_SECONDS,
): string {
  assertSeconds(clipDurationSeconds, 'clipDurationSeconds');
  assertSeconds(fadeSeconds, 'fadeSeconds');
  if (clipDurationSeconds <= 0) {
    throw invalidFilterArgumentError(
      'A join fade needs a segment duration above zero.',
      'Pass the positive duration of the segment being faded.',
    );
  }
  if (fadeSeconds === 0) {
    return '';
  }
  const effectiveFadeSeconds = roundSeconds(Math.min(fadeSeconds, clipDurationSeconds / 2));
  if (effectiveFadeSeconds <= 0) {
    return '';
  }
  const fadeOutStartSeconds = roundSeconds(clipDurationSeconds - effectiveFadeSeconds);
  return [
    afade({ type: 'in', durationSeconds: effectiveFadeSeconds }),
    afade({
      type: 'out',
      startTimeSeconds: fadeOutStartSeconds,
      durationSeconds: effectiveFadeSeconds,
    }),
  ].join(',');
}

/**
 * Spells one trace row of window levels in dB: silent windows read
 * `-inf`, as the measured values do, and the rest round to whole dB
 * like the kit's printed trace.
 *
 * @param levelsDb - Window levels in dB, null for a silent window.
 * @returns The space-separated trace text.
 */
function traceText(levelsDb: readonly (number | null)[]): string {
  return levelsDb
    .map((level) =>
      level === null || !Number.isFinite(level) ? '-inf' : String(Math.round(level)),
    )
    .join(' ');
}

/**
 * First and past-last window index of the kit trace for one edge:
 * the in trace shows three windows before the edge window and six
 * from it; the out trace shows eight before it and three from it.
 *
 * @param edgeSeconds - Edge time in source seconds.
 * @param side - Which edge the trace belongs to.
 * @param windowSeconds - Trace window length in seconds.
 * @returns The first and past-last window indexes.
 */
function traceWindowRange(
  edgeSeconds: number,
  side: 'in' | 'out',
  windowSeconds: number,
): { firstIndex: number; pastLastIndex: number } {
  const edgeIndex = Math.floor(edgeSeconds / windowSeconds);
  return side === 'in'
    ? { firstIndex: edgeIndex - 3, pastLastIndex: edgeIndex + 6 }
    : { firstIndex: edgeIndex - 8, pastLastIndex: edgeIndex + 3 };
}

/**
 * Formats the kit trace row for one edge from whole-file window
 * levels: `levelsDb[i]` is the RMS level of window `i`, where
 * window `i` covers `[i * windowSeconds, (i + 1) * windowSeconds)`.
 *
 * @param levelsDb - Window levels in dB from the file head, null for silence.
 * @param edgeSeconds - Edge time in source seconds.
 * @param side - Which edge the trace belongs to.
 * @param windowSeconds - Trace window length in seconds; defaults to {@link EDGE_LEVEL_WINDOW_SECONDS}.
 * @returns The space-separated trace text for the finding data.
 * @throws {CutroomError} `CR-E3003` for an invalid edge or window.
 */
export function formatEdgeTrace(
  levelsDb: readonly (number | null)[],
  edgeSeconds: number,
  side: 'in' | 'out',
  windowSeconds: number = EDGE_LEVEL_WINDOW_SECONDS,
): string {
  assertSeconds(edgeSeconds, 'edgeSeconds');
  if (typeof windowSeconds !== 'number' || !Number.isFinite(windowSeconds) || windowSeconds <= 0) {
    throw invalidFilterArgumentError(
      `Trace window must be a positive number of seconds; got ${String(windowSeconds)}.`,
      'Pass a positive trace window in seconds.',
    );
  }
  const { firstIndex, pastLastIndex } = traceWindowRange(edgeSeconds, side, windowSeconds);
  return traceText(levelsDb.slice(Math.max(0, firstIndex), pastLastIndex));
}

/**
 * Measures the RMS trace around one edge on the raw audio, window
 * by window, in the kit's trace shape. Only the windows the row
 * prints are measured, so a failure proof costs a handful of short
 * capped runs instead of a whole-file level pass.
 *
 * @param inputPath - Media file to measure, exactly as passed to ffmpeg.
 * @param edgeSeconds - Edge time in source seconds.
 * @param side - Which edge the trace belongs to.
 * @param options - Window length and spawn controls.
 * @returns The space-separated trace text for the finding data.
 * @throws {CutroomError} `CR-E3003` for an invalid edge or window;
 *   the capped runner's codes when a measurement run fails.
 */
export async function measureEdgeTrace(
  inputPath: string,
  edgeSeconds: number,
  side: 'in' | 'out',
  options: MeasureEdgeTraceOptions = {},
): Promise<string> {
  assertSeconds(edgeSeconds, 'edgeSeconds');
  const windowSeconds = options.windowSeconds ?? EDGE_LEVEL_WINDOW_SECONDS;
  if (!Number.isFinite(windowSeconds) || windowSeconds <= 0) {
    throw invalidFilterArgumentError(
      `Trace window must be a positive number of seconds; got ${String(windowSeconds)}.`,
      'Pass a positive trace window in seconds.',
    );
  }
  const { firstIndex, pastLastIndex } = traceWindowRange(edgeSeconds, side, windowSeconds);
  const levelsDb: (number | null)[] = [];
  for (let windowIndex = firstIndex; windowIndex < pastLastIndex; windowIndex += 1) {
    const windowStartSeconds = windowIndex * windowSeconds;
    const windowEndSeconds = windowStartSeconds + windowSeconds;
    if (windowEndSeconds <= 0) {
      levelsDb.push(null);
      continue;
    }
    const clampedStartSeconds = Math.max(0, windowStartSeconds);
    levelsDb.push(
      clampedStartSeconds < windowEndSeconds
        ? await measureRmsDb(inputPath, {
            startSeconds: clampedStartSeconds,
            endSeconds: windowEndSeconds,
            ...(options.memoryMb === undefined ? {} : { memoryMb: options.memoryMb }),
            ...(options.signal === undefined ? {} : { signal: options.signal }),
          })
        : null,
    );
  }
  return traceText(levelsDb);
}

/**
 * Builds ffmpeg arguments decoding one file to raw mono s16le
 * samples at {@link EDGE_LEVEL_SAMPLE_RATE_HZ} (or the requested
 * rate): the one decode behind {@link measureLevelWindowsDb},
 * whose samples the caller then windows into RMS levels. Pure.
 *
 * @param options - Input path, raw output path and decode rate.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutroomError} `CR-E3003` for an empty path or a
 *   non-positive or non-integer sample rate.
 */
export function buildLevelWindowsMeasureArgs(
  options: BuildLevelWindowsMeasureArgsOptions,
): string[] {
  if (options.inputPath.trim() === '' || options.outputPath.trim() === '') {
    throw invalidFilterArgumentError(
      'Level measurement needs an input path and a raw output path.',
      'Pass the media file to measure and the raw PCM file to decode into.',
    );
  }
  const sampleRateHz = options.sampleRateHz ?? EDGE_LEVEL_SAMPLE_RATE_HZ;
  if (!Number.isInteger(sampleRateHz) || sampleRateHz <= 0) {
    throw invalidFilterArgumentError(
      `Level decode sample rate must be a positive integer; got ${String(sampleRateHz)}.`,
      'Pass a positive integer sample rate in hertz.',
    );
  }
  return [
    '-hide_banner',
    '-i',
    options.inputPath,
    '-vn',
    '-ac',
    '1',
    '-ar',
    String(sampleRateHz),
    '-f',
    's16le',
    options.outputPath,
  ];
}

/**
 * Reads one raw mono s16le decode into RMS levels, one per whole
 * window of `samplesPerWindow` samples: the partial tail window
 * drops, exactly as the kit level walk truncates its last window,
 * and an exactly silent window reads null. Samples stream in
 * chunks, so a long take never sits whole in memory.
 *
 * @param rawPath - Raw PCM file written by the capped decode.
 * @param samplesPerWindow - Samples in one level window.
 * @returns One RMS level per whole window, in file order.
 */
async function readLevelWindows(
  rawPath: string,
  samplesPerWindow: number,
): Promise<(number | null)[]> {
  const levelsDb: (number | null)[] = [];
  let sumSquares = 0;
  let sampleCount = 0;
  let carriedByte: Buffer | undefined;
  const acceptChunk = (chunkData: string | Buffer): void => {
    // The stream carries no encoding, so chunks always arrive as
    // Buffers; the string arm only satisfies the listener type.
    const chunk = typeof chunkData === 'string' ? Buffer.from(chunkData, 'utf8') : chunkData;
    const buffer = carriedByte === undefined ? chunk : Buffer.concat([carriedByte, chunk]);
    const usableBytes = buffer.length - (buffer.length % 2);
    carriedByte = usableBytes < buffer.length ? buffer.subarray(usableBytes) : undefined;
    for (let offset = 0; offset < usableBytes; offset += 2) {
      const sample = buffer.readInt16LE(offset) / 32_768;
      sumSquares += sample * sample;
      sampleCount += 1;
      if (sampleCount === samplesPerWindow) {
        levelsDb.push(sumSquares === 0 ? null : 10 * Math.log10(sumSquares / sampleCount));
        sumSquares = 0;
        sampleCount = 0;
      }
    }
  };
  await new Promise<void>((resolveStream, rejectStream) => {
    const stream = createReadStream(rawPath);
    stream.on('data', acceptChunk);
    stream.on('error', rejectStream);
    stream.on('end', resolveStream);
  });
  return levelsDb;
}

/**
 * Measures the whole-file RMS level windows of one media file on
 * its raw audio, the kit `levels()` array of `edges.py`: one
 * capped ffmpeg decode to mono 48 kHz samples (see
 * {@link buildLevelWindowsMeasureArgs}), then RMS per window in
 * memory. The decode lands in a scratch folder under the system
 * temp dir, which is removed before returning, so callers keep
 * only the level array the planner and checker consume.
 *
 * @param inputPath - Media file to measure, exactly as passed to ffmpeg.
 * @param options - Window length and spawn controls.
 * @returns One RMS level per whole window in dB, null for silence.
 * @throws {CutroomError} `CR-E3003` for an invalid window;
 *   `CR-E2001` or `CR-E9101` from the capped decode runner.
 */
export async function measureLevelWindowsDb(
  inputPath: string,
  options: MeasureLevelWindowsOptions = {},
): Promise<(number | null)[]> {
  const windowSeconds = options.windowSeconds ?? EDGE_LEVEL_WINDOW_SECONDS;
  const samplesPerWindow = Math.round(windowSeconds * EDGE_LEVEL_SAMPLE_RATE_HZ);
  if (
    !Number.isFinite(windowSeconds) ||
    windowSeconds <= 0 ||
    samplesPerWindow < 1 ||
    samplesPerWindow / windowSeconds !== EDGE_LEVEL_SAMPLE_RATE_HZ
  ) {
    throw invalidFilterArgumentError(
      `Level window must be a whole number of samples at ${String(EDGE_LEVEL_SAMPLE_RATE_HZ)} Hz; got ${String(windowSeconds)} s.`,
      'Pass a window such as 0.02 s that divides evenly at the decode sample rate.',
    );
  }
  const scratchDir = await mkdtemp(join(tmpdir(), 'cutroom-levels-'));
  const rawPath = join(scratchDir, 'levels.raw');
  try {
    await run('ffmpeg', buildLevelWindowsMeasureArgs({ inputPath, outputPath: rawPath }), {
      memoryMb: options.memoryMb ?? SILENCE_MEMORY_MB,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    return await readLevelWindows(rawPath, samplesPerWindow);
  } finally {
    await rm(scratchDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
