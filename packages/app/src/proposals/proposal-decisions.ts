import type { ProjectRole } from '@cutwright/schema';

import type { ProposalsMessageKey } from './messages.js';
import { REPLAYABLE_PROPOSAL_KINDS } from './types.js';
import type {
  ProposalDecision,
  ProposalDecisionDraft,
  ProposalKind,
  ProposalView,
  ProposalViewPatch,
} from './types.js';

/**
 * Owner decision rules of the Proposals page (task P13.09): which
 * conditions gate approval (ready, evidence, replay numbers), that
 * reject and ask-for-changes work on any undecided proposal (P13.08),
 * and how a narrow decision reply merges into the card already shown.
 */

/**
 * Whether a proposal kind needs stored replay numbers before the owner
 * can approve it (`plan/factory.md` section 6).
 *
 * @param kind - The proposal kind.
 * @returns True for preset, playbook, skill and judge-rubric proposals.
 */
export function proposalNeedsReplay(kind: ProposalKind): boolean {
  return (REPLAYABLE_PROPOSAL_KINDS as readonly ProposalKind[]).includes(kind);
}

/**
 * Whether a proposal is already decided. Reject and ask-for-changes are
 * allowed on any undecided proposal (P13.08); decided cards show their
 * outcome and no decision form.
 *
 * @param proposal - The proposal to check.
 * @returns True for approved, rejected or changes states.
 */
export function proposalIsDecided(proposal: ProposalView): boolean {
  return (
    proposal.state === 'approved' || proposal.state === 'rejected' || proposal.state === 'changes'
  );
}

/**
 * The reasons one decision cannot be made yet, in display order. Approval
 * needs a ready proposal, evidence and replay numbers for a replayable
 * kind; rejection and ask-for-changes only need an undecided proposal,
 * matching the P13.08 server rule.
 *
 * @param proposal - The proposal to check.
 * @param decision - The owner decision being considered.
 * @returns Message keys, empty when that decision is allowed.
 */
export function proposalDecisionBlockers(
  proposal: ProposalView,
  decision: ProposalDecision,
): ProposalsMessageKey[] {
  if (decision !== 'approved') {
    return [];
  }
  const blockers: ProposalsMessageKey[] = [];
  if (proposal.state !== 'ready') {
    blockers.push('proposals.notReady');
  }
  if (proposal.evidenceEventIds.length === 0) {
    blockers.push('proposals.evidenceMissing');
  }
  if (proposalNeedsReplay(proposal.kind) && proposal.evals.length === 0) {
    blockers.push('proposals.replayMissing');
  }
  return blockers;
}

/**
 * Whether one proposal can receive one decision: it is undecided and has
 * no blocker for that decision.
 *
 * @param proposal - The proposal to check.
 * @param decision - The owner decision being considered.
 * @returns True when the decision is allowed.
 */
export function proposalDecidable(proposal: ProposalView, decision: ProposalDecision): boolean {
  return !proposalIsDecided(proposal) && proposalDecisionBlockers(proposal, decision).length === 0;
}

/**
 * Whether a role may make one decision on one proposal: only an owner,
 * and only when that decision is allowed.
 *
 * @param role - The signed-in user's project role.
 * @param proposal - The proposal to decide.
 * @param decision - The owner decision being considered.
 * @returns True when that action is allowed.
 */
export function canDecideProposal(
  role: ProjectRole,
  proposal: ProposalView,
  decision: ProposalDecision,
): boolean {
  return role === 'owner' && proposalDecidable(proposal, decision);
}

/**
 * The first problem with a decision the owner is about to record, or
 * null when it can be sent. Reject and ask-for-changes need a reason;
 * approve does not. Only approval needs ready, evidence and replay
 * numbers.
 *
 * @param proposal - The proposal being decided.
 * @param draft - The typed decision.
 * @returns The message key of the problem, or null.
 */
export function validateProposalDecision(
  proposal: ProposalView,
  draft: ProposalDecisionDraft,
): ProposalsMessageKey | null {
  if (!proposalDecidable(proposal, draft.decision)) {
    return 'proposals.notDecidable';
  }
  if ((draft.decision === 'rejected' || draft.decision === 'changes') && draft.note.trim() === '') {
    return 'proposals.reasonRequired';
  }
  return null;
}

/**
 * Merges a decision update into the proposal already shown, keeping every
 * field the update omitted. A P13.08 reply carries no `evals` and a
 * narrow route row carries no `change`, evidence or `createdAt`, so the
 * replay numbers and evidence survive the decision.
 *
 * @param existing - The proposal on the page.
 * @param update - The fields the server returned.
 * @returns The merged proposal.
 */
function mergeProposalUpdate(existing: ProposalView, update: ProposalViewPatch): ProposalView {
  return {
    ...existing,
    formatId: update.formatId === undefined ? existing.formatId : update.formatId,
    kind: update.kind ?? existing.kind,
    title: update.title ?? existing.title,
    change: update.change ?? existing.change,
    evidenceEventIds: update.evidenceEventIds ?? existing.evidenceEventIds,
    state: update.state ?? existing.state,
    decidedBy: update.decidedBy === undefined ? existing.decidedBy : update.decidedBy,
    decidedNote: update.decidedNote === undefined ? existing.decidedNote : update.decidedNote,
    formatVersionId:
      update.formatVersionId === undefined ? existing.formatVersionId : update.formatVersionId,
    createdAt: update.createdAt ?? existing.createdAt,
    evals: update.evals ?? existing.evals,
  };
}

/**
 * Builds a full proposal row from an update for a proposal the page did
 * not show yet, filling absent detail with empty values.
 *
 * @param update - The fields the server returned.
 * @returns The proposal the page renders.
 */
function proposalViewFromPatch(update: ProposalViewPatch): ProposalView {
  return {
    id: update.id,
    formatId: update.formatId ?? null,
    kind: update.kind ?? 'engine-issue',
    title: update.title ?? '',
    change: update.change ?? {},
    evidenceEventIds: update.evidenceEventIds ?? [],
    state: update.state ?? 'draft',
    decidedBy: update.decidedBy ?? null,
    decidedNote: update.decidedNote ?? null,
    formatVersionId: update.formatVersionId ?? null,
    createdAt: update.createdAt ?? '',
    evals: update.evals ?? [],
  };
}

/**
 * Applies a decision reply to the page list: merges the fields the reply
 * carried into the row with the same id, or appends the row when the
 * proposal was not on the page yet. The input is not mutated.
 *
 * @param proposals - Proposals currently shown.
 * @param updated - The update the server returned.
 * @returns A new list.
 */
export function applyProposalDecision(
  proposals: readonly ProposalView[],
  updated: ProposalViewPatch,
): ProposalView[] {
  const index = proposals.findIndex((proposal) => proposal.id === updated.id);
  if (index === -1) {
    return [...proposals, proposalViewFromPatch(updated)];
  }
  return proposals.map((proposal, position) =>
    position === index ? mergeProposalUpdate(proposal, updated) : proposal,
  );
}
