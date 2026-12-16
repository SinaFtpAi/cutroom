import { randomUUID } from 'node:crypto';

import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely';
import type {
  CompiledQuery,
  DatabaseConnection as DriverConnection,
  Driver,
  QueryResult,
} from 'kysely';
import { describe, expect, it } from 'vitest';

import {
  cancelJob,
  claimNextJob,
  completeJob,
  enqueueJob,
  failJob,
  listQueuedJobs,
  projectSlotSeconds,
  readDailyLimitSnapshot,
  reclaimExpiredLeases,
  renewLease,
  setJobEtaSeconds,
} from '../src/index.js';
import type { Database } from '../src/index.js';

/**
 * SQL-shape tests for the queue primitives (P9.04, section 13). They run
 * against Kysely's DummyDriver, which compiles queries and records them
 * through the log hook but returns no rows: this pins the claim's
 * `FOR UPDATE SKIP LOCKED` and order clause without a database, while
 * `queue-live.test.ts` proves the behaviour on real PostgreSQL.
 */
interface CapturedQuery {
  sql: string;
  parameters: unknown[];
}

/**
 * Builds a database that captures every compiled query.
 *
 * @returns The dummy database and the captured queries, oldest first.
 */
function dummyDatabase(): { database: Kysely<Database>; queries: CapturedQuery[] } {
  const queries: CapturedQuery[] = [];
  const database = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
    log: (event) => {
      if (event.level === 'query') {
        queries.push({ sql: event.query.sql, parameters: [...event.query.parameters] });
      }
    },
  });
  return { database, queries };
}

/**
 * Joins captured queries into one searchable string.
 *
 * @param queries - Captured queries.
 * @returns Their SQL joined with newlines.
 */
function allSql(queries: CapturedQuery[]): string {
  return queries.map((query) => query.sql).join('\n');
}

describe('claimNextJob SQL (section 13)', () => {
  it('claims one queued, due job with SKIP LOCKED in the frozen order', async () => {
    const { database, queries } = dummyDatabase();
    const claimed = await claimNextJob(database, { pool: 'heavy', owner: 'worker-1' });
    expect(claimed).toBeNull();
    const sql = allSql(queries);
    const normalised = sql.replace(/\s+/gu, ' ').toLowerCase();
    expect(sql).toContain("state = 'queued'");
    expect(sql).toContain('not_before');
    expect(sql).toContain("state = 'leased'");
    expect(sql).toContain('least_expires_at'.replace('least', 'lease'));
    expect(queries.flatMap((query) => query.parameters)).toContain('heavy');
    expect(queries.flatMap((query) => query.parameters)).toContain('worker-1');
    // A background job loses to any waiting non-background job in the pool.
    expect(sql).toMatch(/not exists/i);

    // The full frozen order of section 13, in sequence: background,
    // priority, deadline, the fair-share slot-seconds expression over
    // the last hour, then age, with the job id as the final tiebreak.
    // A substring check per term cannot catch a swapped clause, so
    // pin the index order of every term instead.
    const orderTerms = [
      'order by',
      'cand.background asc',
      'cand.priority desc',
      'cand.deadline asc nulls last',
      'coalesce(( select sum(extract(epoch from (coalesce(r.ended_at,',
      ') - r.started_at)))',
      'from runs as r',
      'join jobs as done_job on done_job.id = r.job_id',
      'where done_job.pool = cand.pool',
      'done_job.project_id = cand.project_id',
      'r.started_at >=',
      "- interval '1 hour'",
      '), 0) asc',
      'cand.created_at asc',
      'cand.id asc',
      // PostgreSQL places the locking clause after LIMIT: only the
      // ordered winner is locked, and a locked winner is skipped.
      'limit 1 for update skip locked',
    ];
    let previousIndex = -1;
    for (const term of orderTerms) {
      const index = normalised.indexOf(term);
      expect(index, term).toBeGreaterThan(previousIndex);
      previousIndex = index;
    }
    expect(normalised).not.toContain('for update skip locked limit 1');
  });

  it('excludes background jobs when the scheduler asks it to (pressure)', async () => {
    const { database, queries } = dummyDatabase();
    await claimNextJob(database, { pool: 'light', owner: 'worker-1', excludeBackground: true });
    expect(allSql(queries)).toMatch(/background\s*=\s*false/i);
  });

  it('skips projects whose daily slot limit is spent in the same claim predicate', async () => {
    const { database, queries } = dummyDatabase();
    await claimNextJob(database, {
      pool: 'render',
      owner: 'worker-1',
      blockedProjectIds: ['project-over', 'project-second'],
    });
    const sql = allSql(queries).replace(/\s+/gu, ' ').toLowerCase();
    expect(sql).toContain('cand.project_id is null');
    expect(sql).toContain('cand.project_id::text not in');
    const parameters = queries.flatMap((query) => query.parameters);
    expect(parameters).toContain('project-over');
    expect(parameters).toContain('project-second');
  });

  it('reads project daily limits and today usage from projects and runs', async () => {
    const { database, queries } = dummyDatabase();
    const now = new Date('2026-12-14T09:30:00.000Z');
    const snapshot = await readDailyLimitSnapshot(database, now);
    expect(snapshot.limitsByProject).toEqual(new Map());
    expect(snapshot.usedSlotSecondsByProject).toEqual(new Map());
    const sql = allSql(queries).replace(/\s+/gu, ' ').toLowerCase();
    expect(sql).toContain('from "projects"');
    expect(sql).toContain('daily_slot_seconds');
    expect(sql).toContain('from runs as r');
    expect(sql).toContain('join jobs as j');
    expect(sql).toContain('group by j.project_id');
    const parameters = queries
      .flatMap((query) => query.parameters)
      .map((value) => (value instanceof Date ? value.toISOString() : String(value)));
    expect(parameters).toContain(now.toISOString());
    expect(parameters).toContain('2026-12-14T00:00:00.000Z');
  });
});

/**
 * A one-pool stand-in for PostgreSQL behind the claim: it counts live
 * leases, leases one queued job per claim statement, and holds the
 * per-pool advisory lock from `pg_advisory_xact_lock` until the
 * transaction ends, as PostgreSQL does. Claims on different connections
 * therefore interleave exactly where real ones could.
 */
class SlotPoolDriver implements Driver {
  /** Jobs still queued in the pool. */
  queued: number;
  /** Jobs holding a live lease in the pool. */
  leased: number;
  /** Transaction events and statement kinds, oldest first. */
  readonly events: string[] = [];
  /** Connection holding the advisory lock, if any. */
  #lockHolder: DriverConnection | undefined;
  /** Waiters for the advisory lock, in arrival order. */
  readonly #lockWaiters: (() => void)[] = [];

  /**
   * @param queued - Queued jobs at the start.
   * @param leased - Live leases at the start.
   */
  constructor(queued: number, leased: number) {
    this.queued = queued;
    this.leased = leased;
  }

  init(): Promise<void> {
    return Promise.resolve();
  }

  acquireConnection(): Promise<DriverConnection> {
    const connection: DriverConnection = {
      executeQuery: <R>(query: CompiledQuery): Promise<QueryResult<R>> =>
        this.#execute(connection, query) as Promise<QueryResult<R>>,
      streamQuery: () => {
        throw new Error('streaming is not used by the claim');
      },
    };
    return Promise.resolve(connection);
  }

  beginTransaction(): Promise<void> {
    this.events.push('begin');
    return Promise.resolve();
  }

  commitTransaction(connection: DriverConnection): Promise<void> {
    this.events.push('commit');
    this.#releaseLock(connection);
    return Promise.resolve();
  }

  rollbackTransaction(connection: DriverConnection): Promise<void> {
    this.events.push('rollback');
    this.#releaseLock(connection);
    return Promise.resolve();
  }

  releaseConnection(): Promise<void> {
    return Promise.resolve();
  }

  destroy(): Promise<void> {
    return Promise.resolve();
  }

  /**
   * Plays one compiled statement against the pool state.
   *
   * @param connection - Connection the statement runs on.
   * @param query - The compiled statement.
   * @returns Its rows.
   */
  async #execute(
    connection: DriverConnection,
    query: CompiledQuery,
  ): Promise<QueryResult<unknown>> {
    const text = query.sql.replace(/\s+/gu, ' ').trim().toLowerCase();
    if (text.includes('pg_advisory_xact_lock')) {
      this.events.push('lock');
      while (this.#lockHolder !== undefined && this.#lockHolder !== connection) {
        await new Promise<void>((resolve) => this.#lockWaiters.push(resolve));
      }
      this.#lockHolder = connection;
      return { rows: [] };
    }
    if (text.includes('count(*) as active')) {
      this.events.push('count');
      // A turn of the event loop between the read and the claim, where
      // an unlocked concurrent claim would slip in.
      await new Promise((resolve) => setTimeout(resolve, 1));
      return { rows: [{ active: String(this.leased) }] };
    }
    if (text.startsWith('update jobs as j')) {
      this.events.push('claim');
      if (this.queued === 0) {
        return { rows: [] };
      }
      this.queued -= 1;
      this.leased += 1;
      return { rows: [{ id: `job-${String(this.leased)}`, state: 'leased' }] };
    }
    throw new Error(`unexpected statement: ${text}`);
  }

  /**
   * Releases the advisory lock when this connection holds it.
   *
   * @param connection - The connection ending its transaction.
   */
  #releaseLock(connection: DriverConnection): void {
    if (this.#lockHolder === connection) {
      this.#lockHolder = undefined;
      this.#lockWaiters.shift()?.();
    }
  }
}

/**
 * Builds a database over a {@link SlotPoolDriver}, capturing compiled SQL.
 *
 * @param driver - The pool stand-in.
 * @returns The database and the captured queries.
 */
function slotPoolDatabase(driver: SlotPoolDriver): {
  database: Kysely<Database>;
  queries: CapturedQuery[];
} {
  const queries: CapturedQuery[] = [];
  const database = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
    log: (event) => {
      if (event.level === 'query') {
        queries.push({ sql: event.query.sql, parameters: [...event.query.parameters] });
      }
    },
  });
  return { database, queries };
}

describe('claimNextJob pool slot cap (section 13 slots)', () => {
  it('refuses a second claim once live leases reach the slots', async () => {
    const driver = new SlotPoolDriver(3, 0);
    const { database, queries } = slotPoolDatabase(driver);
    const first = await claimNextJob(database, {
      pool: 'render',
      owner: 'worker-1',
      maxActiveSlots: 1,
    });
    expect(first?.id).toBe('job-1');
    const second = await claimNextJob(database, {
      pool: 'render',
      owner: 'worker-2',
      maxActiveSlots: 1,
    });
    expect(second).toBeNull();
    expect(driver.leased).toBe(1);
    expect(driver.queued).toBe(2);
    // The refused claim still ran its count inside a committed
    // transaction under the lock, and never reached the claim update.
    expect(driver.events).toEqual([
      'begin',
      'lock',
      'count',
      'claim',
      'commit',
      'begin',
      'lock',
      'count',
      'commit',
    ]);
    const lockQuery = queries.find((query) => query.sql.includes('pg_advisory_xact_lock'));
    expect(lockQuery?.sql).toMatch(/pg_advisory_xact_lock\(hashtext\(\$1::text\)\)/u);
    expect(lockQuery?.parameters).toEqual(['render']);
    const countQuery = queries.find((query) => query.sql.includes('count(*) as active'));
    const countSql = countQuery?.sql.replace(/\s+/gu, ' ') ?? '';
    expect(countSql).toContain('where pool = $1');
    expect(countSql).toContain("and state = 'leased'");
    expect(countSql).toContain('and lease_expires_at > $2::timestamptz');
    expect(countQuery?.parameters[0]).toBe('render');
  });

  it('lets concurrent workers fill exactly the slots and no more', async () => {
    const driver = new SlotPoolDriver(10, 0);
    const { database } = slotPoolDatabase(driver);
    const claims = await Promise.all(
      Array.from({ length: 6 }, (_unused, index) =>
        claimNextJob(database, {
          pool: 'heavy',
          owner: `worker-${String(index)}`,
          maxActiveSlots: 2,
        }),
      ),
    );
    expect(claims.filter((claim) => claim !== null)).toHaveLength(2);
    expect(driver.leased).toBe(2);
    expect(driver.queued).toBe(8);
  });

  it('counts leases already live before the first claim', async () => {
    const driver = new SlotPoolDriver(1, 2);
    const { database } = slotPoolDatabase(driver);
    await expect(
      claimNextJob(database, { pool: 'light', owner: 'worker-1', maxActiveSlots: 2 }),
    ).resolves.toBeNull();
    await expect(
      claimNextJob(database, { pool: 'light', owner: 'worker-1', maxActiveSlots: 3 }),
    ).resolves.toMatchObject({ id: 'job-3' });
  });

  it('claims without a transaction or lock when no cap is given', async () => {
    const driver = new SlotPoolDriver(1, 5);
    const { database } = slotPoolDatabase(driver);
    await expect(
      claimNextJob(database, { pool: 'light', owner: 'worker-1' }),
    ).resolves.toMatchObject({ id: 'job-6' });
    expect(driver.events).toEqual(['claim']);
  });
});

describe('enqueue, lease and completion SQL', () => {
  it('inserts a queued job row', async () => {
    const { database, queries } = dummyDatabase();
    await enqueueJob(database, { id: randomUUID(), pool: 'render', kind: 'encode' });
    expect(allSql(queries)).toMatch(/insert into "jobs"/i);
    expect(queries.flatMap((query) => query.parameters)).toContain('encode');
  });

  it('renews a lease only for its owner and only while leased', async () => {
    const { database, queries } = dummyDatabase();
    const renewed = await renewLease(database, randomUUID(), 'worker-1');
    expect(renewed).toBe(false);
    const sql = allSql(queries);
    expect(sql).toContain('lease_expires_at');
    expect(queries.flatMap((query) => query.parameters)).toContain('leased');
    expect(queries.flatMap((query) => query.parameters)).toContain('worker-1');
  });

  it('completes a leased job and clears its lease', async () => {
    const { database, queries } = dummyDatabase();
    const completed = await completeJob(database, randomUUID(), 'worker-1');
    expect(completed).toBe(false);
    expect(queries.flatMap((query) => query.parameters)).toContain('done');
  });

  it('cancels a queued or leased job and notifies listeners', async () => {
    const { database, queries } = dummyDatabase();
    const cancelled = await cancelJob(database, randomUUID());
    // The dummy driver returns no row, so nothing was cancelled and no
    // notification fires; the live suite proves the notify on a real
    // cancellation, and the update shape is pinned here.
    expect(cancelled).toBe(false);
    const parameters = queries.flatMap((query) => query.parameters);
    expect(parameters).toContain('cancelled');
    expect(parameters).toContain('queued');
    expect(parameters).toContain('leased');
  });

  it('reports not-owned when failing a job the caller does not hold', async () => {
    const { database } = dummyDatabase();
    const result = await failJob(database, randomUUID(), 'worker-1');
    expect(result.outcome).toBe('not-owned');
  });

  it('reclaims nothing when no lease has expired', async () => {
    const { database } = dummyDatabase();
    const result = await reclaimExpiredLeases(database);
    expect(result).toEqual({ requeuedJobIds: [], failedJobIds: [] });
  });

  it('lists queued jobs, sets ETAs and reads slot-seconds', async () => {
    const { database, queries } = dummyDatabase();
    expect(await listQueuedJobs(database, 'heavy')).toEqual([]);
    expect(await setJobEtaSeconds(database, randomUUID(), 42)).toBe(false);
    expect(await projectSlotSeconds(database, { pool: 'heavy' })).toEqual(new Map());
    expect(allSql(queries)).toMatch(/from "jobs"/i);
  });
});
