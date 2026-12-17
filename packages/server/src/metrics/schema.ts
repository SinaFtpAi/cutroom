import { z } from 'zod';

/**
 * Zod result schema for `GET /api/metrics` (P13.07, F-135;
 * `plan/factory.md` section 10). It mirrors the metrics report types in
 * `@cutwright/learn` so the OpenAPI document and the contract tests pin
 * the same shape the handler answers with.
 */

/** Non-negative whole count. */
const CountSchema = z.number().int().nonnegative();

/** Non-negative duration in seconds. */
const SecondsSchema = z.number().nonnegative();

/** Fraction in [0, 1], or null when no sample exists. */
const RateSchema = z.number().min(0).max(1).nullable();

/** ISO 8601 timestamp with an offset. */
const DateTimeSchema = z.iso.datetime({ offset: true });

/** Monday UTC week date. */
const WeekStartSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, 'an ISO date');

/** One account's agent usage row. */
const AgentUsageByAccountSchema = z.strictObject({
  account: z.string().min(1),
  runs: CountSchema,
  tokensIn: CountSchema,
  tokensOut: CountSchema,
  seconds: SecondsSchema,
});

/** Agent usage totals with the per-account breakdown. */
const AgentUsageSchema = z.strictObject({
  runs: CountSchema,
  tokensIn: CountSchema,
  tokensOut: CountSchema,
  seconds: SecondsSchema,
  byAccount: z.array(AgentUsageByAccountSchema),
});

/** One edit's metrics: active approver time, upload-to-final and agent cost. */
const EditMetricsSchema = z.strictObject({
  editId: z.string().min(1),
  projectId: z.string().min(1),
  formatId: z.string().min(1),
  createdAt: DateTimeSchema,
  approverActiveSeconds: SecondsSchema,
  approverActiveMinutes: SecondsSchema,
  uploadToFinalSeconds: SecondsSchema.nullable(),
  finalApprovedAt: DateTimeSchema.nullable(),
  agentUsage: AgentUsageSchema,
});

/** First-pass approval and revision rounds for one station name. */
const StationApprovalMetricsSchema = z.strictObject({
  station: z.string().min(1),
  approvals: CountSchema,
  firstPassApprovals: CountSchema,
  firstPassApprovalRate: RateSchema,
  revisionRounds: CountSchema,
  averageRevisionRounds: z.number().nonnegative().nullable(),
});

/** Judge agreement counts and rate. */
const JudgeAgreementSchema = z.strictObject({
  total: CountSchema,
  agreed: CountSchema,
  disagreed: CountSchema,
  rate: RateSchema,
});

/** Engine health counts and failed runs per 100 runs. */
const EngineHealthSchema = z.strictObject({
  openIssues: CountSchema,
  regressions: CountSchema,
  runs: CountSchema,
  failedRuns: CountSchema,
  failedRunsPer100Runs: z.number().min(0).max(100).nullable(),
});

/** One weekly project and format bucket. */
const MetricWeekBucketSchema = z.strictObject({
  weekStart: WeekStartSchema,
  projectId: z.string().min(1),
  formatId: z.string().min(1),
  approverActiveSeconds: SecondsSchema,
  approverActiveMinutes: SecondsSchema,
  stations: z.array(StationApprovalMetricsSchema),
  editsCompleted: CountSchema,
  averageUploadToFinalSeconds: SecondsSchema.nullable(),
  engineHealth: EngineHealthSchema,
  judgeAgreement: JudgeAgreementSchema,
  agentUsage: AgentUsageSchema,
});

/** The full `GET /api/metrics` result envelope payload. */
export const MetricsResultSchema = z.strictObject({
  generatedAt: DateTimeSchema,
  edits: z.array(EditMetricsSchema),
  buckets: z.array(MetricWeekBucketSchema),
  engineHealth: EngineHealthSchema,
  judgeAgreement: JudgeAgreementSchema,
  agentUsage: AgentUsageSchema,
});

/** The `GET /api/metrics` result type inferred from the schema. */
export type MetricsResult = z.infer<typeof MetricsResultSchema>;
