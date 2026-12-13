import { STRONG_COVERAGE } from './extension.js';
import { tokenCoverage } from './words.js';
import type { PreparedWord } from './words.js';
import { BURST_GAP_SECONDS } from './windows.js';
import type { WindowCandidate } from './windows.js';

/**
 * Cluster rescue for take matching (task P4.01): variant takes near a
 * line's strong candidates often fall under the main coverage floor,
 * so each nearby utterance burst contributes its best window instead.
 * Split from `extension.ts` so candidate extension stays the single
 * focused module its docstring describes.
 */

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
    const expandedWords: string[][] = [];
    let rawCount = 0;
    for (let endWord = startWord; endWord <= burstEnd; endWord += 1) {
      const prepared = preparedWords[endWord];
      if (prepared === undefined) {
        break;
      }
      expandedWords.push(prepared.expandedTokens);
      rawCount += prepared.rawCount;
      if (rawCount > maxRawTokens) {
        break;
      }
      if (rawCount === 0) {
        continue;
      }
      const { coverage, matched } = tokenCoverage(targetParts, expandedWords);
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
 * Rescues variant takes near a line's strong candidates: each nearby
 * utterance burst that does not mostly overlap an accepted candidate
 * contributes its best window.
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
