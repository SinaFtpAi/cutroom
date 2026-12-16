import { z } from 'zod';

import { ApiError } from '../api/client.js';
import type { FetchLike } from '../api/client.js';
import { ApiFindingSchema, CLIENT_FAILURE_CODE, CLIENT_FAILURE_KEYS } from '../api/findings.js';
import type { ApiFinding } from '../api/findings.js';
import { isAppLanguage, translate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

import type {
  AgentUsageMetric,
  DashboardReport,
  EditMetric,
  EngineHealthMetric,
  JudgeAgreementMetric,
  MetricBucket,
  StationApprovalMetric,
} from './types.js';

/**
 * The typed dashboard API (task P13.09): the frozen `GET /api/metrics`
 * route of `plan/architecture.md` section 12, parsed at the boundary
 * with zod. The rich report of P13.07 carries edits, weekly buckets and
 * instance health; the older P9.10 reply carries a `metrics` record of
 * named numbers, kept as `legacyMetrics` so the page never fails on it.
 */

/**
 * The metrics call the dashboard makes.
 */
export interface DashboardApi {
  /** Loads the factory metrics report. */
  listMetrics(): Promise<DashboardReport>;
}

/**
 * Options for {@link createDashboardApiClient}.
 */
export interface DashboardApiClientOptions {
  /** Origin of the server, or empty for same-origin (the served app). */
  baseUrl: string;
  /** Fetch to use; the browser `fetch` by default. */
  fetchFn?: FetchLike;
  /**
   * Language for the findings this client synthesises itself: a fixed
   * language or a getter for the current UI language. Default English.
   */
  language?: AppLanguage | (() => AppLanguage);
}

/**
 * Boundary schema for agent usage per account.
 */
const AgentUsageByAccountSchema = z.object({
  account: z.string().min(1),
  runs: z.number().int().nonnegative().optional(),
  tokensIn: z.number().nonnegative().optional(),
  tokensOut: z.number().nonnegative().optional(),
  seconds: z.number().nonnegative().optional(),
});

/**
 * Boundary schema for agent usage totals.
 */
const AgentUsageSchema = z.object({
  runs: z.number().int().nonnegative().optional(),
  tokensIn: z.number().nonnegative().optional(),
  tokensOut: z.number().nonnegative().optional(),
  seconds: z.number().nonnegative().optional(),
  byAccount: z.array(AgentUsageByAccountSchema).optional(),
});

/** Inferred raw agent usage. */
type RawAgentUsage = z.infer<typeof AgentUsageSchema>;

/**
 * Maps one raw agent usage value to its totals.
 *
 * @param raw - Usage as the server sent it.
 * @returns The usage metric.
 */
function toAgentUsage(raw: RawAgentUsage | null | undefined): AgentUsageMetric | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  return {
    runs: raw.runs ?? 0,
    tokensIn: raw.tokensIn ?? 0,
    tokensOut: raw.tokensOut ?? 0,
    seconds: raw.seconds ?? 0,
    byAccount: (raw.byAccount ?? []).map((account) => ({
      account: account.account,
      runs: account.runs ?? 0,
      tokensIn: account.tokensIn ?? 0,
      tokensOut: account.tokensOut ?? 0,
      seconds: account.seconds ?? 0,
    })),
  };
}

/**
 * Boundary schema for one per-edit metric row.
 */
const EditMetricSchema = z.object({
  editId: z.string().min(1),
  projectId: z.string().min(1),
  formatId: z.string().min(1),
  createdAt: z.iso.datetime({ offset: true }).optional(),
  approverActiveSeconds: z.number().nonnegative().optional(),
  approverActiveMinutes: z.number().nonnegative().optional(),
  uploadToFinalSeconds: z.number().nonnegative().nullable().optional(),
  finalApprovedAt: z.iso.datetime({ offset: true }).nullable().optional(),
  agentUsage: AgentUsageSchema.optional(),
});

/**
 * Boundary schema for one station approval metric.
 */
const StationApprovalSchema = z.object({
  station: z.string().min(1),
  approvals: z.number().int().nonnegative().optional(),
  firstPassApprovals: z.number().int().nonnegative().optional(),
  firstPassApprovalRate: z.number().min(0).max(1).nullable().optional(),
  revisionRounds: z.number().int().nonnegative().optional(),
  averageRevisionRounds: z.number().nonnegative().nullable().optional(),
});

/**
 * Boundary schema for judge agreement.
 */
const JudgeAgreementSchema = z.object({
  total: z.number().int().nonnegative().optional(),
  agreed: z.number().int().nonnegative().optional(),
  disagreed: z.number().int().nonnegative().optional(),
  rate: z.number().min(0).max(1).nullable().optional(),
});

/**
 * Boundary schema for engine health.
 */
const EngineHealthSchema = z.object({
  openIssues: z.number().int().nonnegative().optional(),
  regressions: z.number().int().nonnegative().optional(),
  runs: z.number().int().nonnegative().optional(),
  failedRuns: z.number().int().nonnegative().optional(),
  failedRunsPer100Runs: z.number().nonnegative().nullable().optional(),
});

/**
 * Boundary schema for one weekly metric bucket.
 */
const MetricBucketSchema = z.object({
  weekStart: z.string().min(1),
  projectId: z.string().min(1),
  formatId: z.string().min(1),
  approverActiveSeconds: z.number().nonnegative().optional(),
  approverActiveMinutes: z.number().nonnegative().optional(),
  stations: z.array(StationApprovalSchema).optional(),
  editsCompleted: z.number().int().nonnegative().optional(),
  averageUploadToFinalSeconds: z.number().nonnegative().nullable().optional(),
  engineHealth: EngineHealthSchema.nullable().optional(),
  judgeAgreement: JudgeAgreementSchema.nullable().optional(),
  agentUsage: AgentUsageSchema.nullable().optional(),
});

/**
 * Boundary schema for the metrics result. Every rich section is optional
 * so the older named-number reply parses too.
 */
const MetricsResultSchema = z.object({
  generatedAt: z.iso.datetime({ offset: true }).optional(),
  edits: z.array(EditMetricSchema).optional(),
  buckets: z.array(MetricBucketSchema).optional(),
  engineHealth: EngineHealthSchema.nullable().optional(),
  judgeAgreement: JudgeAgreementSchema.nullable().optional(),
  agentUsage: AgentUsageSchema.nullable().optional(),
  metrics: z.record(z.string(), z.number()).optional(),
});

/** Inferred raw metrics result. */
type RawMetricsResult = z.infer<typeof MetricsResultSchema>;

/**
 * Maps one raw judge agreement value.
 *
 * @param raw - Agreement as the server sent it.
 * @returns The agreement metric, or null.
 */
function toJudgeAgreement(
  raw: z.infer<typeof JudgeAgreementSchema> | null | undefined,
): JudgeAgreementMetric | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  return {
    total: raw.total ?? 0,
    agreed: raw.agreed ?? 0,
    disagreed: raw.disagreed ?? 0,
    rate: raw.rate ?? null,
  };
}

/**
 * Maps one raw engine health value.
 *
 * @param raw - Health as the server sent it.
 * @returns The health metric, or null.
 */
function toEngineHealth(
  raw: z.infer<typeof EngineHealthSchema> | null | undefined,
): EngineHealthMetric | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  return {
    openIssues: raw.openIssues ?? 0,
    regressions: raw.regressions ?? 0,
    runs: raw.runs ?? 0,
    failedRuns: raw.failedRuns ?? 0,
    failedRunsPer100Runs: raw.failedRunsPer100Runs ?? null,
  };
}

/**
 * Maps one raw station approval row.
 *
 * @param raw - Row as the server sent it.
 * @returns The station metric.
 */
function toStationApproval(raw: z.infer<typeof StationApprovalSchema>): StationApprovalMetric {
  return {
    station: raw.station,
    approvals: raw.approvals ?? 0,
    firstPassApprovals: raw.firstPassApprovals ?? 0,
    firstPassApprovalRate: raw.firstPassApprovalRate ?? null,
    revisionRounds: raw.revisionRounds ?? 0,
    averageRevisionRounds: raw.averageRevisionRounds ?? null,
  };
}

/**
 * Maps one raw per-edit row.
 *
 * @param raw - Row as the server sent it.
 * @returns The edit metric.
 */
function toEditMetric(raw: z.infer<typeof EditMetricSchema>): EditMetric {
  const approverActiveSeconds = raw.approverActiveSeconds ?? 0;
  return {
    editId: raw.editId,
    projectId: raw.projectId,
    formatId: raw.formatId,
    createdAt: raw.createdAt ?? '',
    approverActiveSeconds,
    approverActiveMinutes: raw.approverActiveMinutes ?? approverActiveSeconds / 60,
    uploadToFinalSeconds: raw.uploadToFinalSeconds ?? null,
    finalApprovedAt: raw.finalApprovedAt ?? null,
    agentUsage: toAgentUsage(raw.agentUsage) ?? {
      runs: 0,
      tokensIn: 0,
      tokensOut: 0,
      seconds: 0,
      byAccount: [],
    },
  };
}

/**
 * Maps one raw bucket.
 *
 * @param raw - Bucket as the server sent it.
 * @returns The bucket view.
 */
function toMetricBucket(raw: z.infer<typeof MetricBucketSchema>): MetricBucket {
  const approverActiveSeconds = raw.approverActiveSeconds ?? 0;
  return {
    weekStart: raw.weekStart,
    projectId: raw.projectId,
    formatId: raw.formatId,
    approverActiveSeconds,
    approverActiveMinutes: raw.approverActiveMinutes ?? approverActiveSeconds / 60,
    stations: (raw.stations ?? []).map(toStationApproval),
    editsCompleted: raw.editsCompleted ?? 0,
    averageUploadToFinalSeconds: raw.averageUploadToFinalSeconds ?? null,
    engineHealth: toEngineHealth(raw.engineHealth),
    judgeAgreement: toJudgeAgreement(raw.judgeAgreement),
    agentUsage: toAgentUsage(raw.agentUsage),
  };
}

/**
 * Maps the raw result to the dashboard report.
 *
 * @param raw - Result as the server sent it.
 * @returns The report view.
 */
function toDashboardReport(raw: RawMetricsResult): DashboardReport {
  return {
    generatedAt: raw.generatedAt ?? null,
    edits: (raw.edits ?? []).map(toEditMetric),
    buckets: (raw.buckets ?? []).map(toMetricBucket),
    engineHealth: toEngineHealth(raw.engineHealth),
    judgeAgreement: toJudgeAgreement(raw.judgeAgreement),
    agentUsage: toAgentUsage(raw.agentUsage),
    legacyMetrics: raw.metrics ?? {},
  };
}

/**
 * Creates the dashboard API client.
 *
 * @param options - Base URL and optional fetch and language.
 * @returns The dashboard client.
 */
export function createDashboardApiClient(options: DashboardApiClientOptions): DashboardApi {
  const failureLanguage = (): AppLanguage => {
    const value = typeof options.language === 'function' ? options.language() : options.language;
    return isAppLanguage(value) ? value : 'en';
  };
  const fetchFn: FetchLike =
    options.fetchFn ??
    ((url, init) =>
      fetch(url, {
        credentials: 'same-origin',
        ...(init?.method === undefined ? {} : { method: init.method }),
        ...(init?.headers === undefined ? {} : { headers: init.headers }),
        ...(init?.body === undefined ? {} : { body: init.body }),
        ...(init?.signal === undefined ? {} : { signal: init.signal }),
      }));

  /**
   * Builds the client-side finding for a failure with no server finding.
   *
   * @param kind - Which local failure happened.
   * @returns One error finding with {@link CLIENT_FAILURE_CODE}.
   */
  function clientFinding(
    kind: 'network' | 'unreadable' | 'malformed' | 'noResult' | 'requestFailed',
  ): ApiFinding {
    const keys = CLIENT_FAILURE_KEYS[kind];
    return {
      code: CLIENT_FAILURE_CODE,
      severity: 'error',
      message: translate(failureLanguage(), keys.message),
      hint: translate(failureLanguage(), keys.hint),
      data: { failureKind: kind },
    };
  }

  return {
    async listMetrics() {
      let response: { json?: () => Promise<unknown> };
      try {
        response = await fetchFn(`${options.baseUrl}/api/metrics`);
      } catch {
        throw new ApiError([clientFinding('network')]);
      }
      let raw: unknown;
      try {
        if (response.json === undefined) {
          throw new Error('The reply had no JSON body.');
        }
        raw = await response.json();
      } catch {
        throw new ApiError([clientFinding('unreadable')]);
      }
      const envelope = z
        .strictObject({
          ok: z.boolean(),
          command: z.string().min(1),
          version: z.string().min(1),
          durationMs: z.number().nonnegative(),
          result: MetricsResultSchema.optional(),
          findings: z.array(ApiFindingSchema),
        })
        .safeParse(raw);
      if (!envelope.success) {
        throw new ApiError([clientFinding('malformed')]);
      }
      if (
        !envelope.data.ok ||
        envelope.data.findings.some((finding) => finding.severity === 'error')
      ) {
        throw new ApiError(
          envelope.data.findings.length === 0
            ? [clientFinding('requestFailed')]
            : envelope.data.findings,
        );
      }
      if (envelope.data.result === undefined) {
        throw new ApiError([clientFinding('noResult')]);
      }
      return toDashboardReport(envelope.data.result);
    },
  };
}
