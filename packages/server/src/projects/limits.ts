import { sortQueueJobs } from '@cutroom/db';
import type { QueueJobView } from '@cutroom/db';

import type { ProjectRecord } from './store.js';

/**
 * The per-project daily slot limit (`plan/factory.md` section 4a, P9.11):
 * when a project's queue passes its `daily_slot_seconds`, its new work
 * waits with a visible reason instead of crowding the others. These pure
 * helpers are the one definition of that rule; the project service feeds
 * them today's recorded usage, and the scheduler (and the P14 soak
 * harness) feed them usage read from the job queue.
 */

/**
 * The UTC day key (`YYYY-MM-DD`) a daily limit window belongs to. Limits
 * reset at UTC midnight: one shared machine runs many instances, and a
 * local midnight would differ per host while slot accounting must not.
 *
 * @param date - The instant to key.
 * @returns The `YYYY-MM-DD` day key.
 */
export function utcDayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Whether a project has spent its daily slot budget: usage at or past
 * the limit waits (a job that would cross the limit does not start), and
 * a null limit never waits.
 *
 * @param dailySlotSeconds - The project's limit, or null for no limit.
 * @param usedSlotSeconds - Slot-seconds already used today (UTC).
 * @returns True when the project is over its limit.
 */
export function isOverDailyLimit(
  dailySlotSeconds: number | null,
  usedSlotSeconds: number,
): boolean {
  return dailySlotSeconds !== null && usedSlotSeconds >= dailySlotSeconds;
}

/**
 * The visible reason one project's jobs wait, or null when they may run.
 * The Queue page and the soak harness show this line verbatim.
 *
 * @param project - The project to judge (name and limit).
 * @param usedSlotSeconds - Slot-seconds already used today (UTC).
 * @returns The reason line, or null when the project is within its limit.
 */
export function dailyLimitWaitReason(
  project: Pick<ProjectRecord, 'name' | 'dailySlotSeconds'>,
  usedSlotSeconds: number,
): string | null {
  if (!isOverDailyLimit(project.dailySlotSeconds, usedSlotSeconds)) {
    return null;
  }
  return (
    `Project ${project.name} passed its daily limit of ${String(project.dailySlotSeconds)} ` +
    `slot-seconds (used ${String(usedSlotSeconds)} today); its jobs wait until the next UTC day.`
  );
}

/**
 * One job held back only by its project's daily limit.
 */
export interface DailyLimitWaitingJob {
  /** The held job's id. */
  jobId: string;
  /** The project whose limit holds it, or null for a project-less job. */
  projectId: string | null;
  /** Why it waits (see {@link dailyLimitWaitReason}). */
  reason: string;
}

/**
 * The outcome of one daily-limit-aware claim selection.
 */
export interface ClaimableJobSelection {
  /** The next job that may claim, in the frozen queue order. */
  job: QueueJobView | undefined;
  /** Jobs ahead of it (or all, when nothing claims) held by a daily limit. */
  waiting: DailyLimitWaitingJob[];
}

/**
 * Options for {@link selectNextClaimableJob}.
 */
export interface SelectNextClaimableOptions {
  /** Pool to claim from. */
  pool: QueueJobView['pool'];
  /** Current time; only jobs due by now are claimable. */
  now: Date;
  /** Daily limits by project id (name plus limit); absent means no limit. */
  limitsByProject: ReadonlyMap<string, Pick<ProjectRecord, 'name' | 'dailySlotSeconds'>>;
  /** Slot-seconds used today (UTC) by project id. */
  usedSlotSecondsByProject: ReadonlyMap<string, number>;
  /** Fair-share debts by project id; empty means no history. */
  fairShareDebt?: ReadonlyMap<string, number>;
}

/**
 * Picks the next claimable job in one pool under the frozen order
 * (`architecture.md` section 13, via `sortQueueJobs`) with the daily
 * limit applied on top: over-limit projects' jobs are held back with a
 * reason, and the next job of any other project claims instead — the
 * visible-reason admission of factory section 4a, while other projects
 * keep running. Only queued, due jobs of the pool take part; pressure
 * and background exclusions stay the scheduler's claim path.
 *
 * @param jobs - Candidate jobs (any state; ineligible ones are skipped).
 * @param options - Pool, clock, limits and today's usage.
 * @returns The next claimable job, plus every held job with its reason.
 */
export function selectNextClaimableJob(
  jobs: readonly QueueJobView[],
  options: SelectNextClaimableOptions,
): ClaimableJobSelection {
  const nowMillis = options.now.getTime();
  const eligible = jobs.filter(
    (job) =>
      job.pool === options.pool &&
      job.state === 'queued' &&
      (job.notBefore instanceof Date ? job.notBefore.getTime() : Date.parse(job.notBefore)) <=
        nowMillis,
  );
  const ordered = sortQueueJobs(eligible, options.fairShareDebt ?? new Map());
  const waiting: DailyLimitWaitingJob[] = [];
  for (const job of ordered) {
    const limits = job.projectId === null ? undefined : options.limitsByProject.get(job.projectId);
    const used =
      job.projectId === null ? 0 : (options.usedSlotSecondsByProject.get(job.projectId) ?? 0);
    const reason = limits === undefined ? null : dailyLimitWaitReason(limits, used);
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
