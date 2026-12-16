import {
  PROPOSAL_DECISION_EVALS_CODE,
  PROPOSAL_DECISION_INVALID_CODE,
  PROPOSAL_DECISION_ROLE_CODE,
  decisionError,
} from './decision-errors.js';
import type { DecisionProposalRow, ProposalDecisionActor } from './decision-types.js';

/**
 * Whether a decision signal has aborted by now. Read through a helper so
 * checks after each awaited port see a late abort.
 *
 * @param signal - Signal to read, when given.
 * @returns True when the signal is aborted.
 */
export function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Refuses a decision from a blank account or a non-owner before any
 * store read or side effect.
 *
 * @param actor - Account making the decision.
 * @param proposalId - Proposal named in the refusal.
 * @throws {LearningError} CR-E9505 for a blank account id; CR-E9502 for a non-owner.
 */
export function assertOwner(actor: ProposalDecisionActor, proposalId: string): void {
  if (typeof actor.userId !== 'string' || actor.userId.trim() === '') {
    throw decisionError(
      PROPOSAL_DECISION_INVALID_CODE,
      'A proposal decision needs the account id of the person who made it.',
      'Pass the signed-in owner account id as the decision actor.',
    );
  }
  if (actor.isOwner !== true && actor.role !== 'owner') {
    throw decisionError(
      PROPOSAL_DECISION_ROLE_CODE,
      `Only an owner can decide proposal "${proposalId}"; "${actor.userId}" is not an owner.`,
      'Ask a project owner to decide this proposal; agents and other roles cannot approve format changes.',
    );
  }
}

/**
 * Refuses a second decision on a proposal that is no longer undecided.
 *
 * @param proposal - Proposal row before the decision.
 * @throws {LearningError} CR-E9505 when the proposal is already decided.
 */
export function assertUndecided(proposal: DecisionProposalRow): void {
  if (
    proposal.state === 'approved' ||
    proposal.state === 'rejected' ||
    proposal.state === 'changes'
  ) {
    throw decisionError(
      PROPOSAL_DECISION_INVALID_CODE,
      `Proposal "${proposal.id}" is already "${proposal.state}" and cannot be decided again.`,
      'Let the learning pass write a new proposal for a fresh decision.',
    );
  }
}

/**
 * Returns a trimmed required reason, refusing a blank one before side effects.
 *
 * @param note - Owner reason from the decision input.
 * @param proposalId - Proposal named in the refusal.
 * @param action - Decision name for the message.
 * @returns The trimmed reason.
 * @throws {LearningError} CR-E9505 when the note is blank.
 */
export function requiredNote(note: string | undefined, proposalId: string, action: string): string {
  const trimmed = note?.trim() ?? '';
  if (trimmed === '') {
    throw decisionError(
      PROPOSAL_DECISION_INVALID_CODE,
      `The ${action} decision on proposal "${proposalId}" needs a reason.`,
      'Pass the owner reason so the decision is recorded and the learning agent can act on it.',
    );
  }
  return trimmed;
}

/**
 * Trims an optional decision note; a blank note becomes null.
 *
 * @param note - Optional owner note.
 * @returns The trimmed note, or null when blank.
 */
export function optionalNote(note: string | undefined): string | null {
  const trimmed = note?.trim() ?? '';
  return trimmed === '' ? null : trimmed;
}

/**
 * Checks that a proposal is ready for approval and has a format to update.
 *
 * @param proposal - Proposal being approved.
 * @returns The trimmed non-blank format id.
 * @throws {LearningError} CR-E9505 when not ready or missing its format id.
 */
export function requireApprovalFormatId(proposal: DecisionProposalRow): string {
  if (proposal.state !== 'ready') {
    throw decisionError(
      PROPOSAL_DECISION_INVALID_CODE,
      `Proposal "${proposal.id}" is "${proposal.state}"; only a ready proposal with replay numbers can be approved.`,
      'Run the replay test for this proposal and wait until it is ready.',
    );
  }
  const formatId = proposal.formatId?.trim() ?? '';
  if (formatId === '') {
    throw decisionError(
      PROPOSAL_DECISION_INVALID_CODE,
      `Proposal "${proposal.id}" has no format to update.`,
      'Set the proposal format id before approving it.',
    );
  }
  return formatId;
}

/**
 * Validates the evidence event ids an approval rests on: a non-empty list
 * of unique non-blank feedback event ids (C14).
 *
 * @param proposal - Proposal being approved.
 * @returns The validated evidence ids in stored order.
 * @throws {LearningError} CR-E9505 when evidence is missing, blank or repeated.
 */
export function evidenceIdsForApproval(proposal: DecisionProposalRow): string[] {
  const raw: unknown = proposal.evidenceEventIds;
  if (!Array.isArray(raw)) {
    throw decisionError(
      PROPOSAL_DECISION_INVALID_CODE,
      `Proposal "${proposal.id}" has no valid evidence event ids and cannot be approved.`,
      'Proposals must cite the open feedback event ids they rest on before an owner approves them.',
    );
  }
  const values = raw as readonly unknown[];
  if (values.length === 0) {
    throw decisionError(
      PROPOSAL_DECISION_INVALID_CODE,
      `Proposal "${proposal.id}" has no evidence event ids and cannot be approved.`,
      'Cite at least one feedback event id in evidenceEventIds before approving this proposal.',
    );
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== 'string' || value.trim() === '') {
      throw decisionError(
        PROPOSAL_DECISION_INVALID_CODE,
        `Proposal "${proposal.id}" has a blank or non-string evidence event id.`,
        'Use non-blank feedback event id strings in evidenceEventIds.',
      );
    }
    if (seen.has(value)) {
      throw decisionError(
        PROPOSAL_DECISION_INVALID_CODE,
        `Proposal "${proposal.id}" repeats evidence event id "${value}".`,
        'Cite each feedback event id once in evidenceEventIds.',
      );
    }
    seen.add(value);
    ids.push(value);
  }
  return ids;
}

/**
 * Names the proposal and every evidence id, the P9.13 version reason contract.
 *
 * @param proposal - Proposal being approved.
 * @param evidenceIds - Validated non-empty evidence event ids.
 * @returns The one-line format-version reason.
 */
export function approvalReason(
  proposal: DecisionProposalRow,
  evidenceIds: readonly string[],
): string {
  return `Approved proposal "${proposal.id}" with evidence ${evidenceIds.join(', ')}.`;
}

/**
 * Refuses approval when no stored replay evaluation matches the proposal.
 *
 * @param proposal - Proposal being approved.
 * @param evals - Evaluations read for the proposal.
 * @throws {LearningError} CR-E9804 when no row belongs to this proposal.
 */
export function assertReplayEvaluation(
  proposal: DecisionProposalRow,
  evals: readonly { proposalId: string }[],
): void {
  if (!evals.some((row) => row.proposalId === proposal.id)) {
    throw decisionError(
      PROPOSAL_DECISION_EVALS_CODE,
      `Proposal "${proposal.id}" has no replay evaluations and cannot be approved.`,
      'Run the replay test for this proposal and review its numbers before approving it.',
    );
  }
}
