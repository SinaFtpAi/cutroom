import { randomUUID } from 'node:crypto';

import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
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
    expect(sql).toContain('for update skip locked');
    expect(sql).toMatch(/order by/i);
    expect(sql).toMatch(/background asc/i);
    expect(sql).toMatch(/priority desc/i);
    expect(sql).toMatch(/deadline asc nulls last/i);
    expect(sql).toMatch(/created_at asc/i);
    expect(sql).toContain("state = 'queued'");
    expect(sql).toContain('not_before');
    expect(sql).toContain("state = 'leased'");
    expect(sql).toContain('least_expires_at'.replace('least', 'lease'));
    expect(queries.flatMap((query) => query.parameters)).toContain('heavy');
    expect(queries.flatMap((query) => query.parameters)).toContain('worker-1');
    // A background job loses to any waiting non-background job in the pool.
    expect(sql).toMatch(/not exists/i);
  });

  it('excludes background jobs when the scheduler asks it to (pressure)', async () => {
    const { database, queries } = dummyDatabase();
    await claimNextJob(database, { pool: 'light', owner: 'worker-1', excludeBackground: true });
    expect(allSql(queries)).toMatch(/background\s*=\s*false/i);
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
