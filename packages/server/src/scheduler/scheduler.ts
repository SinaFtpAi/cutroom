import {
  cancelJob as dbCancelJob,
  claimNextJob as dbClaimNextJob,
  completeJob as dbCompleteJob,
  computeFairShareDebts,
  failJob as dbFailJob,
  listQueuedJobs,
  projectSlotSeconds,
  reclaimExpiredLeases as dbReclaimExpiredLeases,
  renewLease as dbRenewLease,
  setJobEtaSeconds,
  sortQueueJobs,
} from '@cutwright/db';
import type {
  DatabaseConnection,
  FailJobResult,
  JobPool,
  JobRow,
  QueueJobView,
  ReclaimResult,
} from '@cutwright/db';

import { isOverDailyLimit } from '../projects/limits.js';
import { computeQueueEtas } from './eta.js';
import { PressureGate } from './pressure.js';
import { throwSchedulerConfigError } from './slots.js';
import type { SchedulerDailyLimits } from './daily-limits.js';

/**
 * The scheduler (P9.04, `plan/architecture.md` section 13): the one
 * place that decides what runs next. It reclaims expired leases,
 * refreshes host pressure, and delegates the atomic claim to
 * `@cutwright/db`; workers (P9.05) only ever ask it for work, renewals
 * and outcomes. Fairness, pressure and ETA rules live in `order.ts`
 * (db), `pressure.ts`, `slots.ts` and `eta.ts` beside this glue.
 */

/**
 * An event the scheduler emits for the event stream (P9.08) to fan
 * out. Cancellation also travels on the database channel (`cancelJob`
 * in `@cutwright/db` notifies); this return value is the typed shape the
 * stream publishes to clients.
 */
export interface SchedulerEvent {
  type: 'job.cancelled';
  jobId: string;
  pool: JobPool;
  kind: string;
}

/**
 * Scheduler construction: the connection, the pool sizes, and the
 * pressure gate and clock (injectable for tests and simulations).
 */
export interface SchedulerOptions {
  database: DatabaseConnection;
  /** Slots per pool; validated positive, defaults to 1 per pool. */
  slotsByPool?: Partial<Record<JobPool, number>>;
  /** Pressure gate; a fresh one reading `/proc` by default. */
  pressureGate?: PressureGate;
  /** Clock; the real clock by default. */
  now?: () => Date;
  /**
   * Daily slot-limit source (P9.11): every claim skips projects whose
   * limit is spent today, and a finished attempt records its slot time.
   * Without it no daily limit is applied (tests and simulations).
   */
  dailyLimits?: SchedulerDailyLimits;
}

/** One claimed lease's start time and project, for usage accounting. */
interface LeaseStart {
  /** Worker holding the lease, so a stale owner never records usage. */
  owner: string;
  /** The job's project, or null when it has none. */
  projectId: string | null;
  /** Claim instant in epoch milliseconds. */
  startedAtMs: number;
}

const ALL_POOLS: JobPool[] = ['heavy', 'render', 'light', 'agent'];

/**
 * Maps a stored job row onto the pure ordering view.
 *
 * @param row - The stored row.
 * @returns The ordering view of the same job.
 */
function toQueueJobView(row: JobRow): QueueJobView {
  return {
    id: row.id,
    pool: row.pool,
    kind: row.kind,
    state: row.state,
    background: row.background,
    priority: row.priority,
    deadline: row.deadline,
    projectId: row.project_id,
    notBefore: row.not_before,
    createdAt: row.created_at,
    leaseExpiresAt: row.lease_expires_at,
  };
}

/**
 * The pool scheduler and claim authority. One instance per server
 * process; workers in every pool claim through it so pressure,
 * reclaim and fairness decisions stay in one place.
 */
export class Scheduler {
  readonly #database: DatabaseConnection;
  readonly #slotsByPool: Record<JobPool, number>;
  readonly #pressureGate: PressureGate;
  readonly #now: () => Date;
  readonly #dailyLimits: SchedulerDailyLimits | undefined;
  /** Start time and project per claimed job, keyed by job id. */
  readonly #leaseStarts = new Map<string, LeaseStart>();

  /**
   * @param options - Connection, slots, pressure gate, clock and daily limits.
   * @throws {Error} With CR-E9602 in the message for a non-positive slot count.
   */
  constructor(options: SchedulerOptions) {
    const slotsByPool = {} as Record<JobPool, number>;
    for (const pool of ALL_POOLS) {
      const configured = options.slotsByPool?.[pool] ?? 1;
      if (!Number.isInteger(configured) || configured < 1) {
        throwSchedulerConfigError(
          `pools.${pool}.slots must be a positive whole number, got ${String(configured)}.`,
        );
      }
      slotsByPool[pool] = configured;
    }
    this.#database = options.database;
    this.#slotsByPool = slotsByPool;
    this.#pressureGate = options.pressureGate ?? new PressureGate();
    this.#now = options.now ?? (() => new Date());
    this.#dailyLimits = options.dailyLimits;
  }

  /**
   * The slot count for one pool.
   *
   * @param pool - The pool.
   * @returns Its slots.
   */
  slotsFor(pool: JobPool): number {
    return this.#slotsByPool[pool];
  }

  /**
   * Why claims are paused right now (host pressure), for the Queue page.
   *
   * @returns The reason line, or null when claims flow.
   */
  blockedReason(): string | null {
    return this.#pressureGate.blockedReason;
  }

  /**
   * Reclaims expired leases, refreshes pressure, then claims the next
   * job in `pool` for `owner`. Under pressure no heavy or background
   * job is claimed (running jobs are untouched and finish normally).
   * The claim enforces the pool's slots across every worker: once that
   * many jobs hold a live lease, it returns null. With a daily-limit
   * source, projects whose limit is spent today wait in place with
   * their reason while another project's job claims; the same predicate
   * runs inside the claim SQL so the rule also holds under races.
   *
   * @param pool - The pool to claim from.
   * @param owner - The worker's stable name, recorded as lease owner.
   * @returns The leased job, or null when nothing may be claimed now.
   */
  async claimNext(pool: JobPool, owner: string): Promise<JobRow | null> {
    const now = this.#now();
    // Pressure first: a paused heavy pool does no database work at all.
    await this.#pressureGate.refresh();
    const pressureBlocked = this.#pressureGate.blockedReason !== null;
    if (pressureBlocked && pool === 'heavy') {
      return null;
    }
    await dbReclaimExpiredLeases(this.#database, { now });
    let blockedProjectIds: string[] | undefined;
    if (this.#dailyLimits !== undefined) {
      const snapshot = await this.#dailyLimits.dailyLimitSnapshot(now);
      blockedProjectIds = [];
      for (const [projectId, limit] of snapshot.limitsByProject) {
        const usedSeconds = snapshot.usedSlotSecondsByProject.get(projectId) ?? 0;
        if (isOverDailyLimit(limit.dailySlotSeconds, usedSeconds)) {
          blockedProjectIds.push(projectId);
        }
      }
      blockedProjectIds.sort();
    }
    const claimed = await dbClaimNextJob(this.#database, {
      pool,
      owner,
      now,
      // Under pressure background work pauses in every pool; the claim
      // SQL additionally never takes background work while foreground
      // work waits.
      excludeBackground: pressureBlocked,
      // The slot cap is checked inside the claim transaction, so two
      // workers racing for the last slot cannot both win it.
      maxActiveSlots: this.#slotsByPool[pool],
      ...(blockedProjectIds !== undefined ? { blockedProjectIds } : {}),
    });
    if (claimed !== null) {
      this.#leaseStarts.set(claimed.id, {
        owner,
        projectId: claimed.project_id,
        startedAtMs: now.getTime(),
      });
    }
    return claimed;
  }

  /**
   * Renews a job's lease (workers renew every 20s of the 60s lease).
   *
   * @param jobId - The leased job.
   * @param owner - The claiming worker.
   * @returns True when the lease was extended; false when it was lost.
   */
  async renewLease(jobId: string, owner: string): Promise<boolean> {
    return await dbRenewLease(this.#database, jobId, owner, { now: this.#now() });
  }

  /**
   * Marks a job done, clears its lease and records the attempt's
   * slot-seconds with the daily-limit source when wired.
   *
   * @param jobId - The leased job.
   * @param owner - The claiming worker.
   * @returns True when the job was completed.
   */
  async completeJob(jobId: string, owner: string): Promise<boolean> {
    const completed = await dbCompleteJob(this.#database, jobId, owner);
    if (completed) {
      await this.#recordSlotUsage(jobId, owner);
    } else {
      this.#forgetLeaseIfOwned(jobId, owner);
    }
    return completed;
  }

  /**
   * Reports the owning worker's failure: the job backs off and retries,
   * or fails with a grouped issue event on its third failure. A retry
   * or final failure records its attempt's slot-seconds when a
   * daily-limit source is wired.
   *
   * @param jobId - The leased job.
   * @param owner - The claiming worker.
   * @param reason - Why the try failed.
   * @returns The retry, failed or not-owned outcome.
   */
  async failJob(jobId: string, owner: string, reason?: string): Promise<FailJobResult> {
    const result = await dbFailJob(this.#database, jobId, owner, {
      now: this.#now(),
      ...(reason !== undefined ? { reason } : {}),
    });
    if (result.outcome === 'not-owned') {
      this.#forgetLeaseIfOwned(jobId, owner);
    } else {
      await this.#recordSlotUsage(jobId, owner);
    }
    return result;
  }

  /**
   * Records one settled attempt's slot-seconds, using the lease start
   * this scheduler stored when it claimed the job. A different owner
   * (the lease was reclaimed and claimed elsewhere) never records the
   * old attempt under its own time.
   *
   * @param jobId - The settled job.
   * @param owner - The worker that claimed it.
   */
  async #recordSlotUsage(jobId: string, owner: string): Promise<void> {
    const lease = this.#leaseStarts.get(jobId);
    if (lease === undefined) {
      return;
    }
    if (lease.owner !== owner) {
      return;
    }
    this.#leaseStarts.delete(jobId);
    if (lease.projectId === null || this.#dailyLimits === undefined) {
      return;
    }
    const elapsedMs = this.#now().getTime() - lease.startedAtMs;
    await this.#dailyLimits.recordSlotUsage(lease.projectId, Math.max(0, elapsedMs) / 1000);
  }

  /**
   * Drops a tracked lease start when a settlement reports the lease or
   * job is no longer this owner's.
   *
   * @param jobId - The job in question.
   * @param owner - The owner whose start may be cleared.
   */
  #forgetLeaseIfOwned(jobId: string, owner: string): void {
    if (this.#leaseStarts.get(jobId)?.owner === owner) {
      this.#leaseStarts.delete(jobId);
    }
  }

  /**
   * Cancels a queued or leased job. The worker holding its lease learns
   * through its next failed renewal; clients learn through the
   * returned event (and the database notification from `@cutwright/db`).
   *
   * @param jobId - The job to cancel.
   * @returns Whether it was cancelled now, and the stream event if so.
   */
  async cancelJob(jobId: string): Promise<{ cancelled: boolean; event: SchedulerEvent | null }> {
    const cancelled = await dbCancelJob(this.#database, jobId);
    if (!cancelled) {
      return { cancelled: false, event: null };
    }
    return {
      cancelled: true,
      event: await this.#cancellationEvent(jobId),
    };
  }

  /**
   * Builds the cancellation stream event, reading the job's pool and
   * kind back (the row survives cancellation).
   *
   * @param jobId - The cancelled job.
   * @returns The event.
   */
  async #cancellationEvent(jobId: string): Promise<SchedulerEvent> {
    const row = await this.#database
      .selectFrom('jobs')
      .select(['id', 'pool', 'kind'])
      .where('id', '=', jobId)
      .executeTakeFirst();
    return {
      type: 'job.cancelled',
      jobId,
      pool: row?.pool ?? 'light',
      kind: row?.kind ?? 'unknown',
    };
  }

  /**
   * Runs one expired-lease reclaim sweep (also run inside every claim).
   *
   * @returns The requeued and finally-failed job ids.
   */
  async reclaimExpiredLeases(): Promise<ReclaimResult> {
    const result = await dbReclaimExpiredLeases(this.#database, { now: this.#now() });
    for (const jobId of [...result.requeuedJobIds, ...result.failedJobIds]) {
      this.#leaseStarts.delete(jobId);
    }
    return result;
  }

  /**
   * Recomputes every queued job's ETA in a pool and stores it: jobs are
   * ordered by the frozen order with current fair-share debts, then
   * each job's ETA is the estimates ahead of it divided by the slots.
   *
   * @param pool - The pool to refresh.
   * @param estimateForJob - Run-time estimate in seconds per queued job.
   * @returns The computed ETA per job id.
   */
  async refreshEtas(
    pool: JobPool,
    estimateForJob: (job: JobRow) => number,
  ): Promise<Map<string, number>> {
    const now = this.#now();
    const [queuedRows, slotSeconds] = await Promise.all([
      listQueuedJobs(this.#database, pool),
      projectSlotSeconds(this.#database, { pool, now }),
    ]);
    const activeProjectIds = new Set<string>();
    for (const row of queuedRows) {
      if (row.project_id !== null) {
        activeProjectIds.add(row.project_id);
      }
    }
    const debts = computeFairShareDebts(slotSeconds, activeProjectIds);
    const orderedViews = sortQueueJobs(
      queuedRows.map((row) => toQueueJobView(row)),
      debts,
    );
    const rowById = new Map(queuedRows.map((row) => [row.id, row]));
    const orderedRows = orderedViews.flatMap((view) => {
      const row = rowById.get(view.id);
      return row === undefined ? [] : [row];
    });
    const etas = computeQueueEtas(orderedRows, this.#slotsByPool[pool], estimateForJob);
    await Promise.all(
      [...etas.entries()].map(async ([jobId, etaSeconds]) =>
        setJobEtaSeconds(this.#database, jobId, etaSeconds),
      ),
    );
    return etas;
  }
}
