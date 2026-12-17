/**
 * Replay-test value types and vocabularies (P13.06; `plan/architecture.md`
 * section 11 `proposals` and `proposal_evals`, `plan/factory.md` section 6).
 * `@cutwright/learn` has no workspace dependencies, so it declares the shapes
 * it reads and writes here instead of importing another workspace package.
 */

/** Proposal kinds mirrored from `proposals.kind` (section 11). */
export const PROPOSAL_KINDS = [
  'preset',
  'playbook',
  'golden',
  'skill',
  'judge-rubric',
  'block-request',
  'engine-issue',
] as const;

/** One proposal kind. */
export type ProposalKind = (typeof PROPOSAL_KINDS)[number];

/**
 * Proposal kinds whose effect a station replay can measure: a preset,
 * playbook, skill or judge-rubric proposal changes what a station agent
 * produces. Golden items, block requests and engine issues are handled by
 * their own loops.
 */
export const REPLAYABLE_PROPOSAL_KINDS = ['preset', 'playbook', 'skill', 'judge-rubric'] as const;

/** One proposal kind that can be replay-tested. */
export type ReplayableProposalKind = (typeof REPLAYABLE_PROPOSAL_KINDS)[number];

/** Proposal states mirrored from `proposals.state` (section 11). */
export const PROPOSAL_STATES = [
  'draft',
  'evaluating',
  'ready',
  'approved',
  'rejected',
  'changes',
] as const;

/** One proposal state. */
export type ProposalState = (typeof PROPOSAL_STATES)[number];

/** Station names accepted by `proposal_evals.station` (section 11). */
export const REPLAY_STATIONS = [
  'script',
  'takes',
  'rough-cut',
  'look',
  'captions',
  'graphics-sound',
  'final',
] as const;

/** One station a replay test can run. */
export type ReplayStation = (typeof REPLAY_STATIONS)[number];

/** Metric names stored in `proposal_evals.metric` for one replayed edit. */
export const REPLAY_METRICS = [
  'cut-frames-off',
  'caption-edit-distance',
  'take-agreement',
  'judge-preference',
] as const;

/** One replay metric name. */
export type ReplayMetricName = (typeof REPLAY_METRICS)[number];

/** Pairwise judge choices stored in `proposal_evals.judge_preference`. */
export const JUDGE_PREFERENCES = ['baseline', 'candidate', 'tie'] as const;

/** One pairwise judge preference. */
export type JudgePreference = (typeof JUDGE_PREFERENCES)[number];

/**
 * Default number of approved edits a replay test runs (`factory.yaml`
 * `learning.replay_edits`, default 5 in section 17 and `factory.md` section 6).
 */
export const DEFAULT_REPLAY_EDIT_COUNT = 5;

/** Finding code for a malformed replay request or proposal (P13.06). */
export const REPLAY_SPEC_INVALID_CODE = 'CR-E9803' as const;

/** Finding code for approving a proposal with no replay evaluations (P13.06). */
export const PROPOSAL_EVALS_REQUIRED_CODE = 'CR-E9804' as const;

/** Finding code for a replay run whose ports fail or return unusable output. */
export const REPLAY_RUN_FAILED_CODE = 'CR-E9806' as const;

/** One problem found in a replay request, proposal or run result. */
export interface ReplayIssue {
  /** Registered finding code (`CR-E9803` to `CR-E9806`). */
  code:
    | typeof REPLAY_SPEC_INVALID_CODE
    | typeof PROPOSAL_EVALS_REQUIRED_CODE
    | typeof REPLAY_RUN_FAILED_CODE;
  /** Path of the offending value, such as `proposal.change.station`. */
  path: string;
  /** One sentence on what is wrong. */
  message: string;
  /** One sentence on how to fix it. */
  hint: string;
}

/**
 * One stored proposal row (`proposals` table, section 11), in the
 * camelCase shape the learning pass and replay test share.
 */
export interface ReplayProposalRow {
  /** Proposal id. */
  id: string;
  /** Format the proposal belongs to, or null when it is not format-specific. */
  formatId: string | null;
  /** What kind of change the proposal carries. */
  kind: ProposalKind;
  /** Short human-readable title. */
  title: string;
  /** Structured change or `{ diff }` text; replay reads its `station` key. */
  change: Readonly<Record<string, unknown>>;
  /** Feedback event ids that justify the proposal. */
  evidenceEventIds: readonly string[];
  /** Current proposal state. */
  state: ProposalState;
  /** Owner who decided the proposal, or null while undecided. */
  decidedBy: string | null;
  /** Decision reason, or null while undecided. */
  decidedNote: string | null;
  /** Format version created by approval, or null before approval. */
  formatVersionId: string | null;
  /** When the proposal was written (ISO 8601). */
  createdAt: string;
}

/**
 * One stored evaluation row (`proposal_evals` table, section 11): how one
 * replay edit's baseline and candidate drafts scored on one metric.
 */
export interface ProposalEvalRow {
  /** Evaluation row id. */
  id: string;
  /** Proposal the evaluation belongs to. */
  proposalId: string;
  /** Approved edit that was replayed. */
  editId: string;
  /** Station that was re-run. */
  station: ReplayStation;
  /** Metric this row records. */
  metric: ReplayMetricName;
  /** Baseline value (without the proposal), or null for judge preference. */
  baseline: number | null;
  /** Candidate value (with the proposal), or null for judge preference. */
  candidate: number | null;
  /** Pairwise judge preference, or null for the numeric metrics. */
  judgePreference: JudgePreference | null;
}
