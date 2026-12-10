import { isLatinScriptToken } from './tokens.js';
import { effectiveTargetTokens, tokenCoverage } from './words.js';
import type { PreparedWord } from './words.js';
import { BURST_GAP_SECONDS } from './windows.js';
import type { WindowCandidate } from './windows.js';

/**
 * Candidate extension and cluster rescue for take matching (task
 * P4.01): extending an accepted core window to the edges of its
 * utterance, and rescuing variant takes near a line's strong
 * candidates. The window search itself lives in `windows.ts`.
 */

/** Coverage at or above which a candidate anchors a line cluster. */
export const STRONG_COVERAGE = 0.6;

/**
 * Seconds around a line's strong candidates searched for variant takes.
 * Takes of one line are recorded in one sitting, so its variants sit
 * within tens of seconds of its clean takes on reel 15 (line 13 spans
 * about 85 s of attempts).
 */
const CLUSTER_MARGIN_SECONDS = 40;

/** Lowest coverage a cluster-rescued variant may have. */
const CLUSTER_MIN_COVERAGE = 0.3;

/** Lowest F1 (coverage and precision together) for a cluster rescue. */
const CLUSTER_MIN_F1 = 0.4;

/**
 * The best sub-window of one utterance burst for the cluster rescue:
 * highest coverage first, then precision, past the cluster floors.
 *
 * @param targetParts - Script target tokens.
 * @param preparedWords - Prepared aligned words.
 * @param burstStart - First word index of the burst.
 * @param burstEnd - Last word index of the burst.
 * @param maxRawTokens - Largest raw token count a window may span.
 * @returns The best window, or undefined when none reaches the floors.
 */
function bestWindowInBurst(
  targetParts: readonly string[],
  preparedWords: readonly PreparedWord[],
  burstStart: number,
  burstEnd: number,
  maxRawTokens: number,
): WindowCandidate | undefined {
  let best: WindowCandidate | undefined;
  for (let startWord = burstStart; startWord <= burstEnd; startWord += 1) {
    const expandedTokens: string[] = [];
    let rawCount = 0;
    for (let endWord = startWord; endWord <= burstEnd; endWord += 1) {
      const prepared = preparedWords[endWord];
      if (prepared === undefined) {
        break;
      }
      expandedTokens.push(...prepared.expandedTokens);
      rawCount += prepared.rawCount;
      if (rawCount > maxRawTokens) {
        break;
      }
      if (rawCount === 0) {
        continue;
      }
      const { coverage, matched } = tokenCoverage(targetParts, expandedTokens);
      if (coverage < CLUSTER_MIN_COVERAGE) {
        continue;
      }
      const precision = Math.min(1, matched / rawCount);
      const f1 = coverage + precision > 0 ? (2 * coverage * precision) / (coverage + precision) : 0;
      if (f1 < CLUSTER_MIN_F1) {
        continue;
      }
      const candidate: WindowCandidate = {
        score: f1,
        coverage,
        precision,
        startWord,
        endWord,
      };
      if (
        best === undefined ||
        candidate.coverage > best.coverage ||
        (candidate.coverage === best.coverage && candidate.precision > best.precision)
      ) {
        best = candidate;
      }
    }
  }
  return best;
}

/**
 * Extends an accepted candidate to the edges of its utterance. The
 * best window can start after the take's first word (an ASR spelling
 * variant of the script word, or the spoken form of a Latin script
 * token) and can end before its last word the same way, so
 * extension walks outward over word gaps under the burst gap while
 * script tokens remain unmatched and the next word is claimed by no
 * candidate core: a claimed word belongs to another take (or a
 * neighbouring line said in the same breath), and extending over it
 * would swallow that take. A window that already says every script
 * token never extends, so a merged breath (reel 15 lines 3 and 4
 * said in one breath) keeps its boundary word even before the
 * claimed-word stop applies.
 *
 * @param candidate - The accepted core window.
 * @param targetParts - Script target tokens of the line.
 * @param preparedWords - Prepared aligned words in spoken order.
 * @returns The candidate, possibly spanning more words.
 */
export function extendCandidateSpan(
  candidate: WindowCandidate,
  targetParts: readonly string[],
  preparedWords: readonly PreparedWord[],
): WindowCandidate {
  const remaining = new Map<string, number>();
  for (const part of targetParts) {
    remaining.set(part, (remaining.get(part) ?? 0) + 1);
  }
  for (let index = candidate.startWord; index <= candidate.endWord; index += 1) {
    const prepared = preparedWords[index];
    if (prepared !== undefined) {
      for (const token of prepared.expandedTokens) {
        const left = remaining.get(token) ?? 0;
        if (left > 0) {
          remaining.set(token, left - 1);
        }
      }
    }
  }
  // Latin tokens the Persian ASR transliterates can never match, so
  // they keep extension going only once every counted token is said:
  // the spoken form of a leading Latin token (the Persian-script
  // spelling of Next.js) is exactly the word extension reaches over.
  const effective = effectiveTargetTokens(targetParts);
  const hasRemaining = (): boolean =>
    effective.some((part) => (remaining.get(part) ?? 0) > 0) ||
    targetParts.some((part) => isLatinScriptToken(part) && (remaining.get(part) ?? 0) > 0);
  const consume = (tokens: readonly string[]): void => {
    for (const token of tokens) {
      const left = remaining.get(token) ?? 0;
      if (left > 0) {
        remaining.set(token, left - 1);
      }
    }
  };
  let { startWord, endWord } = candidate;
  const boundaryTokens = (): { first: string | undefined; last: string | undefined } => ({
    first: preparedWords[startWord]?.expandedTokens[0],
    last: preparedWords[endWord]?.expandedTokens[0],
  });
  const isRestart = (tokens: readonly string[]): boolean => {
    const { first, last } = boundaryTokens();
    return tokens.some((token) => token === first || token === last);
  };
  while (startWord > 0 && hasRemaining()) {
    const current = preparedWords[startWord];
    const previous = preparedWords[startWord - 1];
    if (current === undefined || previous === undefined) {
      break;
    }
    if (current.word.start - previous.word.end >= BURST_GAP_SECONDS) {
      break;
    }
    if (isRestart(previous.expandedTokens)) {
      break;
    }
    startWord -= 1;
    consume(previous.expandedTokens);
  }
  while (endWord < preparedWords.length - 1 && hasRemaining()) {
    const current = preparedWords[endWord];
    const next = preparedWords[endWord + 1];
    if (current === undefined || next === undefined) {
      break;
    }
    if (next.word.start - current.word.end >= BURST_GAP_SECONDS) {
      break;
    }
    if (isRestart(next.expandedTokens)) {
      break;
    }
    endWord += 1;
    consume(next.expandedTokens);
  }
  return startWord === candidate.startWord && endWord === candidate.endWord
    ? candidate
    : { ...candidate, startWord, endWord };
}

/**
 * The time region around the strong candidates a cluster rescue
 * searches for variant takes.
 *
 * @param strong - Accepted windows at or above the strong coverage.
 * @param preparedWords - Prepared aligned words in spoken order.
 * @returns The region start and end in seconds.
 */
function clusterRegion(
  strong: readonly WindowCandidate[],
  preparedWords: readonly PreparedWord[],
): { regionStart: number; regionEnd: number } {
  let regionStart = Number.POSITIVE_INFINITY;
  let regionEnd = Number.NEGATIVE_INFINITY;
  for (const candidate of strong) {
    const firstWord = preparedWords[candidate.startWord];
    const lastWord = preparedWords[candidate.endWord];
    if (firstWord !== undefined) {
      regionStart = Math.min(regionStart, firstWord.word.start);
    }
    if (lastWord !== undefined) {
      regionEnd = Math.max(regionEnd, lastWord.word.end);
    }
  }
  return {
    regionStart: regionStart - CLUSTER_MARGIN_SECONDS,
    regionEnd: regionEnd + CLUSTER_MARGIN_SECONDS,
  };
}

/**
 * Cluster rescue: variant takes near the strong ones often fall under
 * the main coverage floor, so each nearby utterance burst contributes
 * its best window instead.
 *
 * @param accepted - Accepted windows, mutated by pushes.
 * @param targetParts - Script target tokens of the line.
 * @param preparedWords - Prepared aligned words in spoken order.
 * @param maxCandidates - Most candidates kept for the line.
 * @param maxRawTokens - Largest raw token count a rescue window may span.
 */
export function rescueClusterVariants(
  accepted: WindowCandidate[],
  targetParts: readonly string[],
  preparedWords: readonly PreparedWord[],
  maxCandidates: number,
  maxRawTokens: number,
): void {
  const strong = accepted.filter((candidate) => candidate.coverage >= STRONG_COVERAGE);
  if (strong.length === 0 || accepted.length >= maxCandidates) {
    return;
  }
  const { regionStart, regionEnd } = clusterRegion(strong, preparedWords);
  let burstStart = 0;
  for (let index = 0; index <= preparedWords.length; index += 1) {
    const previous = preparedWords[index - 1];
    const current = preparedWords[index];
    const burstEnds =
      index === preparedWords.length ||
      (previous !== undefined &&
        current !== undefined &&
        current.word.start - previous.word.end >= BURST_GAP_SECONDS);
    if (!burstEnds) {
      continue;
    }
    const burstEnd = index - 1;
    const currentBurstStart = burstStart;
    const firstWord = preparedWords[currentBurstStart];
    const lastWord = preparedWords[burstEnd];
    burstStart = index;
    if (firstWord === undefined || lastWord === undefined) {
      continue;
    }
    if (lastWord.word.end < regionStart || firstWord.word.start > regionEnd) {
      continue;
    }
    const overlapsAccepted = accepted.some((other) => {
      const overlapWords = Math.max(
        0,
        Math.min(burstEnd, other.endWord) - Math.max(currentBurstStart, other.startWord) + 1,
      );
      return (
        overlapWords >
        0.5 * Math.min(burstEnd - currentBurstStart + 1, other.endWord - other.startWord + 1)
      );
    });
    if (overlapsAccepted) {
      continue;
    }
    const best = bestWindowInBurst(
      targetParts,
      preparedWords,
      currentBurstStart,
      burstEnd,
      maxRawTokens,
    );
    if (best !== undefined) {
      accepted.push(best);
      if (accepted.length >= maxCandidates) {
        return;
      }
    }
  }
}
