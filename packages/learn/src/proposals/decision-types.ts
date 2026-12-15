/**
 * Proposal decision types and ports (P13.08; `plan/factory.md` section 6,
 * C14): only an owner decides; approval publishes exactly one new format
 * version whose reason names the proposal id and evidence ids, rejection
 * stores the reason, and ask-for-changes sends the reason back to the
 * learning agent.
 *
 * TODO(root): consolidate these local ports with P13.05 `ProposalStore`
 * and P13.06 `checkProposalApprovable`; fix when P13.05 and P13.06 merge
 * into integration.
 */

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
  /** Proposal that owns this version (`format_versions.proposal_id`). */
  proposalId: string;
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

/** One format version already published for a proposal, with its stored snapshot. */
export interface PublishedProposalFormatVersion {
  /** Stored format version id. */
  id: string;
  /** Snapshot stored in that version. */
  format: ProposalFormatSnapshot;
}

/** Format-version port the server wires to P9.13 `VersionService`. */
export interface ProposalFormatVersions {
  /** Reads the format's current version, or undefined before its first version. */
  getCurrentFormatVersion(
    formatId: string,
    signal?: AbortSignal,
  ): Promise<ProposalFormatSnapshot | undefined>;
  /**
   * Finds the version already published for this proposal id, keyed by
   * `format_versions.proposal_id`, so a retry after a failed state write
   * never publishes a second version.
   */
  findFormatVersionForProposal(
    formatId: string,
    proposalId: string,
    signal?: AbortSignal,
  ): Promise<PublishedProposalFormatVersion | undefined>;
  /**
   * Publishes one new format version and returns its new id. The input
   * carries `proposalId` so the store can enforce one version per proposal.
   */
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
  /**
   * Finds the ask-for-changes request already delivered for this proposal
   * id, so retrying after a failed state write does not send it twice.
   */
  findSentChanges(
    proposalId: string,
    signal?: AbortSignal,
  ): Promise<LearningChangesRequest | undefined>;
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
  /** Cancellation checked before and after side effects. */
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
