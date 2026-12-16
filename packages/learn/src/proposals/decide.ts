import { applyParsedProposalChange } from './apply-proposal-change.js';
import { parseProposalChange } from './parse-proposal-change.js';
import type { ParsedProposalChange } from './parse-proposal-change.js';
import {
  PROPOSAL_DECISION_EVALS_CODE,
  PROPOSAL_DECISION_INVALID_CODE,
  PROPOSAL_DECISION_ROLE_CODE,
  decisionError,
} from './decision-errors.js';
import type {
  DecideProposalInput,
  DecisionProposalRow,
  LearningChangesRequest,
  ProposalDecisionResult,
  ProposalFormatSnapshot,
  PublishedProposalFormatVersion,
} from './decision-types.js';
import {
  approvalReason,
  assertOwner,
  assertReplayEvaluation,
  assertUndecided,
  evidenceIdsForApproval,
  optionalNote,
  requireApprovalFormatId,
  requiredNote,
  signalAborted,
} from './decision-validation.js';

export type {
  DecideProposalInput,
  DecisionProposalRow,
  DecisionProposalStore,
  LearningChangesPort,
  LearningChangesRequest,
  ProposalDecisionActor,
  ProposalDecisionKind,
  ProposalDecisionResult,
  ProposalFormatSnapshot,
  ProposalFormatVersions,
  PublishProposalVersionInput,
  PublishedProposalFormatVersion,
} from './decision-types.js';
export {
  PROPOSAL_DECISION_EVALS_CODE,
  PROPOSAL_DECISION_INVALID_CODE,
  PROPOSAL_DECISION_ROLE_CODE,
};

/**
 * Proposal decisions (P13.08; `plan/factory.md` section 6, C14): only an
 * owner decides; approval publishes exactly one new format version whose
 * reason names the proposal id and evidence ids, rejection stores the
 * reason, and ask-for-changes sends the reason back to the learning agent.
 * The ports mirror the P9.13 format-version service and proposal store.
 */

/**
 * Throws the refusal for an unknown proposal id.
 *
 * @param proposalId - Proposal id that was not found.
 * @throws {LearningError} CR-E9505 when no proposal has the id.
 */
function refuseUnknownProposal(proposalId: string): never {
  throw decisionError(
    PROPOSAL_DECISION_INVALID_CODE,
    `No proposal with id "${proposalId}" exists.`,
    'List proposals with GET /api/proposals and retry with a known proposal id.',
  );
}

/**
 * Stores a rejection with its required reason and no format version.
 *
 * @param input - Decision inputs and ports.
 * @param proposal - Undecided proposal row.
 * @returns The rejected decision result.
 */
async function rejectProposal(
  input: DecideProposalInput,
  proposal: DecisionProposalRow,
): Promise<ProposalDecisionResult> {
  const reason = requiredNote(input.note, proposal.id, 'rejection');
  const updated = await input.store.updateDecision(
    proposal.id,
    {
      state: 'rejected',
      decidedBy: input.actor.userId,
      decidedNote: reason,
      formatVersionId: null,
    },
    input.signal,
  );
  return { status: 'rejected', proposal: updated };
}

/**
 * Whether a stored changes request already matches the request to send.
 *
 * @param stored - Request found by proposal id.
 * @param wanted - Request this decision wants to deliver.
 * @returns True when every requested field matches.
 */
function sameChangesRequest(
  stored: LearningChangesRequest,
  wanted: LearningChangesRequest,
): boolean {
  return (
    stored.proposalId === wanted.proposalId &&
    stored.formatId === wanted.formatId &&
    stored.reason === wanted.reason &&
    stored.actorId === wanted.actorId
  );
}

/**
 * Sends an ask-for-changes reason once per proposal id and stores the
 * `changes` state. The send lookup keeps a retry after a failed state
 * write from delivering the same request twice.
 *
 * @param input - Decision inputs and ports.
 * @param proposal - Undecided proposal row.
 * @returns The changes decision result, or aborted after a late signal.
 */
async function askForChanges(
  input: DecideProposalInput,
  proposal: DecisionProposalRow,
): Promise<ProposalDecisionResult> {
  const reason = requiredNote(input.note, proposal.id, 'ask-for-changes');
  const request: LearningChangesRequest = {
    proposalId: proposal.id,
    formatId: proposal.formatId,
    reason,
    actorId: input.actor.userId,
  };
  const sent = await input.learningAgent.findSentChanges(proposal.id, input.signal);
  if (signalAborted(input.signal)) {
    return { status: 'aborted' };
  }
  if (sent === undefined || !sameChangesRequest(sent, request)) {
    await input.learningAgent.sendBack(request, input.signal);
    if (signalAborted(input.signal)) {
      return { status: 'aborted' };
    }
  }
  const updated = await input.store.updateDecision(
    proposal.id,
    {
      state: 'changes',
      decidedBy: input.actor.userId,
      decidedNote: reason,
      formatVersionId: null,
    },
    input.signal,
  );
  return { status: 'changes', proposal: updated, reason };
}

/**
 * Applies the parsed change to the current format snapshot and publishes
 * one new format version carrying the proposal id. Returns undefined when
 * the signal aborts before or after publication, so the caller can report
 * an abort and a retry can find the published version by proposal id.
 *
 * @param input - Decision inputs and ports.
 * @param formatId - Format being updated.
 * @param proposal - Proposal being approved.
 * @param parsed - Validated change action.
 * @param reason - P9.13 version reason carrying proposal and evidence ids.
 * @returns The published version, or undefined when the signal aborted.
 */
async function publishProposalVersion(
  input: DecideProposalInput,
  formatId: string,
  proposal: DecisionProposalRow,
  parsed: ParsedProposalChange,
  reason: string,
): Promise<PublishedProposalFormatVersion | undefined> {
  const current: ProposalFormatSnapshot | undefined =
    await input.formatVersions.getCurrentFormatVersion(formatId, input.signal);
  if (signalAborted(input.signal)) {
    return undefined;
  }
  if (current === undefined) {
    throw decisionError(
      PROPOSAL_DECISION_INVALID_CODE,
      `Format "${formatId}" has no current version to base the approved change on.`,
      'Publish a format version first, then approve the proposal.',
    );
  }
  const next = applyParsedProposalChange(current, proposal.id, parsed);
  if (signalAborted(input.signal)) {
    return undefined;
  }
  const published = await input.formatVersions.publishFormatVersion(
    formatId,
    {
      proposalId: proposal.id,
      preset: next.preset,
      playbook: next.playbook,
      rubric: next.rubric,
      stations: next.stations,
      reason,
      actor: `user:${input.actor.userId}`,
    },
    input.signal,
  );
  if (signalAborted(input.signal)) {
    return undefined;
  }
  return { id: published.id, format: next };
}

/**
 * Approves a ready proposal with evidence and replay evals, publishing
 * exactly one format version keyed by proposal id and then storing the
 * decision state.
 *
 * @param input - Decision inputs and ports.
 * @param proposal - Undecided proposal row.
 * @returns The approved result, or aborted after a late signal.
 */
async function approveProposal(
  input: DecideProposalInput,
  proposal: DecisionProposalRow,
): Promise<ProposalDecisionResult> {
  const formatId = requireApprovalFormatId(proposal);
  const evidenceIds = evidenceIdsForApproval(proposal);
  const parsed = parseProposalChange(proposal);
  const evals = await input.store.listProposalEvals(proposal.id, input.signal);
  if (signalAborted(input.signal)) {
    return { status: 'aborted' };
  }
  assertReplayEvaluation(proposal, evals);
  const reason = approvalReason(proposal, evidenceIds);
  let version = await input.formatVersions.findFormatVersionForProposal(
    formatId,
    proposal.id,
    input.signal,
  );
  if (signalAborted(input.signal)) {
    return { status: 'aborted' };
  }
  if (version === undefined) {
    version = await publishProposalVersion(input, formatId, proposal, parsed, reason);
    if (version === undefined) {
      return { status: 'aborted' };
    }
  }
  const updated = await input.store.updateDecision(
    proposal.id,
    {
      state: 'approved',
      decidedBy: input.actor.userId,
      decidedNote: optionalNote(input.note),
      formatVersionId: version.id,
    },
    input.signal,
  );
  return {
    status: 'approved',
    proposal: updated,
    formatVersion: version.format,
    formatVersionId: version.id,
    reason,
  };
}

/**
 * Decides one proposal as its owner: approval checks readiness, evidence
 * and matching replay evaluations, applies the change and publishes
 * exactly one format version; rejection stores its reason; ask-for-changes
 * sends the reason once to the learning agent before storing `changes`.
 * Refusals throw before any side effect.
 *
 * @param input - Proposal id, decision, owner actor, note, signal and ports.
 * @returns The stored decision and, for approval, the new format version.
 * @throws {LearningError} CR-E9502 for a non-owner; CR-E9804 when approval
 *   has no replay evaluations; CR-E9505 for unknown, decided or invalid input.
 */
export async function decideProposal(input: DecideProposalInput): Promise<ProposalDecisionResult> {
  if (signalAborted(input.signal)) {
    return { status: 'aborted' };
  }
  assertOwner(input.actor, input.proposalId);
  const proposal = await input.store.findById(input.proposalId, input.signal);
  if (signalAborted(input.signal)) {
    return { status: 'aborted' };
  }
  if (proposal === undefined) {
    refuseUnknownProposal(input.proposalId);
  }
  assertUndecided(proposal);
  if (input.decision === 'rejected') {
    return rejectProposal(input, proposal);
  }
  if (input.decision === 'changes') {
    return askForChanges(input, proposal);
  }
  return approveProposal(input, proposal);
}
