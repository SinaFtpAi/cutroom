/**
 * App-side shapes for the Queue page (task P10.11,
 * `plan/factory.md` sections 3.3 and 4a): one row per scheduler
 * job with its pool, project, priority, queue position and ETA.
 * The frozen jobs route (`plan/architecture.md` section 12,
 * `GET /api/jobs`) today answers the narrow row of P9.04; the
 * queue-facing fields are optional here and default to null, so
 * a richer server row slots in without an app change and a
 * narrow row still renders.
 */

/**
 * The pools in scheduler order: heavy, render, light, agent
 * (`plan/factory.md` section 4a).
 */
export const JOB_POOLS = ['heavy', 'render', 'light', 'agent'] as const;

/**
 * One scheduler pool.
 */
export type JobPool = (typeof JOB_POOLS)[number];

/**
 * The scheduler state of one job (`jobs.state`, section 11).
 */
export type JobState = 'queued' | 'leased' | 'done' | 'failed' | 'cancelled';

/**
 * One job row on the Queue page. Fields the narrow P9.04 row
 * does not carry yet are null (or false for `background`), never
 * invented: a missing position shows no queue text instead of a
 * wrong one.
 */
export interface QueueJob {
  id: string;
  pool: JobPool;
  kind: string;
  state: JobState;
  attempts: number;
  projectId: string | null;
  projectName: string | null;
  editId: string | null;
  editTitle: string | null;
  priority: 'urgent' | 'high' | 'normal' | 'low' | null;
  /** Position in the pool queue (1 is next), or null when not queued. */
  position: number | null;
  /** Estimated seconds until the job starts, or null. */
  etaSeconds: number | null;
  background: boolean;
  /** ISO 8601 deadline of the owning edit, or null. */
  deadline: string | null;
}
