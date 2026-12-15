import { CutroomError, FINDINGS, finding } from '../../../core/src/findings.js';

/**
 * Proposal decisions (P13.08; `plan/factory.md` section 6, C14): only an
 * owner decides; approval publishes exactly one new format version whose
 * reason names the proposal id and evidence ids, rejection stores the
 * reason, and ask-for-changes sends the reason back to the learning agent.
 * The ports mirror the P9.13 format-version service and proposal store.
 */

/** Finding code when a non-owner tries to decide (P9.11 role too low). */
export const PROPOSAL_DECISION_ROLE_CODE = 'CR-E9502' as const;
/** Finding code for a malformed or unapplicable decision (P9 server invalid request). */
export const PROPOSAL_DECISION_INVALID_CODE = 'CR-E9505' as const;
/** Finding code for approving without replay evals (P13.06). */
export const PROPOSAL_DECISION_EVALS_CODE = 'CR-E9804' as const;

/** Decisions an owner can make on one proposal. */
export type ProposalDecisionKind = 'approved' | 'rejected' | 'changes';

/** Account deciding a proposal, with role or explicit ownership for the C14 rule. */
export interface ProposalDecisionActor {
  /** Account id stored in `proposals.decided_by`. */
  userId: string;
  /** Project role, when known. */
  role?: 'owner' | 'approver' | 'operator' | 'viewer' | undefined;
  /** Explicit owner flag for callers that know only ownership. */
  isOwner?: boolean | undefined;
}

/** One stored proposal row (`proposals`, architecture section 11). */
export interface DecisionProposalRow {
  /** Unique proposal id. */
  id: string;
  /** Format the proposal changes, when known. */
  formatId: string | null;
  /** Proposal kind (`proposals.kind`). */
  kind:
    'preset' | 'playbook' | 'golden' | 'skill' | 'judge-rubric' | 'block-request' | 'engine-issue';
  /** Short title shown in the app. */
  title: string;
  /** Structured change object. */
  change: Readonly<Record<string, unknown>>;
  /** Feedback event ids the proposal rests on. */
  evidenceEventIds: readonly string[];
  /** Proposal state (`proposals.state`). */
  state: 'draft' | 'evaluating' | 'ready' | 'approved' | 'rejected' | 'changes';
  /** Owner account id once decided. */
  decidedBy: string | null;
  /** Stored decision reason once decided. */
  decidedNote: string | null;
  /** Format version created by approval. */
  formatVersionId: string | null;
  /** When the proposal was written (ISO 8601). */
  createdAt: string;
}

/** Persistence for proposals and replay evaluations used by a decision. */
export interface DecisionProposalStore {
  /** Finds one proposal by id, or undefined when unknown. */
  findById(proposalId: string, signal?: AbortSignal): Promise<DecisionProposalRow | undefined>;
  /** Writes decision fields and returns the updated row. */
  updateDecision(
    proposalId: string,
    patch: Pick<DecisionProposalRow, 'state' | 'decidedBy' | 'decidedNote' | 'formatVersionId'> & {
      state: ProposalDecisionKind;
    },
    signal?: AbortSignal,
  ): Promise<DecisionProposalRow>;
  /** Lists replay evaluations; only rows with this proposal id satisfy approval. */
  listProposalEvals(
    proposalId: string,
    signal?: AbortSignal,
  ): Promise<readonly { proposalId: string }[]>;
}

/** Current format-version content a proposal change applies to. */
export interface ProposalFormatSnapshot {
  /** Full preset object. */
  preset: Record<string, unknown>;
  /** Format playbook text. */
  playbook: string;
  /** Judge rubric text. */
  rubric: string;
  /** Station names of the format line. */
  stations: readonly string[];
}

/** Input to publish one new format version, mirroring P9.13 `publishFormatVersion`. */
export interface PublishProposalVersionInput {
  /** Full preset of the new version. */
  preset: Record<string, unknown>;
  /** Playbook text of the new version. */
  playbook: string;
  /** Rubric text of the new version. */
  rubric: string;
  /** Station line of the new version. */
  stations: readonly string[];
  /** One-line reason carrying the proposal id and evidence event ids. */
  reason: string;
  /** Version author in P9.13 actor form, `user:<account id>`. */
  actor: string;
}

/** Format-version port the server wires to P9.13 `VersionService`. */
export interface ProposalFormatVersions {
  /** Reads the format's current version, or undefined before its first version. */
  getCurrentFormatVersion(
    formatId: string,
    signal?: AbortSignal,
  ): Promise<ProposalFormatSnapshot | undefined>;
  /** Publishes one new format version and returns its new id. */
  publishFormatVersion(
    formatId: string,
    input: PublishProposalVersionInput,
    signal?: AbortSignal,
  ): Promise<{ id: string }>;
}

/** Ask-for-changes reason sent back to the learning agent to revise a proposal. */
export interface LearningChangesRequest {
  /** Proposal the owner sent back. */
  proposalId: string;
  /** Format the proposal belongs to, when known. */
  formatId: string | null;
  /** Trimmed owner reason the learning agent must address. */
  reason: string;
  /** Owner account id that asked for the change. */
  actorId: string;
}

/** Port that delivers an ask-for-changes reason to the learning agent. */
export interface LearningChangesPort {
  /** Sends one ask-for-changes reason back to the learning agent. */
  sendBack(request: LearningChangesRequest, signal?: AbortSignal): Promise<void>;
}

/** Inputs and ports of one proposal decision. */
export interface DecideProposalInput {
  /** Proposal to decide. */
  proposalId: string;
  /** Owner decision. */
  decision: ProposalDecisionKind;
  /** Account making the decision; must be an owner. */
  actor: ProposalDecisionActor;
  /** Reason or note; required for rejection and ask-for-changes. */
  note?: string | undefined;
  /** Cancellation checked before side effects. */
  signal?: AbortSignal | undefined;
  /** Proposal and evaluation persistence. */
  store: DecisionProposalStore;
  /** Format version reader and publisher. */
  formatVersions: ProposalFormatVersions;
  /** Learning agent send-back port. */
  learningAgent: LearningChangesPort;
}

/** Outcome of one decision, or an abort before any write. */
export type ProposalDecisionResult =
  | {
      status: 'approved';
      proposal: DecisionProposalRow;
      formatVersionId: string;
      formatVersion: ProposalFormatSnapshot;
      reason: string;
    }
  | { status: 'rejected'; proposal: DecisionProposalRow }
  | { status: 'changes'; proposal: DecisionProposalRow; reason: string }
  | { status: 'aborted' };

/** Builds an error with a finding code; CR-E9804 has a literal fallback until P13.06 registers it. */
function decisionError(code: string, message: string, hint: string): CutroomError {
  if (FINDINGS[code] === undefined) {
    return new CutroomError({
      code,
      severity: 'error',
      message,
      hint,
      docs: `docs/findings/${code}.md`,
    });
  }
  return new CutroomError(finding(code, { message, hint }));
}

const signalAborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;

function nonBlankString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwnProperty(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

/** Refuses a decision from a blank account or a non-owner before any store read. */
function assertOwner(actor: ProposalDecisionActor, proposalId: string): void {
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

/** Refuses a second decision on a proposal that is no longer undecided. */
function assertUndecided(proposal: DecisionProposalRow): void {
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

/** Returns a trimmed required reason, refusing a blank one before side effects. */
function requiredNote(note: string | undefined, proposalId: string, action: string): string {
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

function optionalNote(note: string | undefined): string | null {
  const trimmed = note?.trim() ?? '';
  return trimmed === '' ? null : trimmed;
}

/** Names the proposal and every evidence id, the P9.13 version reason contract. */
function approvalReason(proposal: DecisionProposalRow): string {
  const evidence =
    proposal.evidenceEventIds.length === 0
      ? 'no evidence ids'
      : proposal.evidenceEventIds.join(', ');
  return `Approved proposal "${proposal.id}" with evidence ${evidence}.`;
}

/** Sets one safe dotted path on a cloned preset; prototype keys are refused. */
function setPresetPath(
  preset: Record<string, unknown>,
  path: string,
  value: unknown,
  proposalId: string,
): void {
  const keys = path.split('.').map((key) => key.trim());
  const unsafeKey = (key: string): boolean =>
    key === '' || key === '__proto__' || key === 'prototype' || key === 'constructor';
  if (keys.length === 0 || keys.some(unsafeKey)) {
    throw decisionError(
      PROPOSAL_DECISION_INVALID_CODE,
      `Proposal "${proposalId}" preset path "${path}" is not a safe dotted key path.`,
      'Set change.path to a normal preset key such as captions.highlights.bad.',
    );
  }
  let cursor: Record<string, unknown> = preset;
  for (const key of keys.slice(0, -1)) {
    const next = cursor[key];
    if (next === undefined) {
      const created: Record<string, unknown> = {};
      cursor[key] = created;
      cursor = created;
    } else if (isPlainRecord(next)) {
      cursor = next;
    } else {
      throw decisionError(
        PROPOSAL_DECISION_INVALID_CODE,
        `Proposal "${proposalId}" preset path "${path}" passes through a value that is not an object at "${key}".`,
        'Fix change.path to point into an existing preset section.',
      );
    }
  }
  const lastKey = keys.at(-1);
  if (lastKey === undefined) {
    throw decisionError(
      PROPOSAL_DECISION_INVALID_CODE,
      `Proposal "${proposalId}" preset change needs a path.`,
      'Set change.path to a dotted preset key.',
    );
  }
  cursor[lastKey] = structuredClone(value);
}

/** Appends a rule bullet under its station heading, or at the end without a station. */
function appendRule(document: string, station: string | undefined, rule: string): string {
  const normalized = document.replace(/\r\n?/gu, '\n');
  const trimmedRule = rule.trim();
  const bullet = trimmedRule.startsWith('- ') ? trimmedRule : `- ${trimmedRule}`;
  if (station === undefined) {
    if (normalized.trim() === '') {
      return `${bullet}\n`;
    }
    return `${normalized.endsWith('\n') ? normalized : `${normalized}\n`}${bullet}\n`;
  }
  const lines = normalized.split('\n');
  if (lines.at(-1) === '') {
    lines.pop();
  }
  const headingPattern = /^(#{1,6})\s+(.+?)\s*$/u;
  const stationLower = station.toLowerCase();
  const headingIndex = lines.findIndex((line) => {
    const match = headingPattern.exec(line);
    if (match === null) {
      return false;
    }
    const heading = (match[2] ?? '').toLowerCase();
    return (
      heading === stationLower ||
      heading.startsWith(`${stationLower} `) ||
      heading.startsWith(`${stationLower}:`)
    );
  });
  if (headingIndex === -1) {
    const prefix = lines.length === 0 ? '' : `${lines.join('\n')}\n\n`;
    return `${prefix}## ${station}\n${bullet}\n`;
  }
  const level = (headingPattern.exec(lines[headingIndex] ?? '')?.[1] ?? '').length;
  let sectionEnd = lines.length;
  for (let index = headingIndex + 1; index < lines.length; index += 1) {
    const match = headingPattern.exec(lines[index] ?? '');
    if (match !== null && (match[1] ?? '').length <= level) {
      sectionEnd = index;
      break;
    }
  }
  let insertAt = sectionEnd;
  while (insertAt > headingIndex + 1 && (lines[insertAt - 1] ?? '').trim() === '') {
    insertAt -= 1;
  }
  lines.splice(insertAt, 0, bullet);
  return `${lines.join('\n')}\n`;
}

/** Applies a proposal change to a cloned format version without mutating the current one. */
function applyProposalChange(
  current: ProposalFormatSnapshot,
  proposal: DecisionProposalRow,
): ProposalFormatSnapshot {
  const change = proposal.change;
  const next: ProposalFormatSnapshot = {
    preset: isPlainRecord(change.preset)
      ? structuredClone(change.preset)
      : structuredClone(current.preset),
    playbook: typeof change.playbook === 'string' ? change.playbook : current.playbook,
    rubric: typeof change.rubric === 'string' ? change.rubric : current.rubric,
    stations: [...current.stations],
  };
  const station = nonBlankString(change.station);
  const rule = nonBlankString(change.rule);
  switch (proposal.kind) {
    case 'preset': {
      if (isPlainRecord(change.preset)) {
        break;
      }
      const path = nonBlankString(change.path);
      if (path === undefined || !hasOwnProperty(change, 'value')) {
        throw decisionError(
          PROPOSAL_DECISION_INVALID_CODE,
          `Proposal "${proposal.id}" preset change needs a non-empty path and a value.`,
          'Set change.path to a dotted preset key and change.value to the new value.',
        );
      }
      setPresetPath(next.preset, path, change.value, proposal.id);
      break;
    }
    case 'playbook':
    case 'skill': {
      if (typeof change.playbook === 'string') {
        break;
      }
      if (rule === undefined) {
        throw decisionError(
          PROPOSAL_DECISION_INVALID_CODE,
          `Proposal "${proposal.id}" playbook change needs a non-empty rule.`,
          'Set change.rule to the rule text to add to the playbook.',
        );
      }
      next.playbook = appendRule(next.playbook, station, rule);
      break;
    }
    case 'judge-rubric': {
      if (typeof change.rubric === 'string') {
        break;
      }
      if (rule === undefined) {
        throw decisionError(
          PROPOSAL_DECISION_INVALID_CODE,
          `Proposal "${proposal.id}" judge-rubric change needs a non-empty rule.`,
          'Set change.rule to the rubric rule text to add.',
        );
      }
      next.rubric = appendRule(next.rubric, station, rule);
      break;
    }
    default:
      break; // Golden, block-request and engine-issue approvals still record a format version.
  }
  return next;
}

/**
 * Decides one proposal as its owner: approval checks readiness and matching
 * replay evaluations, applies the change and publishes exactly one format
 * version; rejection stores its reason; ask-for-changes sends the reason to
 * the learning agent before storing the `changes` state. Refusals throw
 * before any side effect.
 *
 * @param input - Proposal id, decision, owner actor, note, signal and ports.
 * @returns The stored decision and, for approval, the new format version.
 * @throws {CutroomError} CR-E9502 for a non-owner; CR-E9804 when approval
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
    throw decisionError(
      PROPOSAL_DECISION_INVALID_CODE,
      `No proposal with id "${input.proposalId}" exists.`,
      'List proposals with GET /api/proposals and retry with a known proposal id.',
    );
  }
  assertUndecided(proposal);

  if (input.decision === 'rejected') {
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
  if (input.decision === 'changes') {
    const reason = requiredNote(input.note, proposal.id, 'ask-for-changes');
    // Send before storing state so a failed delivery leaves the proposal ready to retry.
    await input.learningAgent.sendBack(
      { proposalId: proposal.id, formatId: proposal.formatId, reason, actorId: input.actor.userId },
      input.signal,
    );
    if (signalAborted(input.signal)) {
      return { status: 'aborted' };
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
  const evals = await input.store.listProposalEvals(proposal.id, input.signal);
  if (signalAborted(input.signal)) {
    return { status: 'aborted' };
  }
  if (!evals.some((row) => row.proposalId === proposal.id)) {
    throw decisionError(
      PROPOSAL_DECISION_EVALS_CODE,
      `Proposal "${proposal.id}" has no replay evaluations and cannot be approved.`,
      'Run the replay test for this proposal and review its numbers before approving it.',
    );
  }
  const current = await input.formatVersions.getCurrentFormatVersion(formatId, input.signal);
  if (signalAborted(input.signal)) {
    return { status: 'aborted' };
  }
  if (current === undefined) {
    throw decisionError(
      PROPOSAL_DECISION_INVALID_CODE,
      `Format "${formatId}" has no current version to base the approved change on.`,
      'Publish a format version first, then approve the proposal.',
    );
  }
  const next = applyProposalChange(current, proposal);
  const reason = approvalReason(proposal);
  if (signalAborted(input.signal)) {
    return { status: 'aborted' };
  }
  const published = await input.formatVersions.publishFormatVersion(
    formatId,
    {
      preset: next.preset,
      playbook: next.playbook,
      rubric: next.rubric,
      stations: next.stations,
      reason,
      actor: `user:${input.actor.userId}`,
    },
    input.signal,
  );
  const updated = await input.store.updateDecision(
    proposal.id,
    {
      state: 'approved',
      decidedBy: input.actor.userId,
      decidedNote: optionalNote(input.note),
      formatVersionId: published.id,
    },
    input.signal,
  );
  return {
    status: 'approved',
    proposal: updated,
    formatVersion: next,
    formatVersionId: published.id,
    reason,
  };
}
