import { randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';

import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { enqueueJob, readMigrations } from '@cutwright/db';
import type { Database } from '@cutwright/db';

import { Scheduler, Worker } from '../src/index.js';
import { makeEditDir, makePlanExecutor } from './worker-fixtures.js';

/**
 * Live PostgreSQL worker tests (P9.05): a claimed run job executes
 * through the real executor, mirrors into `runs` and `run_nodes`, and
 * a killed worker's job is reclaimed and resumed without redoing its
 * finished nodes. They need a throwaway database in
 * `CUTWRIGHT_TEST_DATABASE_URL` (see `packages/db/test/live.test.ts`);
 * without one the suite skips and says so.
 */
const databaseUrl = process.env.CUTWRIGHT_TEST_DATABASE_URL;
const databaseRequired = process.env.CUTWRIGHT_REQUIRE_TEST_DATABASE === '1';

describe('worker test database guard', () => {
  it.runIf(databaseRequired && databaseUrl === undefined)(
    'fails because CUTWRIGHT_REQUIRE_TEST_DATABASE=1 and CUTWRIGHT_TEST_DATABASE_URL is unset',
    () => {
      expect.fail(
        'Set CUTWRIGHT_TEST_DATABASE_URL to a throwaway PostgreSQL 15+ database (scripts/test-db.sh).',
      );
    },
  );
});

describe.skipIf(databaseUrl === undefined)(
  'worker on a live PostgreSQL (skipped unless CUTWRIGHT_TEST_DATABASE_URL is set)',
  () => {
    const schema = `test_${randomBytes(6).toString('hex')}`;
    let client: pg.Client;
    let database: Kysely<Database>;
    let editId: string;
    let projectId: string;
    const scratchDirs: string[] = [];

    /**
     * Creates a tracked scratch edit directory.
     *
     * @returns The directory.
     */
    async function scratchEditDir(): Promise<string> {
      const editDir = await makeEditDir();
      scratchDirs.push(editDir);
      return editDir;
    }

    /**
     * Waits for one condition with a deadline.
     *
     * @param condition - Returns true when met.
     * @param label - What is being waited for.
     */
    async function waitFor(condition: () => boolean, label: string): Promise<void> {
      const deadline = Date.now() + 15_000;
      while (!condition()) {
        if (Date.now() > deadline) {
          throw new Error(`timed out waiting for ${label}`);
        }
        await new Promise((resolvePromise) => {
          setTimeout(resolvePromise, 5);
        });
      }
    }

    beforeAll(async () => {
      client = new pg.Client({ connectionString: databaseUrl });
      await client.connect();
      await client.query(`CREATE SCHEMA "${schema}"`);
      await client.query(`SET search_path TO "${schema}"`);
      for (const migration of readMigrations()) {
        await client.query(migration.sql);
      }
      database = new Kysely<Database>({
        dialect: new PostgresDialect({
          pool: new pg.Pool({
            connectionString: databaseUrl,
            max: 8,
            options: `-c search_path=${schema}`,
          }),
        }),
      });
      const userId = randomUUID();
      const workspaceId = randomUUID();
      projectId = randomUUID();
      const creatorId = randomUUID();
      const formatId = randomUUID();
      editId = randomUUID();
      await database
        .insertInto('users')
        .values({ id: userId, name: 'operator', display_name: 'Operator', password_hash: null })
        .execute();
      await database.insertInto('workspaces').values({ id: workspaceId, name: 'demo' }).execute();
      await database
        .insertInto('projects')
        .values({ id: projectId, name: 'series', workspace_id: workspaceId, created_by: userId })
        .execute();
      await database
        .insertInto('creators')
        .values({
          id: creatorId,
          workspace_id: workspaceId,
          slug: 'demo',
          display_name: 'Demo',
          handle: null,
        })
        .execute();
      await database
        .insertInto('formats')
        .values({ id: formatId, workspace_id: workspaceId, creator_id: creatorId, kind: 'story' })
        .execute();
      await database
        .insertInto('edits')
        .values({
          id: editId,
          project_id: projectId,
          format_id: formatId,
          title: 'Worker story',
          created_by: userId,
        })
        .execute();
    });

    afterEach(async () => {
      await Promise.all(
        scratchDirs.splice(0).map(async (dir) => {
          await rm(dir, { recursive: true, force: true });
        }),
      );
    });

    afterAll(async () => {
      await database.destroy();
      await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await client.end();
    });

    it('runs a claimed job end to end and mirrors runs and run_nodes', async () => {
      const editDir = await scratchEditDir();
      const jobId = randomUUID();
      await enqueueJob(database, {
        id: jobId,
        pool: 'light',
        kind: 'run',
        editId,
        projectId,
        payload: { editDir },
        notBefore: new Date(Date.now() - 60_000),
      });
      const stop = new AbortController();
      const worker = new Worker({
        pool: 'light',
        owner: 'worker-live',
        scheduler: new Scheduler({ database }),
        executor: makePlanExecutor({ executions: new Map() }),
        database,
        signal: stop.signal,
        pollIntervalMs: 5,
        onJobEvent: (event) => {
          if (event.state === 'done') {
            stop.abort();
          }
        },
      });

      const summary = await worker.run();

      expect(summary.outcomes).toEqual([expect.objectContaining({ jobId, outcome: 'done' })]);
      const job = await database
        .selectFrom('jobs')
        .select('state')
        .where('id', '=', jobId)
        .executeTakeFirstOrThrow();
      expect(job.state).toBe('done');
      const runs = await database
        .selectFrom('runs')
        .select(['id', 'plan_hash', 'ended_at'])
        .where('job_id', '=', jobId)
        .execute();
      expect(runs).toHaveLength(1);
      expect(runs[0]?.plan_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(runs[0]?.ended_at).not.toBeNull();
      const runNodes = await database
        .selectFrom('run_nodes')
        .select(['node_id', 'status'])
        .where('run_id', '=', runs[0]?.id ?? '')
        .orderBy('node_id', 'asc')
        .execute();
      expect(runNodes).toEqual([
        { node_id: 'first', status: 'done' },
        { node_id: 'second', status: 'done' },
      ]);
    });

    it('reclaims a killed worker job and resumes without redoing finished nodes', async () => {
      const editDir = await scratchEditDir();
      const jobId = randomUUID();
      await enqueueJob(database, {
        id: jobId,
        pool: 'light',
        kind: 'run',
        editId,
        projectId,
        payload: { editDir },
        notBefore: new Date(Date.now() - 60_000),
      });
      const executions = new Map<string, number>();
      const executor = makePlanExecutor({
        executions,
        secondNode: 'block-until-abort-first',
      });
      const scheduler = new Scheduler({ database });

      const stopFirst = new AbortController();
      const firstWorker = new Worker({
        pool: 'light',
        owner: 'worker-dead',
        scheduler,
        executor,
        database,
        signal: stopFirst.signal,
        pollIntervalMs: 5,
        renewIntervalMs: 10,
      });
      const firstRun = firstWorker.run();
      await waitFor(() => executions.get('second') === 1, 'second node to block');
      expect(executions.get('first')).toBe(1);

      // The worker dies silently: expire its lease in the database and
      // let the next claim reclaim the job (one attempt counted).
      await database
        .updateTable('jobs')
        .set({ lease_expires_at: new Date(Date.now() - 1000) })
        .where('id', '=', jobId)
        .execute();
      // The dead worker's loop ends here, so only worker two can claim
      // the reclaimed job (its aborted executor settles first).
      stopFirst.abort();
      await firstRun;
      const stopSecond = new AbortController();
      const secondWorker = new Worker({
        pool: 'light',
        owner: 'worker-new',
        scheduler,
        executor,
        database,
        signal: stopSecond.signal,
        pollIntervalMs: 5,
        renewIntervalMs: 10,
        onJobEvent: (event) => {
          if (event.state === 'done') {
            stopSecond.abort();
          }
        },
      });
      // The reclaim backoff (30 s) is in the future; once the reclaim
      // lands the job in `queued`, move not_before to now. This stands
      // in for the passage of that half minute.
      const reclaimDeadline = Date.now() + 15_000;
      for (;;) {
        const reclaimedRow = await database
          .selectFrom('jobs')
          .select('state')
          .where('id', '=', jobId)
          .executeTakeFirstOrThrow();
        if (reclaimedRow.state === 'queued') {
          break;
        }
        if (Date.now() > reclaimDeadline) {
          throw new Error('timed out waiting for the lease reclaim');
        }
        await new Promise((resolvePromise) => {
          setTimeout(resolvePromise, 5);
        });
      }
      await database
        .updateTable('jobs')
        .set({ not_before: new Date(Date.now() - 1000) })
        .where('id', '=', jobId)
        .where('state', '=', 'queued')
        .execute();
      const secondSummary = await secondWorker.run();

      expect(secondSummary.outcomes).toEqual([expect.objectContaining({ jobId, outcome: 'done' })]);
      expect(executions.get('first')).toBe(1);
      expect(executions.get('second')).toBe(2);
      const job = await database
        .selectFrom('jobs')
        .select(['state', 'attempts'])
        .where('id', '=', jobId)
        .executeTakeFirstOrThrow();
      expect(job.state).toBe('done');
      expect(job.attempts).toBe(1);
    });
  },
);
