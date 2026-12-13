import { repeatedPrefixLength, tokenCoverage } from './words.js';
import type { PreparedWord } from './words.js';

/**
 * Window search for take matching (task P4.01): enumerate candidate
 * windows over the prepared words, order them for acceptance, accept
 * with non-maximum suppression, and drop windows another candidate
 * already covers. Extension and the cluster rescue live in
 * `extension.ts`; `discovery.ts` orchestrates the three.
 */

/**
 * A window may span internal pauses up to this long: measured on reel
 * 15's aligned words, gaps inside a take are under 0.5 s at the 99th
 * percentile and only a few takes pause past 2 s, while longer silences
 * separate takes. Candidate extension (`extension.ts`) uses the same
 * limit, so a core found after an isolated first word reaches back
 * over the pause that isolated it.
 */
export const WINDOW_GAP_SECONDS = 2.5;

/** Internal gaps longer than this start costing a window score. */
const GAP_PENALTY_START_SECONDS = 0.6;

/** Score lost per second of internal gap beyond the penalty start. */
const GAP_PENALTY_PER_SECOND = 0.12;

/** Most score an internal gap can take from one window. */
const GAP_PENALTY_CAP = 0.3;

/** Score lost per repeated leading word (false start), capped at two words. */
const FALSE_START_PENALTY_PER_WORD = 0.05;

/** Word gap that separates utterance bursts for extension and rescue. */
export const BURST_GAP_SECONDS = 0.8;

/**
 * One window candidate from the discovery search, by word indexes into
 * the prepared words.
 */
export interface WindowCandidate {
  /** Discovery score: coverage and precision less gap and false-start costs. */
  score: number;
  /** Word coverage of the window, from 0 to 1. */
  coverage: number;
  /** Matched share of the window's raw tokens, from 0 to 1. */
  precision: number;
  /** First word index of the window. */
  startWord: number;
  /** Last word index of the window. */
  endWord: number;
}

/**
 * Enumerates every window over the prepared words that reaches the
 * coverage floor, inside the raw-token and word-gap caps.
 *
 * @param targetParts - Script target tokens of the line.
 * @param preparedWords - Prepared aligned words in spoken order.
 * @param minCoverage - Lowest coverage a window must reach.
 * @param maxRawTokens - Largest raw token count a window may span.
 * @returns The candidate windows, in enumeration order.
 */
export function enumerateWindows(
  targetParts: readonly string[],
  preparedWords: readonly PreparedWord[],
  minCoverage: number,
  maxRawTokens: number,
): WindowCandidate[] {
  const windows: WindowCandidate[] = [];
  for (let startWord = 0; startWord < preparedWords.length; startWord += 1) {
    const expandedWords: string[][] = [];
    const rawJoinedTokens: string[] = [];
    let rawCount = 0;
    let gapPenalty = 0;
    for (let endWord = startWord; endWord < preparedWords.length; endWord += 1) {
      const prepared = preparedWords[endWord];
      const previous = preparedWords[endWord - 1];
      if (prepared === undefined) {
        break;
      }
      if (endWord > startWord && previous !== undefined) {
        const gapSeconds = prepared.word.start - previous.word.end;
        if (gapSeconds > WINDOW_GAP_SECONDS) {
          break;
        }
        if (gapSeconds > GAP_PENALTY_START_SECONDS) {
          gapPenalty += Math.min(
            GAP_PENALTY_CAP,
            (gapSeconds - GAP_PENALTY_START_SECONDS) * GAP_PENALTY_PER_SECOND,
          );
        }
      }
      expandedWords.push(prepared.expandedTokens);
      rawJoinedTokens.push(...prepared.rawJoinedTokens);
      rawCount += prepared.rawCount;
      if (rawCount > maxRawTokens) {
        break;
      }
      if (rawCount === 0) {
        continue;
      }
      const { coverage, matched } = tokenCoverage(targetParts, expandedWords);
      if (coverage < minCoverage) {
        continue;
      }
      const precision = Math.min(1, matched / rawCount);
      const repeatedWords = repeatedPrefixLength(rawJoinedTokens);
      const score = windowScore({ coverage, precision, gapPenalty, repeatedWords });
      windows.push({ score, coverage, precision, startWord, endWord });
    }
  }
  return windows;
}

/**
 * Combines one window's measures into its discovery score: coverage
 * and precision less internal-gap and false-start costs. Shared by
 * enumeration and by {@link scoreWindowSpan} so an extended candidate
 * is scored by the same formula as the core it grew from.
 *
 * @param measures - Coverage, precision, gap penalty and repeated leading words.
 * @returns The discovery score.
 */
function windowScore(measures: {
  coverage: number;
  precision: number;
  gapPenalty: number;
  repeatedWords: number;
}): number {
  return (
    0.7 * measures.coverage +
    0.3 * measures.precision -
    measures.gapPenalty -
    FALSE_START_PENALTY_PER_WORD * Math.min(measures.repeatedWords, 2)
  );
}

/**
 * Scores one word span directly: the same coverage, precision, gap and
 * false-start measures {@link enumerateWindows} computes, for a span
 * extension has already chosen. Extension uses this so the emitted
 * candidate reports the coverage and score of the range it actually
 * spans, including boundary words the core window missed.
 *
 * @param targetParts - Script target tokens of the line.
 * @param preparedWords - Prepared aligned words in spoken order.
 * @param startWord - First word index of the span.
 * @param endWord - Last word index of the span.
 * @returns The scored candidate for the span.
 */
export function scoreWindowSpan(
  targetParts: readonly string[],
  preparedWords: readonly PreparedWord[],
  startWord: number,
  endWord: number,
): WindowCandidate {
  const expandedWords: string[][] = [];
  const rawJoinedTokens: string[] = [];
  let rawCount = 0;
  let gapPenalty = 0;
  for (let index = startWord; index <= endWord; index += 1) {
    const prepared = preparedWords[index];
    const previous = preparedWords[index - 1];
    if (prepared === undefined) {
      break;
    }
    if (index > startWord && previous !== undefined) {
      const gapSeconds = prepared.word.start - previous.word.end;
      if (gapSeconds > GAP_PENALTY_START_SECONDS) {
        gapPenalty += Math.min(
          GAP_PENALTY_CAP,
          (gapSeconds - GAP_PENALTY_START_SECONDS) * GAP_PENALTY_PER_SECOND,
        );
      }
    }
    expandedWords.push(prepared.expandedTokens);
    rawJoinedTokens.push(...prepared.rawJoinedTokens);
    rawCount += prepared.rawCount;
  }
  const { coverage, matched } = tokenCoverage(targetParts, expandedWords);
  const precision = rawCount === 0 ? 0 : Math.min(1, matched / rawCount);
  const repeatedWords = repeatedPrefixLength(rawJoinedTokens);
  const score = windowScore({ coverage, precision, gapPenalty, repeatedWords });
  return { score, coverage, precision, startWord, endWord };
}

/**
 * Orders windows for acceptance: highest precision-weighted score
 * first (a clean take beats its fragment and beats a window spanning
 * two takes, whose precision halves), then coverage, then the
 * earliest start.
 *
 * @param windows - Enumerated windows.
 * @param preparedWords - Prepared aligned words in spoken order.
 * @returns The windows in acceptance order.
 */
export function orderWindowsForAcceptance(
  windows: readonly WindowCandidate[],
  preparedWords: readonly PreparedWord[],
): WindowCandidate[] {
  return [...windows].sort((first, second) => {
    if (second.score !== first.score) {
      return second.score - first.score;
    }
    if (second.coverage !== first.coverage) {
      return second.coverage - first.coverage;
    }
    const firstStart = preparedWords[first.startWord]?.word.start ?? 0;
    const secondStart = preparedWords[second.startWord]?.word.start ?? 0;
    return firstStart - secondStart;
  });
}

/**
 * Accepts windows in order, suppressing a window that mostly covers
 * speech an accepted one already covers (or any overlap with an
 * accepted window of better coverage, or equal coverage and better
 * score), up to the candidate cap. Equal windows survive suppression
 * here and are resolved after acceptance: a shifted window over the
 * same speech is dropped by `dropCoveredCandidates`, while a genuine
 * neighbouring take (reel 15 line 2B at 105 s, tied with the window
 * spanning both takes at 102 s) keeps words no other candidate
 * covers and survives.
 *
 * @param ordered - Windows in acceptance order.
 * @param maxCandidates - Most candidates kept for the line.
 * @returns The accepted core windows, unsorted.
 */
export function acceptWindows(
  ordered: readonly WindowCandidate[],
  maxCandidates: number,
): WindowCandidate[] {
  const accepted: WindowCandidate[] = [];
  for (const candidate of ordered) {
    const suppressed = accepted.some((other) => {
      const overlapWords = Math.max(
        0,
        Math.min(candidate.endWord, other.endWord) -
          Math.max(candidate.startWord, other.startWord) +
          1,
      );
      if (overlapWords === 0) {
        return false;
      }
      const smallerSpan = Math.min(
        candidate.endWord - candidate.startWord + 1,
        other.endWord - other.startWord + 1,
      );
      return (
        overlapWords > 0.5 * smallerSpan ||
        other.coverage > candidate.coverage ||
        (other.coverage === candidate.coverage && other.score > candidate.score)
      );
    });
    if (suppressed) {
      continue;
    }
    accepted.push(candidate);
    if (accepted.length >= maxCandidates) {
      break;
    }
  }
  return accepted;
}

/**
 * Drops candidates whose every word is already covered by other
 * accepted candidates: a window shifted by one word over the same
 * speech (سلام دنیا said twice gives دنیا سلام between the takes)
 * adds no speech of its own. A candidate keeping even one uncovered
 * word survives, which is what saves a genuine neighbouring take
 * tied with a spanning window.
 *
 * @param accepted - Accepted core windows.
 * @returns The surviving windows.
 */
export function dropCoveredCandidates(accepted: readonly WindowCandidate[]): WindowCandidate[] {
  const coverCount: number[] = [];
  for (const candidate of accepted) {
    for (let index = candidate.startWord; index <= candidate.endWord; index += 1) {
      const key = index;
      // Grow lazily: indexes are word positions in spoken order.
      coverCount[key] = (coverCount[key] ?? 0) + 1;
    }
  }
  return accepted.filter((candidate) => {
    for (let index = candidate.startWord; index <= candidate.endWord; index += 1) {
      if ((coverCount[index] ?? 0) < 2) {
        return true;
      }
    }
    return false;
  });
}

/**
 * Drops fragments of a better take in the same utterance burst: a
 * one-word window beside the full take it came from (a false start's
 * first attempt) is not a candidate of its own. A fragment is at most
 * half the better take's span; two genuine takes in one burst can
 * differ a little in coverage, and the weaker full take survives.
 *
 * @param accepted - Accepted windows.
 * @param preparedWords - Prepared aligned words in spoken order.
 * @returns The surviving windows.
 */
export function dropBurstFragments(
  accepted: readonly WindowCandidate[],
  preparedWords: readonly PreparedWord[],
): WindowCandidate[] {
  const burstIdByWord: number[] = [];
  let currentBurstId = -1;
  for (let index = 0; index < preparedWords.length; index += 1) {
    const word = preparedWords[index];
    const previous = preparedWords[index - 1];
    if (
      word !== undefined &&
      (index === 0 ||
        previous === undefined ||
        word.word.start - previous.word.end >= BURST_GAP_SECONDS)
    ) {
      currentBurstId += 1;
    }
    burstIdByWord.push(currentBurstId);
  }
  const burstSpanOf = (candidate: WindowCandidate): [number, number] => [
    burstIdByWord[candidate.startWord] ?? -1,
    burstIdByWord[candidate.endWord] ?? -1,
  ];
  return accepted.filter(
    (candidate, candidateIndex) =>
      !accepted.some((other, otherIndex) => {
        if (otherIndex === candidateIndex || other.coverage <= candidate.coverage) {
          return false;
        }
        // Only a fragment beside the full take drops: a candidate at
        // most half the other's span. Two genuine takes can share one
        // burst (reel 15 line 14's attempts sit in a single burst) with
        // slightly different coverage, and the weaker full take is a
        // candidate of its own, not a fragment of the stronger one.
        const candidateSpanWords = candidate.endWord - candidate.startWord + 1;
        const otherSpanWords = other.endWord - other.startWord + 1;
        if (candidateSpanWords * 2 > otherSpanWords) {
          return false;
        }
        const [candidateFirst, candidateLast] = burstSpanOf(candidate);
        const [otherFirst, otherLast] = burstSpanOf(other);
        return candidateFirst <= otherLast && otherFirst <= candidateLast;
      }),
  );
}
