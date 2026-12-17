import { sql } from 'kysely';
import type { Kysely, Selectable } from 'kysely';

import { JOB_LEASE_SECONDS } from './order.js';
import type { DatabaseConnection } from './connection.js';
import type { DailyLimitSnapshot, JobPool, ProjectDailySlotLimit } from './order.js';
import type { Database, JobsTable, JsonObject } from '../schema.js';

/**
 * SQL queue primitives (P9.04, `plan/architecture.md` section 13): the
 * atomic claim, lease renewal, completion and cancellation. Only this
 * package holds SQL (section 11); the server scheduler decides when to
 * claim, these functions decide how. Retry and lease-reclaim outcomes
 * live in `retry.ts` beside the pure rules in `order.ts`.
 */

/**
 * One job row as stored (`jobs`), for example a claimed job.
 */
export type JobRow = Selectable<JobsTable>;

/**
 * What a caller enqueues: the required identity plus the optional
 * scheduling facts. Omitted facts take the database defaults from
 * migration 0002 (priority normal, foreground, due now).
 */
export interface EnqueueJobInput {
  id: string;
  pool: JobPool;
  kind: string;
  editId?: string | null;
  projectId?: string | null;
  /** Priority rank 0 (low) to 3 (urgent); the project priority by default. */
  priority?: number;
  deadline?: Date | null;
  background?: boolean;
  payload?: JsonObject;
  notBefore?: Date;
  etaSeconds?: number | null;
}

/**
 * Inserts one `queued` job.
 *
 * @param database - The database connection.
 * @param input - The job to enqueue.
 * @returns The stored row, when the driver returns it.
 */
export async function enqueueJob(
  database: DatabaseConnection,
  input: EnqueueJobInput,
): Promise<JobRow | undefined> {
  return await database
    .insertInto('jobs')
    .values({
      id: input.id,
      pool: input.pool,
      kind: input.kind,
      edit_id: input.editId ?? null,
      project_id: input.projectId ?? null,
      ...(input.priority !== undefined ? { priority: input.priority } : {}),
      deadline: input.deadline ?? null,
      background: input.background ?? false,
      // `pg` writes a JS array as a Postgres array, not JSON (schema.ts),
      // so jsonb values travel as JSON strings.
      payload: JSON.stringify(input.payload ?? {}),
      ...(input.notBefore !== undefined ? { not_before: input.notBefore } : {}),
      eta_seconds: input.etaSeconds ?? null,
    })
    .returningAll()
    .executeTakeFirst();
}

/**
 * Options for one claim attempt.
 */
export interface ClaimOptions {
  pool: JobPool;
  /** Stable worker name recorded as `lease_owner`. */
  owner: string;
  /** Clock override for tests and simulations; defaults to now. */
  now?: Date;
  /** Lease length in seconds; defaults to {@link JOB_LEASE_SECONDS}. */
  leaseSeconds?: number;
  /**
   * When true, background jobs are not claimable at all. The scheduler
   * sets this while host pressure is above threshold (section 13); the
   * ordinary "no background while foreground waits" rule always applies.
   */
  excludeBackground?: boolean;
  /**
   * The pool's slot count. When set, the claim refuses (returns null)
   * once this many jobs in the pool hold a live lease, counted under a
   * per-pool advisory lock so concurrent workers can never exceed it.
   */
  maxActiveSlots?: number;
  /**
   * Project ids whose daily slot limit is spent today (UTC). The claim
   * skips their queued jobs, so another project's work can claim; the
   * scheduler computes this list from today's usage before claiming.
   */
  blockedProjectIds?: readonly string[];
}

/**
 * Claims the next job in a pool in one atomic statement: the winning
 * row is picked with `LIMIT 1 FOR UPDATE SKIP LOCKED` (PostgreSQL
 * places the locking clause after `LIMIT`, so only the ordered winner
 * is locked and locked winners are skipped; two workers can never
 * take the same job), ordered by the frozen order of section 13, then
 * marked `leased` with its expiry in the same update.
 *
 * Fair-share debt in SQL is the project's slot-seconds in this pool
 * over the last hour from `runs`; equal shares among active projects
 * make the shared factor irrelevant to the ordering (see
 * `computeFairShareDebts` in `order.ts`).
 *
 * With `maxActiveSlots` set, the count and the claim run in one
 * transaction holding `pg_advisory_xact_lock(hashtext(pool))`: claims in
 * the same pool queue behind the lock, and each re-counts the live
 * leases after the previous claim committed, so the pool never holds
 * more than its slots across every worker and server process.
 *
 * @param database - The database connection.
 * @param options - Pool, owner, clock, pressure exclusion and slot cap.
 * @returns The leased job, or null when nothing may be claimed now
 *   (including when the pool's live leases already fill its slots).
 */
export async function claimNextJob(
  database: DatabaseConnection,
  options: ClaimOptions,
): Promise<JobRow | null> {
  const now = options.now ?? new Date();
  const maxActiveSlots = options.maxActiveSlots;
  if (maxActiveSlots === undefined) {
    return await claimStatement(database, options, now);
  }
  return await database.transaction().execute(async (transaction) => {
    // The lock is released at commit or rollback, so a crashed claim
    // never strands the pool.
    await sql`select pg_advisory_xact_lock(hashtext(${options.pool}::text))`.execute(transaction);
    const counted = await sql<{ active: number | string | bigint }>`
      select count(*) as active
      from jobs
      where pool = ${options.pool}
        and state = 'leased'
        and lease_expires_at > ${now}::timestamptz
    `.execute(transaction);
    // `pg` returns count(*) (a bigint) as a string.
    const activeLeases = Number(counted.rows[0]?.active ?? 0);
    if (activeLeases >= maxActiveSlots) {
      return null;
    }
    return await claimStatement(transaction, options, now);
  });
}

/**
 * Runs the single atomic claim statement of {@link claimNextJob} on a
 * connection or an open transaction.
 *
 * @param executor - The connection or transaction to run on.
 * @param options - Pool, owner, lease length and pressure exclusion.
 * @param now - The claim instant.
 * @returns The leased job, or null when nothing may be claimed now.
 */
async function claimStatement(
  executor: Kysely<Database>,
  options: ClaimOptions,
  now: Date,
): Promise<JobRow | null> {
  const leaseExpiresAt = new Date(
    now.getTime() + (options.leaseSeconds ?? JOB_LEASE_SECONDS) * 1000,
  );
  const backgroundGuard =
    options.excludeBackground === true ? sql`and cand.background = false` : sql``;
  // Jobs of projects that spent today's slot limit wait in place; the
  // predicate is in the same atomic claim so another project's job wins
  // the lock without a second round trip.
  const blockedProjectIds = options.blockedProjectIds ?? [];
  const dailyLimitGuard =
    blockedProjectIds.length === 0
      ? sql``
      : sql`and (cand.project_id is null or cand.project_id::text not in (${sql.join(
          blockedProjectIds.map((projectId) => sql`${projectId}`),
          sql`,`,
        )}))`;
  // The `::timestamptz` casts matter: an untyped parameter next to an
  // interval is inferred as an interval, and the comparison then fails
  // with "operator does not exist: timestamptz >= interval" (live suite).
  const result = await sql<JobRow>`
    update jobs as j
    set state = 'leased',
        lease_owner = ${options.owner},
        lease_expires_at = ${leaseExpiresAt}
    where j.id = (
      select cand.id
      from jobs as cand
      where cand.pool = ${options.pool}
        and cand.state = 'queued'
        and cand.not_before <= ${now}
        ${backgroundGuard}
        ${dailyLimitGuard}
        and (
          not cand.background
          or not exists (
            select 1 from jobs as other
            where other.pool = ${options.pool}
              and other.state = 'queued'
              and other.not_before <= ${now}
              and other.background = false
          )
        )
      order by
        cand.background asc,
        cand.priority desc,
        cand.deadline asc nulls last,
        coalesce((
          select sum(extract(epoch from (coalesce(r.ended_at, ${now}) - r.started_at)))
          from runs as r
          join jobs as done_job on done_job.id = r.job_id
          where done_job.pool = cand.pool
            and done_job.project_id = cand.project_id
            and r.started_at >= ${now}::timestamptz - interval '1 hour'
        ), 0) asc,
        cand.created_at asc,
        cand.id asc
      limit 1 for update skip locked
    )
    returning j.id, j.pool, j.kind, j.edit_id, j.project_id, j.priority,
              j.deadline, j.background, j.payload, j.state, j.attempts,
              j.lease_owner, j.lease_expires_at, j.not_before,
              j.eta_seconds, j.created_at
  `.execute(executor);
  return result.rows[0] ?? null;
}

/**
 * Renews a lease before it expires (workers renew every
 * {@link JOB_LEASE_RENEW_SECONDS}). Only the owning worker, and only
 * while the lease is still live, may renew: a false result means the
 * job was reclaimed or cancelled and the worker must stop.
 *
 * @param database - The database connection.
 * @param jobId - The leased job.
 * @param owner - The claiming worker.
 * @param options - Clock and lease length overrides.
 * @returns True when the lease was extended.
 */
export async function renewLease(
  database: DatabaseConnection,
  jobId: string,
  owner: string,
  options: { now?: Date; leaseSeconds?: number } = {},
): Promise<boolean> {
  const now = options.now ?? new Date();
  const leaseExpiresAt = new Date(
    now.getTime() + (options.leaseSeconds ?? JOB_LEASE_SECONDS) * 1000,
  );
  const result = await database
    .updateTable('jobs')
    .set({ lease_expires_at: leaseExpiresAt })
    .where('id', '=', jobId)
    .where('state', '=', 'leased')
    .where('lease_owner', '=', owner)
    .where('lease_expires_at', '>', now)
    .executeTakeFirst();
  return result.numUpdatedRows > 0n;
}

/**
 * Marks a leased job `done` and clears its lease. Only the owner can
 * complete it; a false result means the lease was lost.
 *
 * @param database - The database connection.
 * @param jobId - The leased job.
 * @param owner - The claiming worker.
 * @returns True when the job was completed.
 */
export async function completeJob(
  database: DatabaseConnection,
  jobId: string,
  owner: string,
): Promise<boolean> {
  const result = await database
    .updateTable('jobs')
    .set({ state: 'done', lease_owner: null, lease_expires_at: null })
    .where('id', '=', jobId)
    .where('state', '=', 'leased')
    .where('lease_owner', '=', owner)
    .executeTakeFirst();
  return result.numUpdatedRows > 0n;
}

/**
 * Cancels a queued or leased job and signals listeners through the
 * database event channel (`pg_notify` on `cutwright.jobs`), which the
 * event stream (P9.08) fans out to clients; the running worker also
 * learns of it when its next lease renewal fails. A job that already
 * reached a final state is left untouched.
 *
 * @param database - The database connection.
 * @param jobId - The job to cancel.
 * @returns True when this call cancelled the job.
 */
export async function cancelJob(database: DatabaseConnection, jobId: string): Promise<boolean> {
  return await database.transaction().execute(async (trx) => {
    const cancelled = await trx
      .updateTable('jobs')
      .set({ state: 'cancelled', lease_owner: null, lease_expires_at: null })
      .where('id', '=', jobId)
      .where('state', 'in', ['queued', 'leased'])
      .returning('id')
      .executeTakeFirst();
    if (cancelled === undefined) {
      return false;
    }
    // Notify inside the same transaction so listeners only ever hear
    // about cancellations that committed.
    await sql`select pg_notify('cutwright.jobs', ${JSON.stringify({ type: 'job.cancelled', jobId })})`.execute(
      trx,
    );
    return true;
  });
}

/**
 * Lists a pool's queued jobs, oldest first, for queue display and ETA
 * refreshes. Scheduling order is `order.ts`'s job, not this listing's.
 *
 * @param database - The database connection.
 * @param pool - The pool to list.
 * @returns The queued rows.
 */
export async function listQueuedJobs(
  database: DatabaseConnection,
  pool: JobPool,
): Promise<JobRow[]> {
  return await database
    .selectFrom('jobs')
    .selectAll()
    .where('pool', '=', pool)
    .where('state', '=', 'queued')
    .orderBy('created_at', 'asc')
    .execute();
}

/**
 * Stores the scheduler's ETA estimate on a queued job.
 *
 * @param database - The database connection.
 * @param jobId - The queued job.
 * @param etaSeconds - Estimated seconds until the job can start.
 * @returns True when the job exists and was updated.
 */
export async function setJobEtaSeconds(
  database: DatabaseConnection,
  jobId: string,
  etaSeconds: number,
): Promise<boolean> {
  const result = await database
    .updateTable('jobs')
    .set({ eta_seconds: etaSeconds })
    .where('id', '=', jobId)
    .executeTakeFirst();
  return result.numUpdatedRows > 0n;
}

/**
 * Reads the daily-limit snapshot for the claim path (P9.11): every
 * project's `daily_slot_seconds` and the slot-seconds its runs used
 * during the current UTC day. Open runs count up to `now`, and a run
 * that started before midnight counts only its part after midnight.
 * Today's usage lives in `runs`; no separate daily-usage table exists.
 *
 * @param database - The database connection.
 * @param now - The claim instant; its UTC day bounds the usage window.
 * @returns Limits and used slot-seconds keyed by project id.
 */
export async function readDailyLimitSnapshot(
  database: DatabaseConnection,
  now: Date,
): Promise<DailyLimitSnapshot> {
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const [projects, usage] = await Promise.all([
    database.selectFrom('projects').select(['id', 'name', 'daily_slot_seconds']).execute(),
    sql<{ project_id: string; slot_seconds: number | string }>`
      select j.project_id as project_id,
             coalesce(sum(extract(epoch from (
               least(coalesce(r.ended_at, ${now}::timestamptz), ${now}::timestamptz)
               - greatest(r.started_at, ${dayStart}::timestamptz)
             ))), 0) as slot_seconds
      from runs as r
      join jobs as j on j.id = r.job_id
      where j.project_id is not null
        and r.started_at < ${now}::timestamptz
        and coalesce(r.ended_at, ${now}::timestamptz) > ${dayStart}::timestamptz
      group by j.project_id
    `.execute(database),
  ]);
  const limitsByProject = new Map<string, ProjectDailySlotLimit>();
  for (const project of projects) {
    limitsByProject.set(project.id, {
      name: project.name,
      dailySlotSeconds: project.daily_slot_seconds,
    });
  }
  const usedSlotSecondsByProject = new Map<string, number>();
  for (const row of usage.rows) {
    usedSlotSecondsByProject.set(row.project_id, Number(row.slot_seconds));
  }
  return { limitsByProject, usedSlotSecondsByProject };
}

/**
 * Reads each project's slot-seconds in a pool over a trailing window,
 * from run records (`runs` joined to their jobs). Running jobs count
 * from their start until now, finished jobs until they ended.
 *
 * @param database - The database connection.
 * @param options - Pool, clock and window length in seconds.
 * @returns Slot-seconds per project id (projects with no runs are absent).
 */
export async function projectSlotSeconds(
  database: DatabaseConnection,
  options: { pool: JobPool; now?: Date; windowSeconds?: number },
): Promise<Map<string, number>> {
  const now = options.now ?? new Date();
  const windowSeconds = options.windowSeconds ?? 3600;
  const result = await sql<{ project_id: string; slot_seconds: number | string }>`
    select j.project_id as project_id,
           coalesce(sum(extract(epoch from (coalesce(r.ended_at, ${now}) - r.started_at))), 0) as slot_seconds
    from runs as r
    join jobs as j on j.id = r.job_id
    where j.pool = ${options.pool}
      and j.project_id is not null
      and r.started_at >= ${now}::timestamptz - (${windowSeconds} * interval '1 second')
    group by j.project_id
  `.execute(database);
  const slotSeconds = new Map<string, number>();
  for (const row of result.rows) {
    slotSeconds.set(row.project_id, Number(row.slot_seconds));
  }
  return slotSeconds;
}
