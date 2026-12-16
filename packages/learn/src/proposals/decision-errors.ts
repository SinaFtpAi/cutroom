import { LearningError, learningFinding } from './errors.js';

/** Finding code when a non-owner tries to decide (P9.11 role too low). */
export const PROPOSAL_DECISION_ROLE_CODE = 'CR-E9502' as const;
/** Finding code for a malformed or unapplicable decision (P9 server invalid request). */
export const PROPOSAL_DECISION_INVALID_CODE = 'CR-E9505' as const;
/** Finding code for approving without replay evals (P13.06). */
export const PROPOSAL_DECISION_EVALS_CODE = 'CR-E9804' as const;

/** Every registered finding code a proposal decision can raise. */
export type ProposalDecisionFindingCode =
  | typeof PROPOSAL_DECISION_ROLE_CODE
  | typeof PROPOSAL_DECISION_INVALID_CODE
  | typeof PROPOSAL_DECISION_EVALS_CODE;

/**
 * Builds the error a proposal decision throws. Every code is one of the
 * registered, documented constants above; there is no literal fallback
 * that could bypass the finding registry.
 *
 * @param code - Registered finding code for this refusal.
 * @param message - One sentence on what failed.
 * @param hint - One sentence on the exact fix.
 * @returns A learning error whose finding core and server callers can render.
 */
export function decisionError(
  code: ProposalDecisionFindingCode,
  message: string,
  hint: string,
): LearningError {
  return new LearningError(learningFinding(code, { message, hint }));
}
