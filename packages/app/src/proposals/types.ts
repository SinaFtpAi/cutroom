/**
 * App-side proposal shapes (task P13.09; `plan/architecture.md` section
 * 11 `proposals` and `proposal_evals`, `plan/factory.md` section 6).
 * The app may import only `@cutwright/schema` among Cutwright packages, so
 * the rows the server sends are mirrored here and parsed at the
 * boundary in `./api.js`. The narrow P9 row carries id, kind, title,
 * state and format; evidence, change, decision fields and evaluation
 * rows are optional and default to empty.
 */

/**
 * Kinds a proposal can carry (`proposals.kind`).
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
 * Every proposal state (`proposals.state`).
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
 * Kinds whose effect a replay test can measure, so their owner decision
 * needs stored replay numbers (`plan/factory.md` section 6).
 */
export const REPLAYABLE_PROPOSAL_KINDS = ['preset', 'playbook', 'skill', 'judge-rubric'] as const;

/**
 * Metric names stored in one `proposal_evals` row.
 */
export const REPLAY_METRICS = [
  'cut-frames-off',
  'caption-edit-distance',
  'take-agreement',
  'judge-preference',
] as const;

/**
 * One replay metric name.
 */
export type ReplayMetricName = (typeof REPLAY_METRICS)[number];

/**
 * Pairwise judge choices stored in a judge-preference row.
 */
export const JUDGE_PREFERENCES = ['baseline', 'candidate', 'tie'] as const;

/**
 * One pairwise judge preference.
 */
export type JudgePreference = (typeof JUDGE_PREFERENCES)[number];

/**
 * One stored evaluation row as the page shows it.
 */
export interface ProposalEvalView {
  /** Evaluation row id. */
  id: string;
  /** Proposal the evaluation belongs to. */
  proposalId: string;
  /** Approved edit that was replayed. */
  editId: string;
  /** Station that was re-run. */
  station: string;
  /** Metric this row records. */
  metric: ReplayMetricName;
  /** Baseline value, or null for judge preference. */
  baseline: number | null;
  /** Candidate value, or null for judge preference. */
  candidate: number | null;
  /** Pairwise judge preference, or null for numeric metrics. */
  judgePreference: JudgePreference | null;
}

/**
 * One proposal as the page shows it.
 */
export interface ProposalView {
  /** Proposal id. */
  id: string;
  /** Format the proposal changes, when known. */
  formatId: string | null;
  /** What kind of change this is. */
  kind: ProposalKind;
  /** Short title shown in the app. */
  title: string;
  /** Structured change, or `{diff}` for a unified diff. */
  change: Record<string, unknown>;
  /** Feedback event ids the proposal cites. */
  evidenceEventIds: string[];
  /** Current state. */
  state: ProposalState;
  /** Account that decided it, when decided. */
  decidedBy: string | null;
  /** Decision reason, when decided. */
  decidedNote: string | null;
  /** Format version an approval created, when approved. */
  formatVersionId: string | null;
  /** When the proposal was written (ISO 8601), or empty when absent. */
  createdAt: string;
  /** Replay evaluation rows stored for this proposal. */
  evals: ProposalEvalView[];
}

/**
 * One proposal update as a route reply carries it. Only `id` is required;
 * a decision reply may omit `evals` and a narrow route row omits `change`,
 * evidence and `createdAt`, so merging keeps the detail it left out.
 */
export type ProposalViewPatch = { id: string } & {
  [K in Exclude<keyof ProposalView, 'id'>]?: ProposalView[K];
};

/**
 * The three owner decisions the proposal route accepts.
 */
export const PROPOSAL_DECISIONS = ['approved', 'rejected', 'changes'] as const;

/**
 * One owner decision.
 */
export type ProposalDecision = (typeof PROPOSAL_DECISIONS)[number];

/**
 * What the owner writes to decide one proposal.
 */
export interface ProposalDecisionDraft {
  /** The decision. */
  decision: ProposalDecision;
  /** Reason or note; required for reject and ask-for-changes. */
  note: string;
}

/**
 * One metric's aggregate replay verdict for display.
 */
export interface ReplayMetricSummaryView {
  /** Metric name. */
  metric: ReplayMetricName;
  /** Which direction improves it. */
  direction: 'lower-is-better' | 'higher-is-better';
  /** Aggregate baseline (mean, or judge baseline count). */
  baseline: number | null;
  /** Aggregate candidate (mean, or judge candidate count). */
  candidate: number | null;
  /** Whether the candidate improved, worsened or tied. */
  verdict: 'better' | 'worse' | 'tie';
}

/**
 * One display line of a proposal change: a unified diff line or one
 * structured key and value.
 */
export interface ProposalChangeLine {
  /** Whether this is a unified diff line or a keyed value. */
  kind: 'diff' | 'value';
  /** Text shown to the reader. */
  text: string;
  /** Key of a structured value, absent on diff lines. */
  key?: string | undefined;
}
