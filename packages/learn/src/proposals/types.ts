import type {
  LearningIssueReportKind,
  LearningNoteTopic,
  LearningStation,
} from './vocabularies.js';

/**
 * Learning-pass and proposal value types (P13.05; `plan/architecture.md`
 * section 11 `proposals`, `plan/factory.md` section 6). `@cutwright/learn`
 * has no workspace dependencies, so the rows it reads and writes are
 * declared here in camelCase, matching the database columns and the
 * other P13 learn types, and the station, topic and issue-report
 * vocabularies mirror the frozen `@cutwright/schema` lists locally.
 */

/**
 * Kinds a proposal can carry (`proposals.kind`, architecture section 11):
 * the format knowledge parts the taste loop changes plus the engine
 * issue handed to the engine loop.
 */
export const PROPOSAL_KINDS = [
  'preset',
  'playbook',
  'golden',
  'skill',
  'judge-rubric',
  'block-request',
  'engine-issue',
] as const;

/**
 * One proposal kind.
 */
export type ProposalKind = (typeof PROPOSAL_KINDS)[number];

/**
 * Every state a proposal can be in (`proposals.state`, architecture
 * section 11): draft, replay-evaluating, ready for the owner, decided,
 * or sent back for changes.
 */
export const PROPOSAL_STATES = [
  'draft',
  'evaluating',
  'ready',
  'approved',
  'rejected',
  'changes',
] as const;

/**
 * One proposal state.
 */
export type ProposalState = (typeof PROPOSAL_STATES)[number];

/**
 * Kinds a feedback event carries (`feedback_events.kind`), mirrored so
 * the learning bundle reads one row shape without importing the server
 * database package.
 */
export const LEARNING_FEEDBACK_KINDS = ['note', 'direct-change', 'redo', 'approve'] as const;

/**
 * One feedback event kind the learning bundle reads.
 */
export type LearningFeedbackKind = (typeof LEARNING_FEEDBACK_KINDS)[number];

/**
 * Outcomes a feedback event carries (`feedback_events.outcome`).
 */
export const LEARNING_FEEDBACK_OUTCOMES = ['approved-next', 'changed-again', 'pending'] as const;

/**
 * One feedback event outcome the learning bundle reads.
 */
export type LearningFeedbackOutcome = (typeof LEARNING_FEEDBACK_OUTCOMES)[number];

/** Maximum title length accepted for a proposal (`proposals.title` API limit). */
export const LEARNING_PROPOSAL_TITLE_MAX = 300;

/**
 * One stored feedback event row (`feedback_events`, section 11) as the
 * learning pass reads it. Null columns are SQL nulls.
 */
export interface LearningFeedbackEvent {
  /** Unique event id (UUID). */
  id: string;
  /** Edit the event belongs to, when known. */
  editId: string | null;
  /** Format the event belongs to, when known. */
  formatId: string | null;
  /** Station the event was recorded at, when known. */
  station: LearningStation | null;
  /** What kind of feedback this is. */
  kind: LearningFeedbackKind;
  /** Author account id of the note or change, when known. */
  authorId: string | null;
  /** Timeline frame range the event points at, when known (`end` exclusive). */
  range: { start: number; end: number } | null;
  /** Short topic of the note or change, when known. */
  topic: LearningNoteTopic | null;
  /** Note or change text; empty when the row carries none. */
  text: string;
  /** Structured spec diff or open response detail, when known. */
  responseDiff: Readonly<Record<string, unknown>> | null;
  /** Outcome of the next decision on the station. */
  outcome: LearningFeedbackOutcome;
  /** When the event was recorded (ISO 8601). */
  createdAt: string;
}

/**
 * One stored proposal row (`proposals`, section 11) in camelCase for
 * the table and API layers. Null columns are SQL nulls.
 */
export interface ProposalRow {
  /** Unique proposal id (UUID). */
  id: string;
  /** Format the proposal changes, when known. */
  formatId: string | null;
  /** What kind of change this proposal is. */
  kind: ProposalKind;
  /** Short title shown in the app. */
  title: string;
  /** Structured change, or `{diff}` for a unified diff. */
  change: Record<string, unknown>;
  /** Feedback event ids the proposal rests on (C14). */
  evidenceEventIds: string[];
  /** Current proposal state. */
  state: ProposalState;
  /** Account id that decided the proposal, when decided. */
  decidedBy: string | null;
  /** Decision reason or note, when decided. */
  decidedNote: string | null;
  /** Format version an approved proposal created, when approved. */
  formatVersionId: string | null;
  /** When the proposal was written (ISO 8601). */
  createdAt: string;
}

/**
 * One rejected proposal as the learning agent reads it: enough to avoid
 * proposing the same rejected idea again, without the audit fields.
 */
export interface LearningRejectedProposal {
  /** Proposal id. */
  id: string;
  /** What kind of change was rejected. */
  kind: ProposalKind;
  /** Title that was rejected. */
  title: string;
  /** Change that was rejected. */
  change: Readonly<Record<string, unknown>>;
  /** Evidence the rejected proposal rested on. */
  evidenceEventIds: readonly string[];
  /** Why the owner rejected it, when recorded. */
  decidedNote: string | null;
  /** When the rejected proposal was written (ISO 8601). */
  createdAt: string;
}

/**
 * Inputs for one deterministic learning bundle.
 */
export interface LearningBundleInput {
  /** Format the learning pass runs for. */
  formatId: string;
  /** The format's current preset (JSON-compatible). */
  preset: Readonly<Record<string, unknown>>;
  /** The format's full playbook text. */
  playbook: string;
  /** Feedback events of the format, and possibly other formats. */
  feedbackEvents: readonly LearningFeedbackEvent[];
  /** Existing proposals, used to find open events and rejected ideas. */
  proposals: readonly ProposalRow[];
}

/**
 * One assembled learning bundle: the parts the learning agent reads
 * plus the deterministic prompt text carrying the output contract.
 */
export interface LearningBundle {
  /** Format the learning pass runs for. */
  formatId: string;
  /** The format's current preset. */
  preset: Readonly<Record<string, unknown>>;
  /** The format's full playbook text. */
  playbook: string;
  /** Open feedback events, oldest first. */
  openEvents: LearningFeedbackEvent[];
  /** Rejected proposals the agent must not repeat, oldest first. */
  rejectedProposals: LearningRejectedProposal[];
  /** Ids of the open feedback events, in bundle order. */
  openEventIds: string[];
  /** Deterministic prompt text handed to the learning agent. */
  promptText: string;
}

/**
 * One proposal the learning agent returns: a kind, a title, a structured
 * change and the open feedback event ids that justify it.
 */
export interface LearningProposalCandidate {
  /** What kind of change this proposal is. */
  kind: ProposalKind;
  /** Short title shown in the app. */
  title: string;
  /** Structured change, or `{diff}` for a unified diff. */
  change: Record<string, unknown>;
  /** Open feedback event ids the proposal cites. */
  evidenceEventIds: string[];
}

/**
 * The JSON object the learning agent returns: a list of proposals.
 */
export interface LearningAgentOutput {
  /** Proposals of the allowed kinds with evidence event ids. */
  proposals: LearningProposalCandidate[];
}

/**
 * One validation problem found in learning agent output.
 */
export interface LearningOutputIssue {
  /** Path of the offending value, such as `proposals[0].evidenceEventIds[0]`. */
  path: string;
  /** One sentence on what is wrong. */
  message: string;
}

/**
 * Result of validating learning agent output: the validated value or
 * every issue found, so a malformed reply is fixed in one pass.
 */
export type LearningOutputValidation =
  { ok: true; value: LearningAgentOutput } | { ok: false; issues: LearningOutputIssue[] };

/**
 * Why one candidate proposal was not written.
 */
export type LearningSkipReason = 'rejected' | 'duplicate';

/**
 * One candidate the learning pass dropped, with the reason.
 */
export interface SkippedLearningProposal {
  /** Whether the candidate matched a rejected proposal or an earlier candidate. */
  reason: LearningSkipReason;
  /** The dropped candidate, as the agent returned it. */
  proposal: LearningProposalCandidate;
}

/**
 * One issue event input shaped for the engine issue loop (`P13.03`,
 * `IssueTable.recordAgentReport`): the learning pass records engine
 * issues as issue events in addition to storing their proposal rows.
 */
export interface LearningIssueEventInput {
  /** Report kind; `wrong` for an engine-issue proposal. */
  kind: LearningIssueReportKind;
  /** What is wrong, in plain words. */
  text: string;
  /** Edit the issue came from, when known. */
  editId?: string;
  /** Run the issue came from, when known. */
  runId?: string;
  /** Timeline frame the issue points at, when known. */
  frame?: number;
  /** Finding code of the failure, when known. */
  code?: string;
  /** Graph node kind that failed, when known. */
  nodeKind?: string;
  /** Preset family `<creator>/<kind>`, when known. */
  presetFamily?: string;
  /** Open detail record for triage and grouping. */
  data?: Readonly<Record<string, unknown>>;
}

/**
 * Sink that records engine issue events (`P13.03`). The server wires
 * this to `IssueTable.recordAgentReport`; tests record the inputs.
 */
export interface LearningIssueEventRecorder {
  /**
   * Records one issue event.
   *
   * @param input - The issue event input.
   */
  record(input: LearningIssueEventInput): Promise<void>;
}

/**
 * Persistence for the `proposals` table (P13.05 and P13.08). The
 * in-memory implementation serves tests and the dev server; a
 * PostgreSQL adapter over `packages/db` replaces it without changing
 * the learning pass.
 */
export interface ProposalStore {
  /**
   * Inserts one proposal row; a duplicate id is refused.
   *
   * @param proposal - Complete row to store.
   * @returns The stored row.
   */
  insert(proposal: ProposalRow): Promise<ProposalRow>;
  /**
   * Finds one proposal by id.
   *
   * @param id - Proposal id to look up.
   * @returns The stored row, or undefined when unknown.
   */
  findById(id: string): Promise<ProposalRow | undefined>;
  /**
   * Lists every proposal in insertion order.
   *
   * @returns Copies of the stored rows.
   */
  list(): Promise<ProposalRow[]>;
  /**
   * Lists one format's proposals in insertion order.
   *
   * @param formatId - Format id to filter by.
   * @returns Copies of the matching rows.
   */
  listByFormat(formatId: string): Promise<ProposalRow[]>;
}

/**
 * The learning agent behind the pass: it receives the deterministic
 * bundle and returns its final message text carrying the JSON output.
 */
export interface LearningAgentRunner {
  /**
   * Runs the learning agent on one bundle.
   *
   * @param bundle - Open events, playbook, preset, rejected proposals and prompt.
   * @param signal - Aborts the agent run.
   * @returns The agent's final message text.
   */
  run(bundle: LearningBundle, signal: AbortSignal): Promise<string>;
}

/**
 * Inputs for {@link runLearningPass}.
 */
export interface RunLearningOptions {
  /** Format the learning pass runs for. */
  formatId: string;
  /** The format's current preset. */
  preset: Readonly<Record<string, unknown>>;
  /** The format's full playbook text. */
  playbook: string;
  /** Feedback events of the format, and possibly other formats. */
  feedbackEvents: readonly LearningFeedbackEvent[];
  /** Existing proposals, used to find open events and rejected ideas. */
  proposals: readonly ProposalRow[];
  /** Agent that proposes changes. */
  agent: LearningAgentRunner;
  /** Store receiving written proposals. */
  proposalStore: ProposalStore;
  /** Sink receiving engine-issue proposals as issue events. */
  issueEventRecorder: LearningIssueEventRecorder;
  /** Clock for proposal timestamps; current time by default. */
  now?: (() => Date) | undefined;
  /** Proposal id factory; random UUIDs by default. */
  idFactory?: (() => string) | undefined;
  /** Cancellation checked before the agent runs and before writing. */
  signal?: AbortSignal | undefined;
}

/**
 * Outcome of one learning pass: proposals written, invalid agent output,
 * or an aborted run that wrote nothing.
 */
export type LearningRunResult =
  | {
      status: 'done';
      formatId: string;
      openEventIds: string[];
      proposals: ProposalRow[];
      issueEvents: LearningIssueEventInput[];
      skipped: SkippedLearningProposal[];
    }
  | { status: 'invalid'; validationIssues: LearningOutputIssue[] }
  | { status: 'aborted' };
