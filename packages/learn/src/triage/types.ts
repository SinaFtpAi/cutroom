/**
 * Triage value types and vocabularies (P13.04, F-132; `plan/factory.md`
 * section 7 and `plan/architecture.md` section 11 `issues` and
 * `issue_events`). `@cutwright/learn` has no workspace dependencies, so
 * the issue and event shapes it reads are declared here in camelCase,
 * matching the server rows and the other P13 learn types.
 */

/**
 * Issue states stored on the `issues` row (architecture section 11):
 * the open and fixed states plus the owner verdicts.
 */
export const TRIAGE_ISSUE_STATES = [
  'open',
  'fix',
  'wontfix',
  'duplicate',
  'needs-info',
  'fixed',
  'regressed',
] as const;

/**
 * One stored issue state.
 */
export type TriageIssueState = (typeof TRIAGE_ISSUE_STATES)[number];

/**
 * States the triage pass considers before the weekly audit: `open` issues
 * have no verdict yet, `fix` issues already wait for a fix task, and
 * `regressed` issues reopened after a fix and sort first.
 */
export const TRIAGE_CANDIDATE_STATES = ['open', 'fix', 'regressed'] as const;

/**
 * Task sizes allowed by `plan/templates/task.md`.
 */
export const TRIAGE_TASK_SIZES = ['S', 'M', 'L'] as const;

/**
 * One task size.
 */
export type TriageTaskSize = (typeof TRIAGE_TASK_SIZES)[number];

/**
 * Fields every task text in Cutwright's task shape carries, in the order
 * `plan/templates/task.md` lists them. The renderer and its shape check
 * share this list so a draft can never drop a required field.
 */
export const TRIAGE_TASK_SHAPE_FIELDS = [
  'Lane',
  'Deps',
  'Features',
  'Size',
  'Read',
  'Files',
  'Do',
  'Tests',
  'Commands',
  'Done when',
  'Not',
] as const;

/**
 * One near-duplicate issue link computed by the issues grouping: the
 * other issue's fingerprint and title similarity ratio (factory section
 * 7, threshold 0.8). Triage uses these links when it suggests merges.
 */
export interface TriageNearDuplicate {
  /** Fingerprint of the similar issue. */
  fingerprint: string;
  /** Title similarity ratio between the two issues, from 0 to 1. */
  ratio: number;
}

/**
 * One stored issue row (`issues`, architecture section 11) as triage
 * reads it. Null columns are SQL nulls.
 */
export interface TriageIssueRow {
  /** Issue id. */
  id: string;
  /** Grouping fingerprint (64 lowercase hex characters). */
  fingerprint: string;
  /** Earliest event's text. */
  title: string;
  /** Finding code of the issue, when known. */
  code: string | null;
  /** Graph node kind of the issue, when known. */
  nodeKind: string | null;
  /** Preset family `<creator>/<kind>`, when known. */
  presetFamily: string | null;
  /** Current issue state. */
  state: TriageIssueState;
  /** Number of events folded into the issue. */
  count: number;
  /** First event timestamp (ISO 8601). */
  firstSeen: string;
  /** Last event timestamp (ISO 8601). */
  lastSeen: string;
  /** Owner who set the verdict, when known. */
  verdictBy: string | null;
  /** Verdict note, when known. */
  verdictNote: string | null;
  /** Commit that fixed the issue, when fixed. */
  fixCommit: string | null;
  /** Regression test path that guards the fix, when fixed. */
  fixTest: string | null;
  /** Issue this one duplicates, when marked duplicate. */
  duplicateOf: string | null;
  /** Near-duplicate links from the issues grouping, when computed. */
  nearDuplicates?: readonly TriageNearDuplicate[];
}

/**
 * One stored issue event row (`issue_events`, architecture section 11)
 * as triage reads it.
 */
export interface TriageIssueEventRow {
  /** Event id. */
  id: string;
  /** Issue the event belongs to. */
  issueId: string;
  /** Where the event came from. */
  source: 'run' | 'qa' | 'judge' | 'agent' | 'person' | 'sync';
  /** Event kind (report kind, crash, and similar). */
  kind: string;
  /** Edit the event belongs to, when known. */
  editId: string | null;
  /** Run the event belongs to, when known. */
  runId: string | null;
  /** Timeline frame the event points at, when known. */
  frame: number | null;
  /** Stored still media hash or path, when known. */
  stillMedia: string | null;
  /** What happened, in plain words. */
  text: string;
  /** Open detail record of the event. */
  data: Record<string, unknown>;
  /** Event timestamp (ISO 8601). */
  at: string;
}

/**
 * One issue as it enters the triage bundle: the row, its events oldest
 * first, whether it is a fix candidate, and the failing edit used as the
 * regression fixture.
 */
export interface TriageBundleIssue {
  /** Stored issue row. */
  issue: TriageIssueRow;
  /** Events of this issue, sorted by time then id. */
  events: TriageIssueEventRow[];
  /** Whether the agent should draft a fix task for this issue. */
  fixCandidate: boolean;
  /** Failing edit id from the earliest event that names one, or null. */
  failingEdit: string | null;
  /** Ids of the events that name the failing edit, in event order. */
  failingEventIds: string[];
}

/**
 * Everything the triage agent reads in one run: the new issues with
 * their events and failing edits, and the deterministic prompt text
 * carrying the output contract and task shape.
 */
export interface TriageBundle {
  /** New issues in deterministic order. */
  issues: TriageBundleIssue[];
  /** Issue ids that need a task draft, in bundle order. */
  fixCandidateIssueIds: string[];
  /** Deterministic prompt text handed to the triage agent. */
  promptText: string;
}

/**
 * One group of related issues proposed by the triage agent.
 */
export interface TriageGroupProposal {
  /** Short group title. */
  title: string;
  /** Issue ids in the group, each new issue in exactly one group. */
  issueIds: string[];
  /** Why these issues belong together. */
  reason: string;
}

/**
 * One merge suggestion proposed by the triage agent: `issueId` should be
 * closed as a duplicate of `targetIssueId`.
 */
export interface TriageMergeSuggestionProposal {
  /** Issue suggested to merge into the target. */
  issueId: string;
  /** Canonical issue the source duplicates. */
  targetIssueId: string;
  /** Why the two issues describe the same failure. */
  reason: string;
  /** Optional similarity ratio from the issues grouping, from 0 to 1. */
  similarity?: number;
}

/**
 * One fix task draft proposed by the triage agent, in the field structure
 * of `plan/templates/task.md`. The renderer adds the deterministic
 * failing edit as the regression fixture and formats the task text.
 */
export interface TriageTaskDraftProposal {
  /** Fix candidate issue the task answers. */
  issueId: string;
  /** Task title after the task id. */
  title: string;
  /** Lane letter or name, as in the task shape. */
  lane: string;
  /** Dependencies line of the task shape. */
  deps: string;
  /** Feature ids the task serves, such as `F-132`. */
  features: string[];
  /** Task size from the task template. */
  size: TriageTaskSize;
  /** Files and sections to read before the fix. */
  read?: string[];
  /** Files the task may create or change. */
  files: string[];
  /** Numbered steps under Do. */
  steps: string[];
  /** Tests the task must add, including the regression test. */
  tests: string[];
  /** Commands whose final output the report must paste. */
  commands: string[];
  /** Observable Done when items. */
  doneWhen: string[];
  /** What the task must not touch, when worth stating. */
  not?: string[];
}

/**
 * The JSON object the triage agent returns: groups, merge suggestions and
 * one task draft per fix candidate.
 */
export interface TriageAgentOutput {
  /** Every new issue grouped, each issue in exactly one group. */
  groups: TriageGroupProposal[];
  /** At most one merge suggestion per issue, never into another suggestion. */
  mergeSuggestions: TriageMergeSuggestionProposal[];
  /** Exactly one task draft per fix candidate and none for other issues. */
  taskDrafts: TriageTaskDraftProposal[];
}

/**
 * Registered finding code carried when the triage agent reply fails
 * validation or cannot be turned into drafts.
 */
export const TRIAGE_OUTPUT_INVALID_CODE = 'CR-E9805' as const;

/**
 * One validation problem found in triage output.
 */
export interface TriageOutputIssue {
  /** Path of the offending value, such as `taskDrafts[0].files`. */
  path: string;
  /** One sentence on what is wrong. */
  message: string;
}

/**
 * Result of validating triage output: the validated value or every issue
 * with its path, so a malformed agent reply is fixed in one pass.
 */
export type TriageOutputValidation =
  { ok: true; value: TriageAgentOutput } | { ok: false; issues: TriageOutputIssue[] };

/**
 * One merge suggestion stored on an issue draft.
 */
export interface TriageMergeSuggestion {
  /** Issue suggested to merge into the target. */
  issueId: string;
  /** Canonical issue the source duplicates. */
  targetIssueId: string;
  /** Why the two issues describe the same failure. */
  reason: string;
  /** Similarity ratio from the issues grouping, when supplied. */
  similarity?: number;
}

/**
 * One rendered fix task draft stored on an issue.
 */
export interface TriageTaskDraft {
  /** Fix candidate issue the task answers. */
  issueId: string;
  /** Task title after the task id. */
  title: string;
  /** Failing edit used as the regression fixture. */
  failingEdit: string;
  /** Event ids that name the failing edit. */
  failingEventIds: string[];
  /** Complete task text in Cutwright's task shape. */
  taskText: string;
}

/**
 * One draft written on one issue: its group, its merge suggestion (if
 * any) and its fix task draft (if any). A draft never changes the issue
 * state, verdict or code; the owner rules on it before the audit.
 */
export interface IssueTriageDraft {
  /** Issue the draft belongs to. */
  issueId: string;
  /** Title of the group the issue was placed in. */
  groupTitle: string;
  /** Merge suggestion, or null when none applies. */
  mergeSuggestion: TriageMergeSuggestion | null;
  /** Fix task draft, or null when the issue is not a fix candidate. */
  taskDraft: TriageTaskDraft | null;
  /** When the draft was written (ISO 8601). */
  createdAt: string;
}

/**
 * Persistence for issue triage drafts: one latest draft per issue, served
 * in memory by tests and the dev server or backed by the issues store in
 * the server.
 */
export interface TriageDraftStore {
  /**
   * Saves one issue's triage draft, replacing an earlier draft for that
   * issue.
   *
   * @param draft - The draft to store.
   */
  save(draft: IssueTriageDraft): Promise<void>;
  /**
   * Reads one issue's triage draft.
   *
   * @param issueId - Issue id to look up.
   * @returns The stored draft, or undefined when the issue has none.
   */
  get(issueId: string): Promise<IssueTriageDraft | undefined>;
  /**
   * Lists every stored draft in save order.
   *
   * @returns A copy of the stored drafts.
   */
  list(): Promise<IssueTriageDraft[]>;
}

/**
 * The triage agent behind the run: it receives the deterministic bundle
 * and returns its final message text carrying the JSON output. The
 * server wires this to the `triage` role's agent job.
 */
export interface TriageAgentRunner {
  /**
   * Runs the triage agent on one bundle.
   *
   * @param bundle - Issues, events and prompt text.
   * @param signal - Aborts the agent run.
   * @returns The agent's final message text.
   */
  run(bundle: TriageBundle, signal: AbortSignal): Promise<string>;
}

/**
 * Inputs for {@link runTriage}.
 */
export interface RunTriageOptions {
  /** Issue rows to select new issues from. */
  issues: readonly TriageIssueRow[];
  /** Issue event rows for those issues. */
  events: readonly TriageIssueEventRow[];
  /** Agent that proposes groups, merges and task drafts. */
  agent: TriageAgentRunner;
  /** Store receiving one draft per triaged issue. */
  store: TriageDraftStore;
  /** Clock for draft timestamps; the current time by default. */
  now?: () => Date;
  /** Cancellation checked before the agent runs and before writing drafts. */
  signal?: AbortSignal;
}

/**
 * Outcome of one triage run: drafts written, invalid agent output, or an
 * aborted run that wrote nothing.
 */
export type TriageRunResult =
  | {
      status: 'done';
      consideredIssueIds: string[];
      groups: TriageGroupProposal[];
      drafts: IssueTriageDraft[];
    }
  | {
      status: 'invalid';
      code: typeof TRIAGE_OUTPUT_INVALID_CODE;
      hint: string;
      validationIssues: TriageOutputIssue[];
    }
  | { status: 'aborted' };
