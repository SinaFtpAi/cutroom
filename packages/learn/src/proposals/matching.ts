import { canonicalJson } from '../../../core/src/canonical.js';

import type {
  LearningProposalCandidate,
  LearningRejectedProposal,
  ProposalKind,
  SkippedLearningProposal,
} from './types.js';

/**
 * Rejected-idea matching (P13.05; `plan/factory.md` section 6): a
 * proposal matching a rejected one is not written again, and duplicate
 * candidates in one run land once.
 */

/**
 * The fields two proposals must agree on to be the same idea.
 */
export interface MatchableProposal {
  /** Proposal kind. */
  kind: ProposalKind;
  /** Proposal title. */
  title: string;
  /** Structured change. */
  change: Readonly<Record<string, unknown>>;
}

/**
 * Normalises a proposal title for comparison: lowercase, collapse every
 * whitespace run to one space, trim.
 *
 * @param title - Title to normalise.
 * @returns The normalised title.
 */
function normaliseTitle(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/gu, ' ');
}

/**
 * Whether two proposals express the same idea: same kind and either the
 * same normalised title or the same canonical change. The change
 * comparison is independent of object key order.
 *
 * @param first - First proposal.
 * @param second - Second proposal, accepted or rejected.
 * @returns True when the two proposals match.
 */
export function proposalsMatch(first: MatchableProposal, second: MatchableProposal): boolean {
  if (first.kind !== second.kind) {
    return false;
  }
  if (normaliseTitle(first.title) === normaliseTitle(second.title)) {
    return true;
  }
  return canonicalJson(first.change) === canonicalJson(second.change);
}

/**
 * Splits proposed candidates into accepted ones and skipped ones: a
 * candidate matching a rejected proposal is skipped as `rejected`; a
 * candidate matching an earlier accepted candidate is skipped as
 * `duplicate`. The first accepted idea wins, so each idea lands once.
 *
 * @param candidates - Validated candidates in agent order.
 * @param rejectedProposals - Rejected proposals of the format.
 * @returns Accepted candidates and skipped candidates with reasons.
 */
export function filterProposedChanges(
  candidates: readonly LearningProposalCandidate[],
  rejectedProposals: readonly LearningRejectedProposal[],
): {
  accepted: LearningProposalCandidate[];
  skipped: SkippedLearningProposal[];
} {
  const accepted: LearningProposalCandidate[] = [];
  const skipped: SkippedLearningProposal[] = [];
  for (const candidate of candidates) {
    if (rejectedProposals.some((rejected) => proposalsMatch(candidate, rejected))) {
      skipped.push({ reason: 'rejected', proposal: structuredClone(candidate) });
      continue;
    }
    if (accepted.some((earlier) => proposalsMatch(candidate, earlier))) {
      skipped.push({ reason: 'duplicate', proposal: structuredClone(candidate) });
      continue;
    }
    accepted.push(structuredClone(candidate));
  }
  return { accepted, skipped };
}
