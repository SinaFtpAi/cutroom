import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  createDatabase,
  failJob,
  jobFailureFingerprint,
  reclaimExpiredLeases,
} from '../src/index.js';
import type { DatabaseConnection, JobRow } from '../src/index.js';

/**
 * Retry, reclaim and connection tests for the job queue (P9.04, section
 * 13). The live suite (`queue-live.test.ts`) proves these against real
 * PostgreSQL; this suite exercises the same code paths against a small
 * in-memory stand-in so the package's coverage gate still runs without a
 * database. The stand-in answers only the query chains `retry.ts` uses;
 * any other chain fails the test instead of silently passing.
 */

/**
 * Builds one stored job row with defaults; each test overrides what it
 * exercises.
 *
 * @param overrides - Fields to replace.
 * @returns The job row.
 */
function makeJobRow(overrides: Partial<JobRow> = {}): JobRow {
  const now = new Date('2026-01-01T00:00:00.000Z');
  return {
    id: randomUUID(),
    pool: 'light',
    kind: 'transcribe',
    edit_id: null,
    project_id: null,
    priority: 1,
    deadline: null,
    background: false,
    payload: {},
    state: 'leased',
    attempts: 0,
    lease_owner: 'worker-1',
    lease_expires_at: new Date(now.getTime() + 60_000),
    not_before: now,
    eta_seconds: null,
    created_at: now,
    ...overrides,
  };
}

/**
 * The rows the fake transaction reads and writes.
 */
interface FakeState {
  jobs: JobRow[];
  issues: Record<string, unknown>[];
  events: Record<string, unknown>[];
}

/**
 * Compares two column values of the same type for the fake's ordering.
 *
 * @param first - The first value.
 * @param second - The second value.
 * @returns Negative, zero or positive like a comparator.
 */
function compareColumnValues(first: JobRow[keyof JobRow], second: JobRow[keyof JobRow]): number {
  if (first instanceof Date && second instanceof Date) {
    return first.getTime() - second.getTime();
  }
  if (typeof first === 'number' && typeof second === 'number') {
    return first - second;
  }
  if (typeof first === 'string' && typeof second === 'string') {
    return first < second ? -1 : first > second ? 1 : 0;
  }
  return 0;
}

/**
 * A select/update chain over the fake job rows. It implements only the
 * methods `retry.ts` calls; unknown methods are absent on purpose.
 */
class FakeQuery {
  readonly #state: FakeState;
  readonly #filters: ((row: JobRow) => boolean)[] = [];
  #updates: Partial<JobRow> | null = null;
  #orderBy: { column: keyof JobRow; direction: 'asc' | 'desc' } | null = null;
  #limit: number | null = null;

  /**
   * @param state - Rows to read and write.
   */
  constructor(state: FakeState) {
    this.#state = state;
  }

  /**
   * The chain's projection; rows are returned whole.
   *
   * @returns This chain.
   */
  selectAll(): this {
    return this;
  }

  /**
   * Narrows the matched rows.
   *
   * @param column - The column to compare.
   * @param _operator - Ignored: retry.ts only uses equality and `<=`.
   * @param value - The compared value.
   * @returns This chain.
   */
  where(column: keyof JobRow, _operator: string, value: unknown): this {
    if (column === 'lease_expires_at') {
      this.#filters.push(
        (row) =>
          row.lease_expires_at !== null &&
          new Date(row.lease_expires_at).getTime() <= new Date(value as string | Date).getTime(),
      );
    } else {
      this.#filters.push((row) => row[column] === value);
    }
    return this;
  }

  /**
   * Sets the values an update writes.
   *
   * @param updates - Columns to change.
   * @returns This chain.
   */
  set(updates: Partial<JobRow>): this {
    this.#updates = updates;
    return this;
  }

  /**
   * Records the requested order.
   *
   * @param column - The sort column.
   * @param direction - Ascending or descending.
   * @returns This chain.
   */
  orderBy(column: keyof JobRow, direction: 'asc' | 'desc'): this {
    this.#orderBy = { column, direction };
    return this;
  }

  /**
   * Caps the result count.
   *
   * @param count - Maximum rows.
   * @returns This chain.
   */
  limit(count: number): this {
    this.#limit = count;
    return this;
  }

  /**
   * Row locking is irrelevant in memory.
   *
   * @returns This chain.
   */
  forUpdate(): this {
    return this;
  }

  /**
   * Skipping locked rows is irrelevant in memory.
   *
   * @returns This chain.
   */
  skipLocked(): this {
    return this;
  }

  /**
   * Runs the chain: filters, applies updates, sorts and limits.
   *
   * @returns The matched rows.
   */
  execute(): Promise<JobRow[]> {
    let matched = this.#state.jobs.filter((row) => this.#filters.every((filter) => filter(row)));
    if (this.#updates !== null) {
      for (const row of matched) {
        Object.assign(row, this.#updates);
      }
    }
    if (this.#orderBy !== null) {
      const { column, direction } = this.#orderBy;
      matched = [...matched].sort((first, second) => {
        const order = compareColumnValues(first[column], second[column]);
        return direction === 'asc' ? order : -order;
      });
    }
    if (this.#limit !== null) {
      matched = matched.slice(0, this.#limit);
    }
    return Promise.resolve(matched);
  }

  /**
   * Runs the chain and keeps the first row.
   *
   * @returns The first matched row.
   */
  executeTakeFirst(): Promise<JobRow | undefined> {
    return this.execute().then((rows) => rows[0]);
  }
}

/**
 * An insert chain over the fake state's issues and events.
 */
class FakeInsert {
  readonly #collection: Record<string, unknown>[];
  #values: Record<string, unknown> = {};

  /**
   * @param collection - Which list to append to.
   */
  constructor(collection: Record<string, unknown>[]) {
    this.#collection = collection;
  }

  /**
   * Records the inserted values.
   *
   * @param values - The row to insert.
   * @returns This chain.
   */
  values(values: Record<string, unknown>): this {
    this.#values = values;
    return this;
  }

  /**
   * Invokes the conflict handler exactly as Kysely does; the fake keeps
   * one row per fingerprint in `executeTakeFirstOrThrow`.
   *
   * @param build - Builds the conflict action from a column selector.
   * @returns This chain.
   */
  onConflict(build: (conflict: { column: () => { doUpdateSet: () => void } }) => void): this {
    build({ column: () => ({ doUpdateSet: () => undefined }) });
    return this;
  }

  /**
   * The returning clause; the id is returned on execution.
   *
   * @returns This chain.
   */
  returning(): this {
    return this;
  }

  /**
   * Appends the row, merging into an existing issue with the same
   * fingerprint to mirror the unique constraint's upsert.
   *
   * @returns The stored row, including its id.
   */
  executeTakeFirstOrThrow(): Promise<{ id: string }> {
    const existing = this.#collection.find(
      (issue) => issue.fingerprint === this.#values.fingerprint,
    );
    if (existing !== undefined) {
      existing.count = Number(existing.count ?? 0) + 1;
      return Promise.resolve({ id: String(existing.id) });
    }
    const id = String(this.#values.id);
    this.#collection.push({ ...this.#values, id });
    return Promise.resolve({ id });
  }

  /**
   * Appends an event row.
   *
   * @returns An empty result list.
   */
  execute(): Promise<Record<string, unknown>[]> {
    this.#collection.push({ ...this.#values });
    return Promise.resolve([]);
  }
}

/**
 * A database handle whose transaction is the fake above.
 *
 * @param state - Rows to read and write.
 * @returns The fake connection.
 */
function fakeDatabase(state: FakeState): DatabaseConnection {
  const transaction = {
    selectFrom: () => new FakeQuery(state),
    updateTable: () => new FakeQuery(state),
    insertInto: (table: string) => new FakeInsert(table === 'issues' ? state.issues : state.events),
  };
  return {
    transaction: () => ({
      execute: (run: (trx: unknown) => unknown) => Promise.resolve(run(transaction)),
    }),
  } as unknown as DatabaseConnection;
}

describe('jobFailureFingerprint', () => {
  it('is stable, 64 hex characters, and normalises numbers and case', () => {
    const first = jobFailureFingerprint('transcribe', 'Job Failed At 12.5s in /tmp/a');
    const second = jobFailureFingerprint('transcribe', 'job failed at 99s in /tmp/a');
    expect(first).toMatch(/^[0-9a-f]{64}$/u);
    expect(first).toBe(second);
    expect(jobFailureFingerprint('encode', 'job failed at 12.5s in /tmp/a')).not.toBe(first);
  });
});

describe('failJob', () => {
  it('requeues with the 30s backoff after the first failure', async () => {
    const job = makeJobRow();
    const state: FakeState = { jobs: [job], issues: [], events: [] };
    const now = new Date('2026-01-01T00:10:00.000Z');
    const result = await failJob(fakeDatabase(state), job.id, 'worker-1', {
      now,
      reason: 'node crashed',
    });
    expect(result).toEqual({
      outcome: 'retry',
      jobId: job.id,
      attempts: 1,
      retryDelaySeconds: 30,
      notBefore: new Date('2026-01-01T00:10:30.000Z'),
    });
    expect(job.state).toBe('queued');
    expect(job.attempts).toBe(1);
    expect(job.lease_owner).toBeNull();
    expect(job.not_before).toEqual(new Date('2026-01-01T00:10:30.000Z'));
    expect(state.issues).toHaveLength(0);
  });

  it('fails on the third failure and writes one grouped issue event', async () => {
    const job = makeJobRow({ attempts: 2 });
    const state: FakeState = { jobs: [job], issues: [], events: [] };
    const now = new Date('2026-01-01T01:00:00.000Z');
    const result = await failJob(fakeDatabase(state), job.id, 'worker-1', {
      now,
      reason: 'synthetic failure',
    });
    expect(result).toMatchObject({ outcome: 'failed', attempts: 3 });
    expect(job.state).toBe('failed');
    expect(job.lease_owner).toBeNull();
    expect(state.issues).toHaveLength(1);
    expect(state.issues[0]).toMatchObject({ code: 'CR-E9601', node_kind: 'transcribe' });
    expect(state.events).toHaveLength(1);
    expect(state.events[0]).toMatchObject({
      kind: 'job-failed',
      text: 'synthetic failure',
      issue_id: state.issues[0]?.id,
    });
  });

  it('reports not-owned and changes nothing when another worker holds the job', async () => {
    const job = makeJobRow({ lease_owner: 'worker-2' });
    const state: FakeState = { jobs: [job], issues: [], events: [] };
    const result = await failJob(fakeDatabase(state), job.id, 'worker-1', {
      reason: 'synthetic failure',
    });
    expect(result.outcome).toBe('not-owned');
    expect(job.state).toBe('leased');
    expect(state.issues).toHaveLength(0);
  });
});

describe('reclaimExpiredLeases', () => {
  it('requeues expired leases and fails the ones already at two attempts', async () => {
    const expired = new Date('2026-01-01T00:00:00.000Z');
    const retryJob = makeJobRow({
      lease_expires_at: expired,
      lease_owner: 'worker-dead',
    });
    const failingJob = makeJobRow({
      attempts: 2,
      lease_expires_at: expired,
      lease_owner: 'worker-dead',
    });
    const state: FakeState = { jobs: [retryJob, failingJob], issues: [], events: [] };
    const result = await reclaimExpiredLeases(fakeDatabase(state), {
      now: new Date('2026-01-01T00:05:00.000Z'),
    });
    expect(result.requeuedJobIds).toEqual([retryJob.id]);
    expect(result.failedJobIds).toEqual([failingJob.id]);
    expect(retryJob.state).toBe('queued');
    expect(failingJob.state).toBe('failed');
    expect(state.issues).toHaveLength(1);
    expect(state.events).toHaveLength(1);
  });
});

describe('createDatabase', () => {
  it('builds a connection without connecting and destroys it cleanly', async () => {
    const database = createDatabase('postgres://cutroom@127.0.0.1:1/cutroom', { poolSize: 1 });
    await expect(database.destroy()).resolves.toBeUndefined();
  });
});
