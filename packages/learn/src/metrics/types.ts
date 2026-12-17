/**
 * Input row shapes for the factory metrics computation (P13.07, F-135;
 * `plan/factory.md` section 10 and `plan/architecture.md` section 11).
 * The rows mirror the database columns the metrics read, in camelCase;
 * `@cutwright/learn` stays dependency-free so a PostgreSQL adapter in the
 * server maps query rows into these shapes and a test seeds them directly.
 */

/** Idle gap above which a person's hold activity stops counting (two minutes). */
export const METRIC_IDLE_GAP_MS = 2 * 60 * 1000;

/** Station names in line order (`stations.name` in architecture section 11). */
export const METRIC_STATIONS = [
  'script',
  'takes',
  'rough-cut',
  'look',
  'captions',
  'graphics-sound',
  'final',
] as const;

/** One station name a metric can group by. */
export type MetricStationName = (typeof METRIC_STATIONS)[number];

/** Station states a row can carry (`stations.state` in architecture section 11). */
export type MetricStationState =
  | 'queued'
  | 'drafting'
  | 'rendering'
  | 'checking'
  | 'awaiting-approval'
  | 'approved'
  | 'changes-requested'
  | 'revising';

/** Station event kinds that count as a revision round before approval. */
export const METRIC_REVISION_EVENTS = ['request-changes', 'redo', 'direct-change'] as const;

/** One station event kind that sends a draft back for revision. */
export type MetricRevisionEvent = (typeof METRIC_REVISION_EVENTS)[number];

/** Issue states that stay open in the engine health counts. */
export const METRIC_OPEN_ISSUE_STATES = ['open', 'fix', 'needs-info', 'regressed'] as const;

/** Every issue state a stored issue row can carry (`issues.state`). */
export type MetricIssueState =
  'open' | 'fix' | 'wontfix' | 'duplicate' | 'needs-info' | 'fixed' | 'regressed';

/** Upload states that start the upload-to-final clock when not failed or cancelled. */
export type MetricUploadState = 'receiving' | 'complete' | 'failed' | 'cancelled';

/** Job states a run row can link to (`jobs.state`). */
export type MetricJobState = 'queued' | 'leased' | 'done' | 'failed' | 'cancelled';

/** One edit row (`edits`): its project, format and creation time. */
export interface MetricEditRow {
  /** Edit id. */
  id: string;
  /** Owning project id. */
  projectId: string;
  /** Format id the edit belongs to. */
  formatId: string;
  /** Creation time (ISO 8601), the fallback upload-to-final start. */
  createdAt: string;
}

/** One station row (`stations`): the unit of approval rate and rounds. */
export interface MetricStationRow {
  /** Station id. */
  id: string;
  /** Owning edit id. */
  editId: string;
  /** Station name in the fixed line vocabulary. */
  name: MetricStationName;
  /** Line position; the highest ordinal breaks a missing-`final` tie. */
  ordinal: number;
  /** Current station state; completion requires the final station approved. */
  state: MetricStationState;
}

/** One station event row (`station_events`): approval and revision history. */
export interface MetricStationEventRow {
  /** Station the event belongs to. */
  stationId: string;
  /** Event kind, null only on the station's creating row. */
  event: string | null;
  /** When the event happened (ISO 8601). */
  at: string;
}

/** One finished hold span (`station_holds` history): who reviewed what and when. */
export interface MetricHoldRow {
  /** Station whose hold the span came from; resolves the owning edit. */
  stationId: string;
  /** Approver account id; person-minutes stay separate per approver. */
  userId: string;
  /** Hold start (ISO 8601). */
  acquiredAt: string;
  /** Hold end (ISO 8601): release, expiry instant or takeover. */
  endedAt: string;
}

/** One upload row (`uploads`): its edit, state and creation time. */
export interface MetricUploadRow {
  /** Edit the upload belongs to. */
  editId: string;
  /** Upload state; failed and cancelled uploads do not start the clock. */
  state: MetricUploadState;
  /** When the upload row was created (ISO 8601). */
  createdAt: string;
}

/** One issue row (`issues`): current state and last-seen time. */
export interface MetricIssueRow {
  /** Issue id. */
  id: string;
  /** Current issue state. */
  state: MetricIssueState;
  /** Latest event time (ISO 8601); the week the issue is counted in. */
  lastSeen: string;
}

/** One issue event row (`issue_events`): links an issue to the edit it came from. */
export interface MetricIssueEventRow {
  /** Issue the event grouped into. */
  issueId: string;
  /** Owning edit, when the event came from an edit-bound source. */
  editId: string | null;
  /** When the event was recorded (ISO 8601). */
  at: string;
}

/** One judge score row (`judge_scores`): a decided or pending agreement sample. */
export interface MetricJudgeScoreRow {
  /** Station the judged draft belonged to; resolves edit, project and format. */
  stationId: string;
  /** Whether the judge agreed with the approver; null until decided. */
  agreedWithApprover: boolean | null;
  /** When the score was stored (ISO 8601); the agreement week. */
  createdAt: string;
}

/** One agent run row (`agent_runs`): cost attributed per edit and account. */
export interface MetricAgentRunRow {
  /** Job the run belonged to; the fallback edit lookup when station is null. */
  jobId: string;
  /** Station the run drafted or judged; the primary edit lookup. */
  stationId: string | null;
  /** Account name; never a credential. */
  account: string;
  /** Input tokens, or null when the adapter reported none. */
  tokensIn: number | null;
  /** Output tokens, or null when the adapter reported none. */
  tokensOut: number | null;
  /** Wall seconds, or null when the adapter reported none. */
  seconds: number | null;
  /** When the run was created (ISO 8601); the usage week. */
  createdAt: string;
}

/** One job row (`jobs`): failure state and edit ownership for run and agent joins. */
export interface MetricJobRow {
  /** Job id. */
  id: string;
  /** Edit the job works on, when it has one. */
  editId: string | null;
  /** Job state; a failed linked job marks its runs failed. */
  state: MetricJobState;
}

/** One run row (`runs`): one executor attempt. */
export interface MetricRunRow {
  /** Run id. */
  id: string;
  /** Edit the run belongs to; resolves project and format. */
  editId: string;
  /** Linked job, when the run has one. */
  jobId: string | null;
  /** When the run started (ISO 8601); the engine-health week. */
  startedAt: string;
}

/** One run node row (`run_nodes`): a failed node marks its run failed. */
export interface MetricRunNodeRow {
  /** Run the node belongs to. */
  runId: string;
  /** Node status; `failed` marks the run failed. */
  status: string;
}

/**
 * The full metrics input: every row the metrics pass reads, grouped by
 * the section 11 table it comes from. Arrays may be empty; birthday
 * buckets are derived only from rows that exist.
 */
export interface MetricsDataset {
  /** Edits with their project, format and creation time. */
  edits: MetricEditRow[];
  /** Stations with their edit, line position and state. */
  stations: MetricStationRow[];
  /** Station approval and revision events. */
  stationEvents: MetricStationEventRow[];
  /** Finished hold spans for active approver minutes. */
  holds: MetricHoldRow[];
  /** Uploads for the upload-to-final clock. */
  uploads: MetricUploadRow[];
  /** Engine issues for open and regressed counts. */
  issues: MetricIssueRow[];
  /** Issue events linking issues to edits for per-bucket attribution. */
  issueEvents: MetricIssueEventRow[];
  /** Judge scores for agreement rates. */
  judgeScores: MetricJudgeScoreRow[];
  /** Agent runs for usage per edit, account and week. */
  agentRuns: MetricAgentRunRow[];
  /** Jobs for run failure and agent edit joins. */
  jobs: MetricJobRow[];
  /** Runs for failed runs per 100 runs. */
  runs: MetricRunRow[];
  /** Run nodes for run failure detection. */
  runNodes: MetricRunNodeRow[];
}
