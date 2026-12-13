import { randomBytes, randomUUID } from 'node:crypto';

import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  cancelJob,
  claimNextJob,
  completeJob,
  enqueueJob,
  failJob,
  readMigrations,
  reclaimExpiredLeases,
  renewLease,
} from '../src/index.js';
import type { Database } from '../src/index.js';

/**
 * Live PostgreSQL tests for the job queue (P9.04). They need a throwaway
 * database in `CUTROOM_TEST_DATABASE_URL` (see `live.test.ts`); without
 * one the suite skips and says so. Each run uses its own schema.
 */
const databaseUrl = process.env.CUTROOM_TEST_DATABASE_URL;
const databaseRequired = process.env.CUTROOM_REQUIRE_TEST_DATABASE === '1';

describe('queue test database guard', () => {
  it.runIf(databaseRequired && databaseUrl === undefined)(
    'fails because CUTROOM_REQUIRE_TEST_DATABASE=1 and CUTROOM_TEST_DATABASE_URL is unset',
    () => {
      expect.fail(
        'Set CUTROOM_TEST_DATABASE_URL to a throwaway PostgreSQL 15+ database (scripts/test-db.sh).',
      );
    },
  );
});

describe.skipIf(databaseUrl === undefined)(
  'job queue on a live PostgreSQL (skipped unless CUTROOM_TEST_DATABASE_URL is set)',
  () => {
    const schema = `test_${randomBytes(6).toString('hex')}`;
    let client: pg.Client;
    let database: Kysely<Database>;
    let projectId: string;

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
            max: 16,
            options: `-c search_path=${schema}`,
          }),
        }),
      });
      const userId = randomUUID();
      const workspaceId = randomUUID();
      projectId = randomUUID();
      await database
        .insertInto('users')
        .values({ id: userId, name: 'operator', display_name: 'Operator', password_hash: null })
        .execute();
      await database.insertInto('workspaces').values({ id: workspaceId, name: 'demo' }).execute();
      await database
        .insertInto('projects')
        .values({ id: projectId, name: 'series', workspace_id: workspaceId, created_by: userId })
        .execute();
    });

    afterAll(async () => {
      await database.destroy();
      await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await client.end();
    });

    it('claims each of 1,000 jobs exactly once with 8 concurrent claimers', async () => {
      const jobIds: string[] = [];
      for (let index = 0; index < 1000; index += 1) {
        const id = randomUUID();
        jobIds.push(id);
        await enqueueJob(database, {
          id,
          pool: 'render',
          kind: 'encode',
          projectId,
          payload: { index },
        });
      }
      const claimedIds = await Promise.all(
        Array.from({ length: 8 }, async (_claimer, claimerIndex) => {
          const mine: string[] = [];
          for (;;) {
            const job = await claimNextJob(database, {
              pool: 'render',
              owner: `worker-${String(claimerIndex)}`,
            });
            if (job === null) {
              return mine;
            }
            mine.push(job.id);
          }
        }),
      );
      const allClaimed = claimedIds.flat();
      expect(new Set(allClaimed).size).toBe(1000);
      expect(new Set(allClaimed)).toEqual(new Set(jobIds));
    });

    it('reclaims an expired lease and loses the old owner', async () => {
      const jobId = randomUUID();
      await enqueueJob(database, { id: jobId, pool: 'light', kind: 'ingest', projectId });
      const claimed = await claimNextJob(database, {
        pool: 'light',
        owner: 'worker-dead',
        leaseSeconds: 1,
        now: new Date(),
      });
      expect(claimed?.id).toBe(jobId);
      const later = new Date(Date.now() + 5000);
      const reclaimed = await reclaimExpiredLeases(database, { now: later });
      expect(reclaimed.requeuedJobIds).toContain(jobId);
      expect(await renewLease(database, jobId, 'worker-dead', { now: later })).toBe(false);
      const again = await claimNextJob(database, {
        pool: 'light',
        owner: 'worker-new',
        now: new Date(later.getTime() + 31_000),
      });
      expect(again?.id).toBe(jobId);
      expect(again?.attempts).toBe(1);
      expect(await completeJob(database, jobId, 'worker-new')).toBe(true);
    });

    it('fails a job after 3 failures and writes one grouped issue event', async () => {
      const jobId = randomUUID();
      await enqueueJob(database, { id: jobId, pool: 'light', kind: 'transcribe', projectId });
      let now = new Date();
      for (let failure = 0; failure < 3; failure += 1) {
        const claimed = await claimNextJob(database, { pool: 'light', owner: 'worker-1', now });
        expect(claimed?.id).toBe(jobId);
        const result = await failJob(database, jobId, 'worker-1', {
          now,
          reason: 'synthetic failure',
        });
        if (failure < 2) {
          expect(result.outcome).toBe('retry');
          if (result.outcome === 'retry') {
            now = result.notBefore;
          }
        } else {
          expect(result.outcome).toBe('failed');
        }
      }
      const events = await database
        .selectFrom('issue_events')
        .select(['kind', 'text'])
        .where('text', 'like', '%synthetic failure%')
        .execute();
      expect(events).toHaveLength(1);
      expect(events[0]?.kind).toBe('job-failed');
      const state = await database
        .selectFrom('jobs')
        .select('state')
        .where('id', '=', jobId)
        .executeTakeFirstOrThrow();
      expect(state.state).toBe('failed');
    });

    it('never claims a background job while foreground work waits', async () => {
      const backgroundId = randomUUID();
      const foregroundId = randomUUID();
      const earlier = new Date(Date.now() - 60_000);
      await enqueueJob(database, {
        id: backgroundId,
        pool: 'agent',
        kind: 'learning',
        projectId,
        background: true,
        notBefore: earlier,
      });
      await enqueueJob(database, {
        id: foregroundId,
        pool: 'agent',
        kind: 'agent-station',
        projectId,
        background: false,
        notBefore: earlier,
      });
      const first = await claimNextJob(database, { pool: 'agent', owner: 'worker-1' });
      expect(first?.id).toBe(foregroundId);
      const second = await claimNextJob(database, { pool: 'agent', owner: 'worker-1' });
      expect(second?.id).toBe(backgroundId);
    });

    it('cancels a leased job so its worker loses the lease', async () => {
      const jobId = randomUUID();
      await enqueueJob(database, { id: jobId, pool: 'agent', kind: 'judge', projectId });
      const claimed = await claimNextJob(database, { pool: 'agent', owner: 'worker-1' });
      expect(claimed?.id).toBe(jobId);
      expect(await cancelJob(database, jobId)).toBe(true);
      expect(await renewLease(database, jobId, 'worker-1')).toBe(false);
      expect(await cancelJob(database, jobId)).toBe(false);
    });
  },
);
