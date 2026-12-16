import { PROPOSAL_EVALS_REQUIRED_CODE } from './types.js';
import type { ProposalEvalRow } from './types.js';

/**
 * Proposal approval rule (P13.06; F-134, `plan/factory.md` section 6):
 * a proposal is shown and decided only with its replay numbers, and a
 * proposal with no stored `proposal_evals` rows cannot be approved. The
 * API decide route calls this check before changing a proposal state.
 */

/** Result of checking whether one proposal has replay numbers. */
export type ProposalApprovalCheck =
  | { ok: true }
  | {
      ok: false;
      code: typeof PROPOSAL_EVALS_REQUIRED_CODE;
      message: string;
      hint: string;
    };

/**
 * Checks that a proposal has at least one stored replay evaluation row, so
 * a proposal without evals cannot be approved through the API. Only rows
 * whose `proposalId` matches count.
 *
 * @param proposalId - Proposal the owner wants to approve.
 * @param evals - Stored evaluation rows read for that proposal.
 * @returns `{ ok: true }` when at least one matching row exists; otherwise
 *   the `CR-E9804` refusal with its message and hint.
 */
export function checkProposalApprovable(
  proposalId: string,
  evals: readonly ProposalEvalRow[],
): ProposalApprovalCheck {
  const trimmedProposalId = proposalId.trim();
  const hasMatchingEvaluation =
    trimmedProposalId !== '' && evals.some((row) => row.proposalId === trimmedProposalId);
  if (hasMatchingEvaluation) {
    return { ok: true };
  }
  return {
    ok: false,
    code: PROPOSAL_EVALS_REQUIRED_CODE,
    message: `Proposal "${proposalId}" has no replay evaluations and cannot be approved.`,
    hint: 'Run the replay test for this proposal and review its numbers before approving it.',
  };
}
