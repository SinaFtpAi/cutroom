import type {
  AgentUsageByAccountMetrics,
  AgentUsageMetrics,
  EngineHealthMetrics,
  JudgeAgreementMetrics,
  StationApprovalMetrics,
} from './report-types.js';
import type { MetricAgentRunRow } from './types.js';

/** Mutable per-account agent usage while the report accumulates. */
export interface MutableAgentAccount {
  /** Account name. */
  account: string;
  /** Runs counted. */
  runs: number;
  /** Input tokens summed. */
  tokensIn: number;
  /** Output tokens summed. */
  tokensOut: number;
  /** Wall seconds summed. */
  seconds: number;
}

/** Mutable agent usage totals and per-account map. */
export interface MutableAgentUsage {
  /** Total runs. */
  runs: number;
  /** Total input tokens. */
  tokensIn: number;
  /** Total output tokens. */
  tokensOut: number;
  /** Total wall seconds. */
  seconds: number;
  /** Per-account usage by account name. */
  byAccount: Map<string, MutableAgentAccount>;
}

/** Mutable judge agreement counter. */
export interface MutableJudgeAgreement {
  /** Decided scores counted. */
  total: number;
  /** Agreed scores counted. */
  agreed: number;
}

/** Mutable engine health counter. */
export interface MutableEngineHealth {
  /** Open issues counted. */
  openIssues: number;
  /** Regressed issues counted. */
  regressions: number;
  /** Runs counted. */
  runs: number;
  /** Failed runs counted. */
  failedRuns: number;
}

/** Mutable first-pass approval counter for one station name. */
export interface MutableStationApproval {
  /** Approved stations counted. */
  approvals: number;
  /** First-pass approvals counted. */
  firstPassApprovals: number;
  /** Revision rounds summed. */
  revisionRounds: number;
}

/** Mutable weekly bucket accumulator before conversion to report types. */
export interface MutableBucket {
  /** Monday UTC week date. */
  weekStart: string;
  /** Project id. */
  projectId: string;
  /** Format id. */
  formatId: string;
  /** Active approver milliseconds attributed to this week. */
  activeMs: number;
  /** First-pass approval counters by station name. */
  stations: Map<string, MutableStationApproval>;
  /** Completed edits counted. */
  editsCompleted: number;
  /** Upload-to-final seconds summed across completed edits. */
  uploadToFinalSecondsTotal: number;
  /** Engine health counter for this bucket. */
  engineHealth: MutableEngineHealth;
  /** Judge agreement counter for this bucket. */
  judgeAgreement: MutableJudgeAgreement;
  /** Agent usage for this bucket. */
  agentUsage: MutableAgentUsage;
}

/** Mutable per-edit metrics accumulator. */
export interface MutableEditMetrics {
  /** Edit id. */
  editId: string;
  /** Project id. */
  projectId: string;
  /** Format id. */
  formatId: string;
  /** Creation time (ISO 8601). */
  createdAt: string;
  /** Active approver milliseconds across all weeks. */
  activeMs: number;
  /** Seconds from first usable upload to final approval, when completed. */
  uploadToFinalSeconds: number | null;
  /** Latest final-station approval time (ISO 8601), when completed. */
  finalApprovedAt: string | null;
  /** Agent usage attributed to this edit. */
  agentUsage: MutableAgentUsage;
}

/**
 * Rounds a finite number to a fixed number of decimal places.
 *
 * @param value - Number to round.
 * @param digits - Decimal places to keep.
 * @returns The rounded number.
 */
export function roundMetric(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/**
 * Compares two strings by code unit for deterministic report ordering,
 * independent of the host locale.
 *
 * @param left - First text.
 * @param right - Second text.
 * @returns Negative, zero or positive ordering result.
 */
export function compareText(left: string, right: string): number {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
}

/**
 * Creates a zeroed mutable agent usage total.
 *
 * @returns Fresh agent usage accumulator.
 */
export function createAgentUsage(): MutableAgentUsage {
  return { runs: 0, tokensIn: 0, tokensOut: 0, seconds: 0, byAccount: new Map() };
}

/**
 * Adds one agent run row to an accumulator, counting null token and
 * second reports as zero so sums never become NaN.
 *
 * @param usage - Accumulator to update.
 * @param run - Agent run row to count.
 */
export function addAgentRun(usage: MutableAgentUsage, run: MetricAgentRunRow): void {
  const tokensIn = run.tokensIn ?? 0;
  const tokensOut = run.tokensOut ?? 0;
  const seconds = run.seconds ?? 0;
  usage.runs += 1;
  usage.tokensIn += tokensIn;
  usage.tokensOut += tokensOut;
  usage.seconds += seconds;
  const existing = usage.byAccount.get(run.account);
  if (existing === undefined) {
    usage.byAccount.set(run.account, {
      account: run.account,
      runs: 1,
      tokensIn,
      tokensOut,
      seconds,
    });
    return;
  }
  existing.runs += 1;
  existing.tokensIn += tokensIn;
  existing.tokensOut += tokensOut;
  existing.seconds += seconds;
}

/**
 * Freezes one mutable agent usage accumulator into the report shape,
 * sorting accounts by name and rounding summed seconds to milliseconds.
 *
 * @param usage - Accumulator to freeze.
 * @returns Immutable agent usage metrics.
 */
export function freezeAgentUsage(usage: MutableAgentUsage): AgentUsageMetrics {
  const byAccount: AgentUsageByAccountMetrics[] = [...usage.byAccount.values()]
    .toSorted((left, right) => compareText(left.account, right.account))
    .map((account) => ({
      account: account.account,
      runs: account.runs,
      tokensIn: account.tokensIn,
      tokensOut: account.tokensOut,
      seconds: roundMetric(account.seconds, 3),
    }));
  return {
    runs: usage.runs,
    tokensIn: usage.tokensIn,
    tokensOut: usage.tokensOut,
    seconds: roundMetric(usage.seconds, 3),
    byAccount,
  };
}

/**
 * Creates a zeroed judge agreement counter.
 *
 * @returns Fresh agreement accumulator.
 */
export function createJudgeAgreement(): MutableJudgeAgreement {
  return { total: 0, agreed: 0 };
}

/**
 * Adds one decided judge score to an agreement counter.
 *
 * @param agreement - Counter to update.
 * @param agreed - True when the judge agreed with the approver.
 */
export function addJudgeAgreement(agreement: MutableJudgeAgreement, agreed: boolean): void {
  agreement.total += 1;
  if (agreed) {
    agreement.agreed += 1;
  }
}

/**
 * Freezes one mutable agreement counter into counts and a fraction.
 *
 * @param agreement - Counter to freeze.
 * @returns Immutable agreement metrics.
 */
export function freezeJudgeAgreement(agreement: MutableJudgeAgreement): JudgeAgreementMetrics {
  return {
    total: agreement.total,
    agreed: agreement.agreed,
    disagreed: agreement.total - agreement.agreed,
    rate: agreement.total === 0 ? null : agreement.agreed / agreement.total,
  };
}

/**
 * Creates a zeroed engine health counter.
 *
 * @returns Fresh engine health accumulator.
 */
export function createEngineHealth(): MutableEngineHealth {
  return { openIssues: 0, regressions: 0, runs: 0, failedRuns: 0 };
}

/**
 * Freezes one engine health counter, deriving failed runs per 100 runs.
 *
 * @param health - Counter to freeze.
 * @returns Immutable engine health metrics.
 */
export function freezeEngineHealth(health: MutableEngineHealth): EngineHealthMetrics {
  return {
    openIssues: health.openIssues,
    regressions: health.regressions,
    runs: health.runs,
    failedRuns: health.failedRuns,
    failedRunsPer100Runs: health.runs === 0 ? null : (health.failedRuns / health.runs) * 100,
  };
}

/**
 * Creates an empty weekly bucket accumulator for one project, format and week.
 *
 * @param weekStart - Monday UTC date.
 * @param projectId - Project id.
 * @param formatId - Format id.
 * @returns Fresh bucket accumulator.
 */
export function createBucket(
  weekStart: string,
  projectId: string,
  formatId: string,
): MutableBucket {
  return {
    weekStart,
    projectId,
    formatId,
    activeMs: 0,
    stations: new Map(),
    editsCompleted: 0,
    uploadToFinalSecondsTotal: 0,
    engineHealth: createEngineHealth(),
    judgeAgreement: createJudgeAgreement(),
    agentUsage: createAgentUsage(),
  };
}

/**
 * Freezes the first-pass counters of one bucket into sorted station rows.
 *
 * @param stations - Station name to counter map.
 * @returns Station approval metrics sorted by station name.
 */
export function freezeStationApprovals(
  stations: ReadonlyMap<string, MutableStationApproval>,
): StationApprovalMetrics[] {
  return [...stations.entries()]
    .toSorted(([left], [right]) => compareText(left, right))
    .map(([station, counts]) => ({
      station,
      approvals: counts.approvals,
      firstPassApprovals: counts.firstPassApprovals,
      firstPassApprovalRate:
        counts.approvals === 0 ? null : counts.firstPassApprovals / counts.approvals,
      revisionRounds: counts.revisionRounds,
      averageRevisionRounds:
        counts.approvals === 0 ? null : counts.revisionRounds / counts.approvals,
    }));
}
