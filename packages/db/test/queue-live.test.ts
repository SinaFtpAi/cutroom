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
  projectSlotSeconds,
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
    let userId: string;
    let workspaceId: string;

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
      userId = randomUUID();
      workspaceId = randomUUID();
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
      // Seeding and claiming 1,000 rows one statement at a time needs
      // more than the 5s default test timeout on a throwaway database.
    }, 120_000);

    it('reclaims an expired lease and loses the old owner', async () => {
      const jobId = randomUUID();
      // Already due: the database default `now()` has microsecond
      // precision while a JavaScript claim time has millisecond
      // precision, so an immediately-claimed job can read as not yet
      // due when both land in the same millisecond.
      await enqueueJob(database, {
        id: jobId,
        pool: 'light',
        kind: 'ingest',
        projectId,
        notBefore: new Date(Date.now() - 60_000),
      });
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
      await enqueueJob(database, {
        id: jobId,
        pool: 'light',
        kind: 'transcribe',
        projectId,
        notBefore: new Date(Date.now() - 60_000),
      });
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

    it('claims the less-indebted same-priority project first (fair share)', async () => {
      const otherProjectId = randomUUID();
      await database
        .insertInto('projects')
        .values({
          id: otherProjectId,
          name: 'other-series',
          workspace_id: workspaceId,
          created_by: userId,
        })
        .execute();

      // `runs.edit_id` is required, so each project gets a creator,
      // format and edit to hang its history runs on.
      async function seedEditId(forProjectId: string, title: string): Promise<string> {
        const creatorId = randomUUID();
        const formatId = randomUUID();
        const editId = randomUUID();
        await database
          .insertInto('creators')
          .values({
            id: creatorId,
            workspace_id: workspaceId,
            slug: `creator-${title}`,
            display_name: title,
            handle: null,
          })
          .execute();
        await database
          .insertInto('formats')
          .values({
            id: formatId,
            workspace_id: workspaceId,
            creator_id: creatorId,
            kind: 'reel',
            current_version_id: null,
          })
          .execute();
        await database
          .insertInto('edits')
          .values({
            id: editId,
            project_id: forProjectId,
            format_id: formatId,
            title,
            created_by: userId,
          })
          .execute();
        return editId;
      }

      const seededAt = new Date();
      // History in the last hour: the first project burned 600
      // slot-seconds in `heavy`, the second only 10, so under equal
      // priority the second project's job must be claimed first even
      // though the first project's candidate was enqueued earlier.
      async function seedHistory(
        historyProjectId: string,
        editId: string,
        durationSeconds: number,
      ): Promise<string> {
        const historyJobId = randomUUID();
        await enqueueJob(database, {
          id: historyJobId,
          pool: 'heavy',
          kind: 'encode',
          projectId: historyProjectId,
          priority: 1,
        });
        await database
          .updateTable('jobs')
          .set({ state: 'done' })
          .where('id', '=', historyJobId)
          .execute();
        const startedAt = new Date(seededAt.getTime() - 10 * 60_000);
        await database
          .insertInto('runs')
          .values({
            id: randomUUID(),
            edit_id: editId,
            edit_version_id: null,
            job_id: historyJobId,
            plan_hash: 'a'.repeat(64),
            started_at: startedAt,
            ended_at: new Date(startedAt.getTime() + durationSeconds * 1000),
          })
          .execute();
        return historyJobId;
      }

      await seedHistory(projectId, await seedEditId(projectId, 'indebted'), 600);
      await seedHistory(otherProjectId, await seedEditId(otherProjectId, 'fresh'), 10);

      const indebtedJobId = randomUUID();
      const freshJobId = randomUUID();
      await enqueueJob(database, {
        id: indebtedJobId,
        pool: 'heavy',
        kind: 'encode',
        projectId,
        priority: 1,
        notBefore: new Date(Date.now() - 60_000),
      });
      await enqueueJob(database, {
        id: freshJobId,
        pool: 'heavy',
        kind: 'encode',
        projectId: otherProjectId,
        priority: 1,
        notBefore: new Date(Date.now() - 60_000),
      });

      const claimNow = new Date();
      const slotSeconds = await projectSlotSeconds(database, { pool: 'heavy', now: claimNow });
      expect(slotSeconds.get(projectId)).toBeCloseTo(600, 0);
      expect(slotSeconds.get(otherProjectId)).toBeCloseTo(10, 0);

      const first = await claimNextJob(database, {
        pool: 'heavy',
        owner: 'worker-1',
        now: claimNow,
      });
      expect(first?.id).toBe(freshJobId);
      const second = await claimNextJob(database, {
        pool: 'heavy',
        owner: 'worker-1',
        now: claimNow,
      });
      expect(second?.id).toBe(indebtedJobId);
    });

    it('cancels a leased job so its worker loses the lease', async () => {
      const jobId = randomUUID();
      await enqueueJob(database, {
        id: jobId,
        pool: 'agent',
        kind: 'judge',
        projectId,
        notBefore: new Date(Date.now() - 60_000),
      });
      const claimed = await claimNextJob(database, { pool: 'agent', owner: 'worker-1' });
      expect(claimed?.id).toBe(jobId);
      expect(await cancelJob(database, jobId)).toBe(true);
      expect(await renewLease(database, jobId, 'worker-1')).toBe(false);
      expect(await cancelJob(database, jobId)).toBe(false);
    });

    it('never lets 8 concurrent claimers exceed the pool slots', async () => {
      // Earlier cases leave live leases in shared pools; the cap counts
      // them, so the slots sit 3 above what is already leased.
      const claimNow = new Date();
      const counted = await database
        .selectFrom('jobs')
        .select((builder) => builder.fn.countAll<string>().as('active'))
        .where('pool', '=', 'light')
        .where('state', '=', 'leased')
        .where('lease_expires_at', '>', claimNow)
        .executeTakeFirstOrThrow();
      const slots = Number(counted.active) + 3;
      for (let index = 0; index < 20; index += 1) {
        await enqueueJob(database, {
          id: randomUUID(),
          pool: 'light',
          kind: 'probe',
          projectId,
          notBefore: new Date(claimNow.getTime() - 60_000),
        });
      }
      const claimedIds = await Promise.all(
        Array.from({ length: 8 }, async (_claimer, claimerIndex) => {
          const mine: string[] = [];
          for (;;) {
            const job = await claimNextJob(database, {
              pool: 'light',
              owner: `slot-worker-${String(claimerIndex)}`,
              now: claimNow,
              maxActiveSlots: slots,
            });
            if (job === null) {
              return mine;
            }
            mine.push(job.id);
          }
        }),
      );
      expect(claimedIds.flat()).toHaveLength(3);
    });
  },
);
