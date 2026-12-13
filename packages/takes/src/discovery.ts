import { rescueClusterVariants } from './cluster-rescue.js';
import {
  acceptWindows,
  dropBurstFragments,
  dropCoveredCandidates,
  enumerateWindows,
  orderWindowsForAcceptance,
} from './windows.js';
import type { WindowCandidate } from './windows.js';
import type { PreparedWord } from './words.js';

/**
 * Candidate discovery orchestration (task P4.01): enumerate windows
 * (`windows.ts`), accept and prune them, rescue cluster variants
 * (`cluster-rescue.ts`) and extend cores to utterance edges
 * (`extension.ts`), and return the survivors earliest first.
 * Re-exports the pieces `match.ts` and the untimed assignment consume.
 */

export { STRONG_COVERAGE, extendCandidateSpan } from './extension.js';
export type { WindowCandidate } from './windows.js';

/**
 * Discovers the candidate windows of one line: enumerate, accept
 * coverage-first with suppression, drop same-burst fragments, rescue
 * cluster variants, and return the survivors earliest first.
 *
 * @param targetParts - Script target tokens of the line.
 * @param preparedWords - Prepared aligned words in spoken order.
 * @param maxCandidates - Most candidates kept for the line.
 * @param minCoverage - Lowest coverage a main-search window must reach.
 * @returns The accepted windows, earliest first.
 */
export function discoverLineCandidates(
  targetParts: readonly string[],
  preparedWords: readonly PreparedWord[],
  maxCandidates: number,
  minCoverage: number,
): WindowCandidate[] {
  const targetLength = targetParts.length;
  if (targetLength === 0) {
    return [];
  }
  // A take may say the line plus slips and a false start, but not two
  // whole lines: the raw-token cap keeps windows inside one attempt.
  const maxRawTokens = targetLength + Math.max(8, targetLength);
  const ordered = orderWindowsForAcceptance(
    enumerateWindows(targetParts, preparedWords, minCoverage, maxRawTokens),
    preparedWords,
  );
  let accepted = acceptWindows(ordered, maxCandidates);
  accepted = dropCoveredCandidates(accepted);
  accepted = dropBurstFragments(accepted, preparedWords);
  rescueClusterVariants(accepted, targetParts, preparedWords, maxCandidates, maxRawTokens);
  accepted.sort((first, second) => first.startWord - second.startWord);
  return accepted;
}
