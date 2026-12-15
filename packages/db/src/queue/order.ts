import type { JobsTable } from '../schema.js';

/**
 * The job queue's pure ordering and retry rules
 * (`plan/architecture.md` section 13, P9.04), shared by the SQL claim in
 * `claim.ts` and by the server scheduler's simulations. Keeping the
 * rules here, as pure functions over a small job view, means the SQL
 * and the in-memory selector cannot drift apart: both implement the
 * comparator below.
 */

/**
 * A job pool (`jobs.pool`): heavy media work, renders, light jobs and
 * agent jobs claim from separate queues.
 */
export type JobPool = JobsTable['pool'];

/**
 * A job state (`jobs.state`), exactly as the database stores it.
 */
export type JobState = 'queued' | 'leased' | 'done' | 'failed' | 'cancelled';

/**
 * Seconds a claim holds its lease before another worker may reclaim the
 * job (section 13). The worker renews it more often than this.
 */
export const JOB_LEASE_SECONDS = 60;

/**
 * How often a worker renews its lease (section 13): every 20 seconds,
 * a third of the lease, so two missed renewals still leave slack.
 */
export const JOB_LEASE_RENEW_SECONDS = 20;

/** Failures after which a job is `failed` and writes an issue event. */
export const MAX_JOB_FAILURES = 3;

/**
 * Retry delays in seconds after the 1st, 2nd and 3rd failure
 * (30s, 2min, 10min, section 13). The third value is recorded on the
 * final failure decision; the job itself stops after the third failure
 * (`plan/factory.md` section 4a), so only the first two space a retry.
 */
export const RETRY_BACKOFF_SECONDS: readonly number[] = [30, 120, 600];

/**
 * One job as the ordering rules see it: the fields the frozen order
 * reads, in camelCase. `claim.ts` maps database rows to this view.
 */
export interface QueueJobView {
  id: string;
  pool: JobPool;
  kind: string;
  state: JobState;
  background: boolean;
  /** Project priority rank (0 low to 3 urgent); see `PROJECT_PRIORITY_RANK`. */
  priority: number;
  deadline: Date | string | null;
  projectId: string | null;
  notBefore: Date | string;
  createdAt: Date | string;
  /** Lease expiry while leased; absent or null in every other state. */
  leaseExpiresAt?: Date | string | null;
}

/**
 * The retry delay after `attemptsAfterFailure` failures, clamped to the
 * last backoff step.
 *
 * @param attemptsAfterFailure - How many times the job has now failed (1-based).
 * @returns The delay in seconds before the next try.
 */
export function retryDelaySeconds(attemptsAfterFailure: number): number {
  const index = Math.min(Math.max(attemptsAfterFailure - 1, 0), RETRY_BACKOFF_SECONDS.length - 1);
  return RETRY_BACKOFF_SECONDS[index] ?? 30;
}

/**
 * What happens to a job whose latest try just failed (or whose lease
 * expired): it is requeued with a backoff, or failed for good.
 */
export interface FailureDecision {
  /** The attempts count stored on the job after this failure. */
  attempts: number;
  /** `queued` while a retry remains, else `failed`. */
  state: 'queued' | 'failed';
  /** The section 13 backoff for this failure number, in seconds. */
  retryDelaySeconds: number;
  /** When the job may next be claimed; `now` plus the backoff. */
  notBefore: Date;
}

/**
 * Decides the outcome of one more failure, purely from the count.
 *
 * @param attemptsBefore - Failures already recorded on the job.
 * @param now - When the failure happened.
 * @returns The new attempts, state and retry time.
 */
export function failureDecision(attemptsBefore: number, now: Date): FailureDecision {
  const attempts = attemptsBefore + 1;
  const delaySeconds = retryDelaySeconds(attempts);
  return {
    attempts,
    state: attempts >= MAX_JOB_FAILURES ? 'failed' : 'queued',
    retryDelaySeconds: delaySeconds,
    notBefore: new Date(now.getTime() + delaySeconds * 1000),
  };
}

/**
 * Converts a `Date | string | null` time to epoch milliseconds.
 *
 * @param value - The time to read.
 * @returns Epoch milliseconds, or null when there is no time.
 */
function timeMillis(value: Date | string | null | undefined): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

/**
 * Fair-share debt per project: slot-seconds used in the pool over the
 * last hour divided by the project's share. Shares are equal among the
 * active projects (priority already ordered the jobs before debt is
 * read, so within one priority tier every project has the same share),
 * hence debt = slot-seconds * (number of active projects). The common
 * factor keeps the SQL claim's `ORDER BY` on raw slot-seconds equal to
 * ordering by this debt.
 *
 * @param slotSecondsByProject - Slot-seconds per project in the window.
 * @param activeProjectIds - Projects with work in the pool right now.
 * @returns Debt per project; projects with no usage have debt 0.
 */
export function computeFairShareDebts(
  slotSecondsByProject: ReadonlyMap<string, number>,
  activeProjectIds: Iterable<string>,
): Map<string, number> {
  const activeProjects = new Set(activeProjectIds);
  const shareFactor = Math.max(activeProjects.size, 1);
  const debts = new Map<string, number>();
  for (const projectId of activeProjects) {
    debts.set(projectId, (slotSecondsByProject.get(projectId) ?? 0) * shareFactor);
  }
  for (const [projectId, slotSeconds] of slotSecondsByProject) {
    if (!debts.has(projectId)) {
      debts.set(projectId, slotSeconds * shareFactor);
    }
  }
  return debts;
}

/**
 * The debt of one job's project; a job with no project owes nothing and
 * so never waits behind another project's work for fairness.
 *
 * @param job - The job being compared.
 * @param fairShareDebtByProject - Debts from {@link computeFairShareDebts}.
 * @returns The project's debt in slot-seconds.
 */
function debtOf(job: QueueJobView, fairShareDebtByProject: ReadonlyMap<string, number>): number {
  if (job.projectId === null) {
    return 0;
  }
  return fairShareDebtByProject.get(job.projectId) ?? 0;
}

/**
 * The frozen queue order (section 13): background last, priority
 * descending, deadline ascending with no deadline last, fair-share
 * debt ascending, then oldest first. The job id is a final tiebreak so
 * the order is total and two workers sorting the same list agree.
 *
 * @param first - One job.
 * @param second - Another job.
 * @param fairShareDebtByProject - Debts per project; empty means no history.
 * @returns Negative when `first` goes first, positive when it goes later.
 */
export function compareQueueJobs(
  first: QueueJobView,
  second: QueueJobView,
  fairShareDebtByProject: ReadonlyMap<string, number> = new Map(),
): number {
  if (first.background !== second.background) {
    return first.background ? 1 : -1;
  }
  if (first.priority !== second.priority) {
    return second.priority - first.priority;
  }
  const firstDeadline = timeMillis(first.deadline);
  const secondDeadline = timeMillis(second.deadline);
  if (firstDeadline !== secondDeadline) {
    if (firstDeadline === null) {
      return 1;
    }
    if (secondDeadline === null) {
      return -1;
    }
    return firstDeadline - secondDeadline;
  }
  const debtDifference =
    debtOf(first, fairShareDebtByProject) - debtOf(second, fairShareDebtByProject);
  if (debtDifference !== 0) {
    return debtDifference;
  }
  const createdDifference =
    (timeMillis(first.createdAt) ?? 0) - (timeMillis(second.createdAt) ?? 0);
  if (createdDifference !== 0) {
    return createdDifference;
  }
  if (first.id === second.id) {
    return 0;
  }
  return first.id < second.id ? -1 : 1;
}

/**
 * Sorts jobs into claim order without mutating the input.
 *
 * @param jobs - Jobs to order.
 * @param fairShareDebtByProject - Debts per project; empty means no history.
 * @returns A new array in claim order.
 */
export function sortQueueJobs(
  jobs: readonly QueueJobView[],
  fairShareDebtByProject: ReadonlyMap<string, number> = new Map(),
): QueueJobView[] {
  return [...jobs].sort((first, second) => compareQueueJobs(first, second, fairShareDebtByProject));
}

/**
 * One project's daily slot limit as claim selection and the scheduler
 * see it (P9.11, `plan/factory.md` section 4a).
 */
export interface ProjectDailySlotLimit {
  /** Human project name, shown in the wait reason. */
  name: string;
  /** Slot-seconds allowed per UTC day, or null for no limit. */
  dailySlotSeconds: number | null;
}

/**
 * Today's per-project daily-limit snapshot: the limits and the
 * slot-seconds already used today (UTC), fed to the claim path.
 */
export interface DailyLimitSnapshot {
  /** Daily slot limits by project id. */
  limitsByProject: ReadonlyMap<string, ProjectDailySlotLimit>;
  /** Slot-seconds used today (UTC) by project id. */
  usedSlotSecondsByProject: ReadonlyMap<string, number>;
}

/**
 * One queued job held back only by its project's daily limit.
 */
export interface DailyLimitWaitingJob {
  /** The held job's id. */
  jobId: string;
  /** Owning project id, or null for a project-less job (never held). */
  projectId: string | null;
  /** Why it waits, for the Queue page and soak harness. */
  reason: string;
}

/**
 * The outcome of one daily-limit-aware claim selection.
 */
export interface NextQueuedJobSelection {
  /** The next job that may claim in the frozen queue order, if any. */
  job: QueueJobView | undefined;
  /** Jobs ahead of it held back by daily limits, with their reasons. */
  waiting: DailyLimitWaitingJob[];
}

/**
 * Options for {@link selectNextQueuedJob}.
 */
export interface SelectNextOptions {
  pool: JobPool;
  now: Date;
  /** Debts per project; empty means no history, so age decides ties. */
  fairShareDebt?: ReadonlyMap<string, number>;
  /** True while host pressure is above a threshold (section 13). */
  pressureBlocked?: boolean;
  /**
   * Optional daily-limit filter (P9.11): returns the visible wait reason
   * for a candidate job, or null when the job may claim. Held jobs are
   * reported in `waiting` and the next job of another project claims.
   */
  dailyLimitWaitReason?: (job: QueueJobView) => string | null;
}

/**
 * Picks the next claimable job from an in-memory list, applying every
 * section 13 eligibility rule the SQL claim also applies: right pool,
 * queued, due (`not_before` reached), no background job while foreground
 * work waits, and no heavy or background job under pressure. The
 * optional daily-limit filter then holds back jobs of spent projects
 * with a visible reason while other projects run; background work never
 * jumps ahead of due foreground work, even when that foreground job is
 * waiting on its daily limit. Running (leased) jobs are never picked or
 * altered here; pressure never kills work that is already running.
 *
 * @param jobs - Candidate jobs (any state; ineligible ones are skipped).
 * @param options - Pool, clock, debts, pressure state and optional
 *   daily-limit filter.
 * @returns The winning job and the jobs ahead of it held by daily limits.
 */
export function selectNextQueuedJob(
  jobs: readonly QueueJobView[],
  options: SelectNextOptions,
): NextQueuedJobSelection {
  const nowMillis = options.now.getTime();
  const eligible = jobs.filter((job) => {
    if (job.pool !== options.pool || job.state !== 'queued') {
      return false;
    }
    if ((timeMillis(job.notBefore) ?? 0) > nowMillis) {
      return false;
    }
    if (options.pressureBlocked === true && (options.pool === 'heavy' || job.background)) {
      return false;
    }
    return true;
  });
  const hasForeground = eligible.some((job) => !job.background);
  const candidates = hasForeground ? eligible.filter((job) => !job.background) : eligible;
  const ordered = sortQueueJobs(candidates, options.fairShareDebt ?? new Map());
  const waiting: DailyLimitWaitingJob[] = [];
  for (const job of ordered) {
    const reason = options.dailyLimitWaitReason?.(job) ?? null;
    if (reason !== null) {
      waiting.push({ jobId: job.id, projectId: job.projectId, reason });
      continue;
    }
    // The first claimable job wins; held jobs behind it are not listed,
    // because the claim never had to judge them.
    return { job, waiting };
  }
  return { job: undefined, waiting };
}

/**
 * Whether a leased job's lease has run out at `now`. The boundary
 * instant itself counts as expired: a worker renewing at the exact
 * expiry has already lost the race to reclaim.
 *
 * @param job - The job to check; only a leased job with an expiry can expire.
 * @param now - The current time.
 * @returns True when the lease is expired.
 */
export function isLeaseExpired(
  job: Pick<QueueJobView, 'state' | 'leaseExpiresAt'>,
  now: Date,
): boolean {
  if (job.state !== 'leased') {
    return false;
  }
  const expiresAt = timeMillis(job.leaseExpiresAt ?? null);
  return expiresAt !== null && expiresAt <= now.getTime();
}
