import { z } from 'zod';

/**
 * The progress event-stream messages at the app boundary (task
 * P10.11): the frozen progress event of `plan/architecture.md`
 * section 12 (`{type: "progress", job, edit, station?, node,
 * stage, done?, total?, unit, rate?, etaSeconds?, layer?}` and its
 * `{type: "job", job, state}` end) plus the scheduler's typed
 * cancellation event (`{type: "job.cancelled", jobId, pool,
 * kind}` from P9.04), which the server already sends under that
 * spelling. Unknown keys are stripped rather than rejected: a
 * newer server adding a field must not silence every event on an
 * older app, while a malformed event is dropped whole so the
 * snapshot fold can never apply half a payload.
 */

/**
 * Boundary schema for one frozen progress report.
 */
const ProgressReportedSchema = z.object({
  type: z.literal('progress'),
  job: z.string().min(1),
  edit: z.string().min(1).optional(),
  station: z.string().min(1).optional(),
  node: z.string().min(1),
  stage: z.string().min(1),
  layer: z.string().min(1).optional(),
  done: z.number().nonnegative().optional(),
  total: z.number().nonnegative().optional(),
  unit: z.enum(['frames', 'seconds', 'bytes', 'steps']).optional(),
  rate: z.number().nonnegative().optional(),
  etaSeconds: z.number().nonnegative().optional(),
});

/**
 * Boundary schema for one frozen job end event. The end state
 * words are left open here and mapped in `./progress.js`, because
 * section 12 freezes the shape, not the state vocabulary.
 */
const JobFinishedSchema = z.object({
  type: z.literal('job'),
  job: z.string().min(1),
  state: z.string().min(1),
});

/**
 * Boundary schema for the scheduler cancellation event. `pool`
 * and `kind` are optional so a bare cancellation still parses.
 */
const JobCancelledSchema = z.object({
  type: z.literal('job.cancelled'),
  jobId: z.string().min(1),
  pool: z.enum(['heavy', 'render', 'light', 'agent']).optional(),
  kind: z.string().min(1).optional(),
});

/**
 * Boundary schema for the whole progress stream union.
 */
const ProgressStreamEventSchema = z.discriminatedUnion('type', [
  ProgressReportedSchema,
  JobFinishedSchema,
  JobCancelledSchema,
]);

/**
 * One parsed progress report.
 */
export type ProgressReportedEvent = z.infer<typeof ProgressReportedSchema>;

/**
 * One parsed job end event.
 */
export type JobFinishedEvent = z.infer<typeof JobFinishedSchema>;

/**
 * One parsed scheduler cancellation event.
 */
export type JobCancelledEvent = z.infer<typeof JobCancelledSchema>;

/**
 * One parsed progress stream event, in arrival order.
 */
export type ProgressStreamEventView = ProgressReportedEvent | JobFinishedEvent | JobCancelledEvent;

/**
 * Parses one already-decoded stream payload at the boundary.
 *
 * @param value - The decoded JSON value from one SSE `data:` line.
 * @returns The typed event, or `undefined` when the value names no
 * known progress event (the fold then ignores it).
 */
export function parseProgressStreamEvent(value: unknown): ProgressStreamEventView | undefined {
  const parsed = ProgressStreamEventSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Parses one SSE `data:` text as a progress stream event.
 *
 * @param text - The raw data text of one server-sent event.
 * @returns The typed event, or `undefined` for non-JSON text and
 * for events of other families (station, hold, note), which the
 * station frame owns.
 */
export function parseProgressStreamText(text: string): ProgressStreamEventView | undefined {
  let decoded: unknown;
  try {
    decoded = JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
  return parseProgressStreamEvent(decoded);
}
