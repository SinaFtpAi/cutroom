import { inputError } from './finding.js';
import type { PreparedWord } from './words.js';
import type { SpeechBurst } from './types.js';

/**
 * Untimed ranges (task P4.01): the wordless parts of the audio speech
 * bursts the transcriber skipped. Ranges are the parts of bursts no
 * aligned word covers, so a burst holding one timed take and one
 * skipped take still yields the skipped part. Which line each range
 * is offered to lives in `untimed-assign.ts`.
 */

/**
 * Shortest untimed range worth offering. Reel 15's skipped takes run
 * past a second; shorter wordless bursts are back-chatter and breaths.
 */
const MIN_UNTIMED_SECONDS = 0.8;

/**
 * Adjacent untimed pieces (no timed burst between them) closer than
 * this merge into one take range: a skipped take may pause between its
 * phrases, and silencedetect splits at that pause.
 */
const UNTIMED_MERGE_GAP_SECONDS = 2.2;

/**
 * Most aligned-word time a gap between untimed pieces may hide while
 * the pieces still merge: a stray word the transcriber caught inside
 * an otherwise skipped take (reel 15 line 13, one word at 566.6 s
 * inside a five-second skipped take) must not split the take in two.
 */
const STRAY_WORD_MAX_SECONDS = 0.5;

/**
 * Seconds of aligned words inside the half-open span `[start, end)`.
 *
 * @param start - Span start in seconds.
 * @param end - Span end in seconds.
 * @param preparedWords - Prepared aligned words.
 * @returns The total word time inside the span.
 */
function wordSecondsInside(
  start: number,
  end: number,
  preparedWords: readonly PreparedWord[],
): number {
  let total = 0;
  for (const prepared of preparedWords) {
    const overlap = Math.min(end, prepared.word.end) - Math.max(start, prepared.word.start);
    if (overlap > 0) {
      total += overlap;
    }
  }
  return total;
}

/**
 * The wordless pieces of one burst: the leading piece before its
 * first overlapping word, the trailing piece after its last one, and
 * any internal gap of at least the minimum untimed length between
 * consecutive overlapping words. Taking only these pieces (never the
 * short gaps between ordinary words of a timed take) keeps a timed
 * burst from chaining piece-to-piece across its own speech when
 * ranges merge.
 *
 * @param burst - Speech burst from the audio level.
 * @param preparedWords - Prepared aligned words.
 * @returns The wordless pieces of the burst, in time order.
 */
function wordlessPiecesOfBurst(
  burst: SpeechBurst,
  preparedWords: readonly PreparedWord[],
): SpeechBurst[] {
  const overlapping = preparedWords.filter(
    (prepared) => prepared.word.end > burst.start && prepared.word.start < burst.end,
  );
  if (overlapping.length === 0) {
    return [{ start: burst.start, end: burst.end }];
  }
  const pieces: SpeechBurst[] = [];
  const firstStart = Math.max(overlapping[0]?.word.start ?? burst.end, burst.start);
  if (firstStart > burst.start) {
    pieces.push({ start: burst.start, end: firstStart });
  }
  for (let index = 1; index < overlapping.length; index += 1) {
    const previous = overlapping[index - 1];
    const current = overlapping[index];
    if (previous === undefined || current === undefined) {
      continue;
    }
    if (current.word.start - previous.word.end >= MIN_UNTIMED_SECONDS) {
      pieces.push({ start: previous.word.end, end: current.word.start });
    }
  }
  const lastEnd = Math.min(overlapping[overlapping.length - 1]?.word.end ?? burst.start, burst.end);
  if (burst.end > lastEnd) {
    pieces.push({ start: lastEnd, end: burst.end });
  }
  return pieces;
}

/**
 * The untimed ranges: wordless pieces of every burst, merged across
 * short silences and across stray caught words, kept when the merged
 * range is long enough to hold a take.
 *
 * @param bursts - Raw speech bursts from the audio level, any order.
 * @param preparedWords - Prepared aligned words.
 * @returns The untimed ranges in time order.
 * @throws {CutroomError} `CR-E3701` for a burst with impossible times:
 *   bursts cross the audio-measure boundary, so a non-finite, negative
 *   or collapsed burst is a broken input to name, not silence to drop
 *   (the same rule aligned words follow in `prepareWords`).
 */
export function untimedRangesFromBursts(
  bursts: readonly SpeechBurst[],
  preparedWords: readonly PreparedWord[],
): SpeechBurst[] {
  for (const burst of bursts) {
    if (
      !Number.isFinite(burst.start) ||
      !Number.isFinite(burst.end) ||
      burst.start < 0 ||
      burst.end <= burst.start
    ) {
      throw inputError(
        `Speech burst ${String(burst.start)}-${String(burst.end)} has impossible times.`,
        { start: burst.start, end: burst.end },
      );
    }
  }
  const sortedBursts = [...bursts].sort((first, second) => first.start - second.start);
  const pieces = sortedBursts.flatMap((burst) => wordlessPiecesOfBurst(burst, preparedWords));
  const ranges: SpeechBurst[] = [];
  let openRange: SpeechBurst | undefined;
  const closeRange = (): void => {
    if (openRange !== undefined && openRange.end - openRange.start >= MIN_UNTIMED_SECONDS) {
      ranges.push(openRange);
    }
    openRange = undefined;
  };
  for (const piece of pieces) {
    if (openRange === undefined) {
      openRange = { start: piece.start, end: piece.end };
      continue;
    }
    const gapSeconds = piece.start - openRange.end;
    const straySeconds = wordSecondsInside(openRange.end, piece.start, preparedWords);
    // Merging across caught words needs an already take-sized range
    // on the left: a wordless sliver at a timed burst's edge (the
    // tail of a burst a timed word ends inside) must not absorb the
    // next wordless take across the timed words that follow it.
    const openIsTakeSized = openRange.end - openRange.start >= MIN_UNTIMED_SECONDS;
    if (
      gapSeconds < UNTIMED_MERGE_GAP_SECONDS &&
      straySeconds <= STRAY_WORD_MAX_SECONDS &&
      (straySeconds === 0 || openIsTakeSized)
    ) {
      // A contained piece must never shrink the merged range.
      openRange = { start: openRange.start, end: Math.max(openRange.end, piece.end) };
    } else {
      closeRange();
      openRange = { start: piece.start, end: piece.end };
    }
  }
  closeRange();
  return ranges;
}
