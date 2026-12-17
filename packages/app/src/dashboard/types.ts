/**
 * App-side dashboard shapes (task P13.09; `plan/factory.md` section 10
 * and `plan/architecture.md` section 11). The app may import only
 * `@cutwright/schema` among Cutwright packages, so the metrics report the
 * server sends is mirrored here and parsed at the boundary in
 * `./api.js`. The older P9.10 route answered named numbers only; that
 * shape is kept as `legacyMetrics` so the dashboard still loads.
 */

/**
 * Agent usage for one account.
 */
export interface AgentUsageByAccountMetric {
  /** Account name; never a credential. */
  account: string;
  /** Runs charged to the account. */
  runs: number;
  /** Input tokens summed. */
  tokensIn: number;
  /** Output tokens summed. */
  tokensOut: number;
  /** Wall seconds summed. */
  seconds: number;
}

/**
 * Agent usage totals with a per-account breakdown.
 */
export interface AgentUsageMetric {
  /** Total runs. */
  runs: number;
  /** Total input tokens. */
  tokensIn: number;
  /** Total output tokens. */
  tokensOut: number;
  /** Total wall seconds. */
  seconds: number;
  /** Usage per account, sorted by account name. */
  byAccount: AgentUsageByAccountMetric[];
}

/**
 * Metrics for one edit.
 */
export interface EditMetric {
  /** Edit id. */
  editId: string;
  /** Owning project id. */
  projectId: string;
  /** Format id. */
  formatId: string;
  /** Edit creation time (ISO 8601). */
  createdAt: string;
  /** Active approver seconds with idle gaps over two minutes cut out. */
  approverActiveSeconds: number;
  /** Active approver minutes, rounded by the server. */
  approverActiveMinutes: number;
  /** Seconds from upload (or creation) to final approval, or null. */
  uploadToFinalSeconds: number | null;
  /** Final approval time, or null when unfinished. */
  finalApprovedAt: string | null;
  /** Agent usage for this edit. */
  agentUsage: AgentUsageMetric;
}

/**
 * First-pass approval and revision rounds for one station in one week.
 */
export interface StationApprovalMetric {
  /** Station name. */
  station: string;
  /** Approvals counted. */
  approvals: number;
  /** Approvals with no revision round first. */
  firstPassApprovals: number;
  /** First-pass rate, or null with no approvals. */
  firstPassApprovalRate: number | null;
  /** Revision rounds summed. */
  revisionRounds: number;
  /** Mean rounds per approval, or null with no approvals. */
  averageRevisionRounds: number | null;
}

/**
 * Judge agreement counts and rate.
 */
export interface JudgeAgreementMetric {
  /** Decided scores counted. */
  total: number;
  /** Scores where the judge agreed. */
  agreed: number;
  /** Scores where the judge disagreed. */
  disagreed: number;
  /** Agreement rate, or null with no decided scores. */
  rate: number | null;
}

/**
 * Engine health counts.
 */
export interface EngineHealthMetric {
  /** Open issues. */
  openIssues: number;
  /** Regressed issues. */
  regressions: number;
  /** Runs counted. */
  runs: number;
  /** Failed runs. */
  failedRuns: number;
  /** Failed runs per 100 runs, or null with no runs. */
  failedRunsPer100Runs: number | null;
}

/**
 * All weekly measures for one project and format in one ISO week.
 */
export interface MetricBucket {
  /** Monday UTC date (`YYYY-MM-DD`). */
  weekStart: string;
  /** Project id. */
  projectId: string;
  /** Format id. */
  formatId: string;
  /** Active approver seconds attributed to the week. */
  approverActiveSeconds: number;
  /** Active approver minutes attributed to the week. */
  approverActiveMinutes: number;
  /** First-pass approval and rounds per station. */
  stations: StationApprovalMetric[];
  /** Edits whose final station was approved in the week. */
  editsCompleted: number;
  /** Mean upload-to-final seconds of the completed edits, or null. */
  averageUploadToFinalSeconds: number | null;
  /** Engine health for the week. */
  engineHealth: EngineHealthMetric | null;
  /** Judge agreement for the week. */
  judgeAgreement: JudgeAgreementMetric | null;
  /** Agent usage for the week. */
  agentUsage: AgentUsageMetric | null;
}

/**
 * The complete metrics report the dashboard reads.
 */
export interface DashboardReport {
  /** When the report was generated (ISO 8601), or null for a legacy reply. */
  generatedAt: string | null;
  /** Per-edit metrics. */
  edits: EditMetric[];
  /** Weekly project and format buckets. */
  buckets: MetricBucket[];
  /** Instance-wide engine health, or null when absent. */
  engineHealth: EngineHealthMetric | null;
  /** Instance-wide judge agreement, or null when absent. */
  judgeAgreement: JudgeAgreementMetric | null;
  /** Instance-wide agent usage, or null when absent. */
  agentUsage: AgentUsageMetric | null;
  /** Named numbers of the older P9.10 reply, empty on a rich report. */
  legacyMetrics: Record<string, number>;
}

/**
 * One project and format group of weekly buckets.
 */
export interface MetricGroup {
  /** Project id. */
  projectId: string;
  /** Format id. */
  formatId: string;
  /** Buckets newest week first. */
  buckets: MetricBucket[];
}
