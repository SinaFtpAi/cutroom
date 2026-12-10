import type { PreparedWord } from './words.js';
import type { MatchedLine, SpeechBurst } from './types.js';
import { STRONG_COVERAGE } from './discovery.js';

/**
 * Untimed assignment (task P4.01): the wordless ranges of the audio
 * the transcriber skipped, and which script line each range is
 * offered to. Ranges are the parts of speech bursts no aligned word
 * covers, so a burst holding one timed take and one skipped take
 * still yields the skipped part; the nearest line cluster claims a
 * range, a long range between two clusters may be a merged breath
 * offered to both lines, and a line whose every take was skipped
 * claims ranges bracketed between its neighbours' clusters.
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
 * An untimed range belongs to a line when a candidate of that line sits
 * within this many seconds of it (takes of a line are recorded close
 * together; see the cluster margin in `discovery.ts`).
 */
const UNTIMED_ASSIGN_WINDOW_SECONDS = 15;

/**
 * An untimed-only line (every take skipped by the transcriber) claims
 * ranges bracketed between its neighbours' timed clusters when a
 * bracket anchor sits within this many seconds: the recording runs
 * in script order, so a wordless range between the previous line's
 * last take and the next line's first take is this line's, even when
 * the sitting runs long.
 */
const UNTIMED_ONLY_WINDOW_SECONDS = 45;

/**
 * A long untimed range right after two line clusters may hold takes of
 * both lines said in one breath (reel 15 lines 3 and 4), so it is
 * offered to both when the second cluster also ends within this many
 * seconds before it.
 */
const MERGED_BREATH_WINDOW_SECONDS = 6;

/** Shortest untimed range treated as a possible merged breath. */
const MERGED_BREATH_MIN_SECONDS = 2.5;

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
 */
export function untimedRangesFromBursts(
  bursts: readonly SpeechBurst[],
  preparedWords: readonly PreparedWord[],
): SpeechBurst[] {
  const sortedBursts = [...bursts]
    .filter(
      (burst) =>
        Number.isFinite(burst.start) &&
        Number.isFinite(burst.end) &&
        burst.start >= 0 &&
        burst.end > burst.start,
    )
    .sort((first, second) => first.start - second.start);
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

/**
 * The gap in seconds between a range and a candidate take (0 when they
 * overlap).
 *
 * @param rangeStart - Range start in seconds.
 * @param rangeEnd - Range end in seconds.
 * @param takeStart - Candidate start in seconds.
 * @param takeEnd - Candidate end in seconds.
 * @returns The nonnegative gap.
 */
function rangeGapSeconds(
  rangeStart: number,
  rangeEnd: number,
  takeStart: number,
  takeEnd: number,
): number {
  if (rangeEnd < takeStart) {
    return takeStart - rangeEnd;
  }
  if (rangeStart > takeEnd) {
    return rangeStart - takeEnd;
  }
  return 0;
}

/**
 * Distance from an untimed range to a line's timed cluster: the
 * nearest strong timed take when the line has one, else the nearest
 * timed take, else infinity for a line with no timed takes.
 *
 * @param line - Matched line with its timed candidates.
 * @param range - Untimed range.
 * @returns The distance in seconds, or infinity.
 */
function timedClusterDistance(line: MatchedLine, range: SpeechBurst): number {
  const timed = line.takes.filter((take) => !take.wordsNotTimed);
  const strong = timed.filter((take) => (take.coverage ?? 0) >= STRONG_COVERAGE);
  const pool = strong.length > 0 ? strong : timed;
  let distance = Number.POSITIVE_INFINITY;
  for (const take of pool) {
    distance = Math.min(distance, rangeGapSeconds(range.start, range.end, take.start, take.end));
  }
  return distance;
}

/**
 * The bracket anchors of an untimed range: the last timed take ending
 * at or before the range and the first timed take starting at or
 * after it, over every line.
 *
 * @param lines - Matched lines in script order.
 * @param range - Untimed range.
 * @returns The anchor line indexes and their distances, -1 when absent.
 */
function bracketAnchors(
  lines: readonly MatchedLine[],
  range: SpeechBurst,
): { previousLine: number; previousDistance: number; nextLine: number; nextDistance: number } {
  let previousLine = -1;
  let previousDistance = Number.POSITIVE_INFINITY;
  let nextLine = -1;
  let nextDistance = Number.POSITIVE_INFINITY;
  lines.forEach((line, lineIndex) => {
    for (const take of line.takes) {
      if (take.wordsNotTimed) {
        continue;
      }
      if (take.end <= range.start && range.start - take.end < previousDistance) {
        previousLine = lineIndex;
        previousDistance = range.start - take.end;
      }
      if (take.start >= range.end && take.start - range.end < nextDistance) {
        nextLine = lineIndex;
        nextDistance = take.start - range.end;
      }
    }
  });
  return { previousLine, previousDistance, nextLine, nextDistance };
}

/**
 * The untimed-only line claiming a bracketed range, if any: lines
 * with no timed takes strictly between the bracket anchor lines in
 * script order, within the untimed-only window of an anchor. When
 * several such lines bracket the range, the one nearest the script
 * midpoint between the anchors claims it.
 *
 * @param lines - Matched lines in script order.
 * @param range - Untimed range.
 * @returns The claiming line index, or -1.
 */
function untimedOnlyClaimant(lines: readonly MatchedLine[], range: SpeechBurst): number {
  const { previousLine, previousDistance, nextLine, nextDistance } = bracketAnchors(lines, range);
  // Both anchors must exist: a range before the first timed take or
  // after the last one cannot be told from the neighbouring line's
  // own skipped variants, so only a range bracketed between two
  // timed clusters is offered to an untimed-only line.
  if (previousLine < 0 || nextLine < 0) {
    return -1;
  }
  const low = previousLine;
  const high = nextLine;
  if (Math.min(previousDistance, nextDistance) > UNTIMED_ONLY_WINDOW_SECONDS) {
    return -1;
  }
  const midpoint = (low + high) / 2;
  let claimant = -1;
  let bestScriptDistance = Number.POSITIVE_INFINITY;
  lines.forEach((line, lineIndex) => {
    const hasTimed = line.takes.some((take) => !take.wordsNotTimed);
    if (hasTimed || lineIndex <= low || lineIndex >= high) {
      return;
    }
    const scriptDistance = Math.abs(lineIndex - midpoint);
    if (scriptDistance < bestScriptDistance) {
      claimant = lineIndex;
      bestScriptDistance = scriptDistance;
    }
  });
  return claimant;
}

/**
 * Score an untimed take for the cap trim: a range inside the assign
 * window of the timed cluster outranks a weak timed window (it sits
 * where this line's takes were shot) but not a strong one; a far
 * range ranks below almost every timed window.
 */
const UNTIMED_NEAR_CLUSTER_SCORE = 0.55;
const UNTIMED_FAR_SCORE = 0.25;

/**
 * Trims a line to the candidate cap after untimed assignment. Every
 * take is ranked for its slot: timed takes by discovery coverage,
 * untimed takes by cluster proximity (see the scores above), ties to
 * the earlier take. The weakest takes drop whatever their kind, so a
 * near-cluster skipped take is never crowded out by spurious timed
 * windows from other lines' speech, and the kept set stays within
 * the cap the picker accepts.
 *
 * @param line - Matched line to trim in place.
 * @param maxCandidates - Most candidates kept per line.
 */
function trimLineToCap(line: MatchedLine, maxCandidates: number): void {
  if (line.takes.length <= maxCandidates) {
    return;
  }
  const timed = line.takes.filter((take) => !take.wordsNotTimed);
  const scoreOf = (take: MatchedLine['takes'][number]): number => {
    if (!take.wordsNotTimed) {
      return take.coverage ?? take.discoveryScore;
    }
    let distance = Number.POSITIVE_INFINITY;
    for (const timedTake of timed) {
      distance = Math.min(
        distance,
        rangeGapSeconds(take.start, take.end, timedTake.start, timedTake.end),
      );
    }
    return distance <= UNTIMED_ASSIGN_WINDOW_SECONDS
      ? UNTIMED_NEAR_CLUSTER_SCORE
      : UNTIMED_FAR_SCORE;
  };
  line.takes = [...line.takes]
    .map((take) => ({ take, score: scoreOf(take) }))
    .sort((first, second) => second.score - first.score || first.take.start - second.take.start)
    .slice(0, maxCandidates)
    .map((scored) => scored.take)
    .sort((first, second) => first.start - second.start || first.end - second.end);
}

/**
 * Assigns untimed ranges to lines: the nearest timed cluster claims a
 * range, a long range right after two clusters may be a merged breath
 * offered to both, and an untimed-only line bracketed between its
 * neighbours' clusters claims the range as well. Every line is then
 * trimmed to the candidate cap.
 *
 * @param lines - Matched lines with timed candidates, mutated in place.
 * @param ranges - Untimed ranges in time order.
 * @param maxCandidates - Most candidates kept per line.
 * @returns The ranges no line claimed.
 */
export function assignUntimedRanges(
  lines: MatchedLine[],
  ranges: readonly SpeechBurst[],
  maxCandidates: number,
): SpeechBurst[] {
  const unassignedBursts: SpeechBurst[] = [];
  for (const range of ranges) {
    const eligible: { lineIndex: number; distance: number }[] = [];
    lines.forEach((line, lineIndex) => {
      const distance = timedClusterDistance(line, range);
      if (distance <= UNTIMED_ASSIGN_WINDOW_SECONDS) {
        eligible.push({ lineIndex, distance });
      }
    });
    eligible.sort(
      (first, second) => first.distance - second.distance || first.lineIndex - second.lineIndex,
    );
    const claimants: number[] = [];
    const nearest = eligible[0];
    if (nearest !== undefined) {
      claimants.push(nearest.lineIndex);
      const second = eligible[1];
      if (
        second !== undefined &&
        second.distance <= MERGED_BREATH_WINDOW_SECONDS &&
        nearest.distance <= MERGED_BREATH_WINDOW_SECONDS &&
        range.end - range.start >= MERGED_BREATH_MIN_SECONDS
      ) {
        claimants.push(second.lineIndex);
      }
    }
    const untimedOnly = untimedOnlyClaimant(lines, range);
    if (untimedOnly >= 0 && !claimants.includes(untimedOnly)) {
      claimants.push(untimedOnly);
    }
    if (claimants.length === 0) {
      unassignedBursts.push(range);
      continue;
    }
    for (const lineIndex of claimants) {
      const line = lines[lineIndex];
      if (line !== undefined) {
        line.takes.push({
          start: range.start,
          end: range.end,
          wordsNotTimed: true,
          discoveryScore: 0,
          reasons: [],
        });
      }
    }
  }
  for (const line of lines) {
    trimLineToCap(line, maxCandidates);
  }
  return unassignedBursts;
}
