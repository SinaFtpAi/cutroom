import { afade } from './filters/audio.js';
import { invalidFilterArgumentError } from './filters/errors.js';
import { measureRmsDb, speechSpansFromSilences } from './silence.js';
import type { SilenceSpan } from './silence.js';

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
 * Where `edges.py` walks 20 ms level windows of the whole file, this
 * port walks the `silencedetect` speech spans the house measurement
 * chain already produces (`silence.ts`): the onset is the start of
 * the speech span holding the first picked word and the offset is
 * that span's end for the last word, with the kit's 0.06 s lead,
 * 0.02 s guard after the previous word and 0.04 s decay kept after
 * the offset. A requested edge that does not sit in a silence span,
 * or with a word or a breath burst across it, is reported by
 * {@link checkEdgeSilence} as an {@link EdgeViolation}; the node
 * turns the first violation into `CR-E3301` with an RMS edge trace
 * from {@link measureEdgeTrace} (the kit's printed trace).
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
 * Plans the measured edges of picked choices, the kit algorithm on
 * speech spans: the in edge walks back from the first picked word
 * to its onset span and keeps the lead, never entering the previous
 * spoken word; the out edge follows the last word's span decay,
 * never reaching the next spoken word. An untimed take (no aligned
 * words inside the pick) measures its edges from the speech span
 * sounding over the pick, like the kit's `(untimed)` fallback.
 *
 * @param choices - Picked ranges, in segment order.
 * @param words - Aligned words of the source file.
 * @param silences - Silence spans of the source file.
 * @param durationSeconds - File duration in seconds.
 * @param options - Lead override; defaults to {@link EDGE_LEAD_SECONDS}.
 * @returns One planned edge pair per choice, in input order.
 * @throws {CutroomError} `CR-E3003` for an invalid range, word,
 *   duration or lead.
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
    // Aligned word bounds can run past the measured energy decay
    // (a quiet word tail drops under the silence floor before the
    // aligner ends the word), so the onset never starts after the
    // first word and the offset never ends before the last word;
    // the guards keep the planned edge outside the spoken words.
    const onsetSeconds =
      firstInsideWord !== undefined
        ? Math.min(
            spanContaining(speechSpans, firstInsideWord.startSeconds)?.startSeconds ??
              firstInsideWord.startSeconds,
            firstInsideWord.startSeconds,
          )
        : (spanOverlapping(speechSpans, choice.startSeconds, choice.endSeconds)?.startSeconds ??
          choice.startSeconds);
    const offsetSeconds =
      lastInsideWord !== undefined
        ? Math.max(
            spanContaining(speechSpans, lastInsideWord.startSeconds)?.endSeconds ??
              lastInsideWord.endSeconds,
            lastInsideWord.endSeconds,
          )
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
 * Proves segment edges against measured silence on the raw mic: an
 * edge inside speech clips an onset or a tail, a word crossing the
 * edge puts a verdict or stray word across the join, and a separate
 * speech burst between the edge and the nearest picked word is a
 * breath or click crossing the join. Edges the planner placed in
 * real silence pass; edges clamped by a neighbouring word fail
 * here instead of joining mid-word.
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
    if (inWord !== undefined) {
      violations.push(
        edgeViolation(segment, 'in', 'word-across-join', segment.inSeconds, inWord.text),
      );
    } else if (
      speechSpans.some(
        (span) =>
          segment.inSeconds >= span.startSeconds - EDGE_EPSILON_SECONDS &&
          segment.inSeconds < span.endSeconds - EDGE_EPSILON_SECONDS,
      )
    ) {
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
    if (outWord !== undefined) {
      violations.push(
        edgeViolation(segment, 'out', 'word-across-join', segment.outSeconds, outWord.text),
      );
    } else if (
      speechSpans.some(
        (span) =>
          segment.outSeconds > span.startSeconds + EDGE_EPSILON_SECONDS &&
          segment.outSeconds < span.endSeconds - EDGE_EPSILON_SECONDS,
      )
    ) {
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
      'A join fade needs a clip duration above zero.',
      'Pass the positive duration of the clip being faded.',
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
