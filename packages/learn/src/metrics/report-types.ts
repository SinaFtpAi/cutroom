/**
 * Report shapes of the factory metrics (P13.07, F-135;
 * `plan/factory.md` section 10): per-edit measures and weekly buckets per
 * project and format. Every rate is a fraction in [0, 1] or null when no
 * sample exists; active time is also given in minutes rounded to two
 * decimals.
 */

/** Agent usage for one account: runs, tokens and seconds summed. */
export interface AgentUsageByAccountMetrics {
  /** Account name; never a credential. */
  account: string;
  /** Number of agent runs charged to the account. */
  runs: number;
  /** Input tokens summed; null report values count as zero. */
  tokensIn: number;
  /** Output tokens summed; null report values count as zero. */
  tokensOut: number;
  /** Wall seconds summed; null report values count as zero. */
  seconds: number;
}

/** Agent usage totals with a per-account breakdown sorted by account. */
export interface AgentUsageMetrics {
  /** Total agent runs. */
  runs: number;
  /** Total input tokens. */
  tokensIn: number;
  /** Total output tokens. */
  tokensOut: number;
  /** Total wall seconds. */
  seconds: number;
  /** Usage per account, sorted by account name. */
  byAccount: AgentUsageByAccountMetrics[];
}

/** Metrics for one edit: approver time, upload-to-final time and agent cost. */
export interface EditMetrics {
  /** Edit id. */
  editId: string;
  /** Owning project id. */
  projectId: string;
  /** Format id the edit belongs to. */
  formatId: string;
  /** Edit creation time (ISO 8601). */
  createdAt: string;
  /** Active approver seconds with idle gaps over two minutes cut out. */
  approverActiveSeconds: number;
  /** Active approver minutes, rounded to two decimals. */
  approverActiveMinutes: number;
  /** Seconds from first usable upload (or edit creation) to final approval. */
  uploadToFinalSeconds: number | null;
  /** Latest approval of the final station (ISO 8601), or null when unfinished. */
  finalApprovedAt: string | null;
  /** Agent usage for this edit, with a per-account breakdown. */
  agentUsage: AgentUsageMetrics;
}

/** First-pass approval and revision rounds for one station in one bucket. */
export interface StationApprovalMetrics {
  /** Station name. */
  station: string;
  /** Number of stations of this name approved in the bucket. */
  approvals: number;
  /** Approvals whose station needed no revision round first. */
  firstPassApprovals: number;
  /** First-pass approvals divided by approvals, or null with no approvals. */
  firstPassApprovalRate: number | null;
  /** Revision rounds summed across the approved stations of this name. */
  revisionRounds: number;
  /** Revision rounds divided by approvals, or null with no approvals. */
  averageRevisionRounds: number | null;
}

/** Judge agreement counts and rate over decided scores. */
export interface JudgeAgreementMetrics {
  /** Decided scores counted. */
  total: number;
  /** Decided scores where the judge agreed with the approver. */
  agreed: number;
  /** Decided scores where the judge disagreed. */
  disagreed: number;
  /** Agreed divided by total, or null with no decided scores. */
  rate: number | null;
}

/** Engine health counts: open issues, regressions and failed runs. */
export interface EngineHealthMetrics {
  /** Open issues (`open`, `fix`, `needs-info`, `regressed`). */
  openIssues: number;
  /** Issues that reopened after fixed (`regressed`). */
  regressions: number;
  /** Runs counted. */
  runs: number;
  /** Runs whose job or a node failed. */
  failedRuns: number;
  /** Failed runs per 100 runs, or null when there are no runs. */
  failedRunsPer100Runs: number | null;
}

/** All weekly measures for one project and format in one ISO week. */
export interface MetricWeekBucket {
  /** Monday UTC date of the week (`YYYY-MM-DD`). */
  weekStart: string;
  /** Project id the bucket groups. */
  projectId: string;
  /** Format id the bucket groups. */
  formatId: string;
  /** Active approver seconds attributed to this week. */
  approverActiveSeconds: number;
  /** Active approver minutes attributed to this week, rounded to two decimals. */
  approverActiveMinutes: number;
  /** First-pass approval and rounds per approved station, sorted by station name. */
  stations: StationApprovalMetrics[];
  /** Edits whose final station was approved in this week (throughput). */
  editsCompleted: number;
  /** Mean upload-to-final seconds of the edits completed in this week. */
  averageUploadToFinalSeconds: number | null;
  /** Engine health for issues linked and runs started in this week. */
  engineHealth: EngineHealthMetrics;
  /** Judge agreement for decided scores stored in this week. */
  judgeAgreement: JudgeAgreementMetrics;
  /** Agent usage for runs created in this week. */
  agentUsage: AgentUsageMetrics;
}

/** The complete metrics report served by `GET /api/metrics`. */
export interface MetricsReport {
  /** When the report was generated (ISO 8601). */
  generatedAt: string;
  /** Per-edit metrics, sorted by edit id. */
  edits: EditMetrics[];
  /** Weekly project and format buckets, sorted by week, project and format. */
  buckets: MetricWeekBucket[];
  /** Instance-wide engine health snapshot. */
  engineHealth: EngineHealthMetrics;
  /** Instance-wide judge agreement over every decided score. */
  judgeAgreement: JudgeAgreementMetrics;
  /** Instance-wide agent usage over every run. */
  agentUsage: AgentUsageMetrics;
}
