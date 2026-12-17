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
  readDailyLimitSnapshot,
  readMigrations,
  reclaimExpiredLeases,
  renewLease,
} from '../src/index.js';
import type { Database, JobPool } from '../src/index.js';

/**
 * Live PostgreSQL tests for the job queue (P9.04). They need a throwaway
 * database in `CUTWRIGHT_TEST_DATABASE_URL` (see `live.test.ts`); without
 * one the suite skips and says so. Each run uses its own schema.
 */
const databaseUrl = process.env.CUTWRIGHT_TEST_DATABASE_URL;
const databaseRequired = process.env.CUTWRIGHT_REQUIRE_TEST_DATABASE === '1';

describe('queue test database guard', () => {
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
  'job queue on a live PostgreSQL (skipped unless CUTWRIGHT_TEST_DATABASE_URL is set)',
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

    /**
     * Creates a creator, format and edit in a project so runs can hang off
     * it (`runs.edit_id` is required).
     *
     * @param forProjectId - Owning project id.
     * @param title - Unique title and creator slug suffix in the workspace.
     * @returns The created edit id.
     */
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

    /**
     * Seeds one finished job and its run row for a project, so fair-share
     * and daily-usage reads see slot-seconds.
     *
     * @param input - Project and edit ids, pool and job kind, and run bounds.
     * @returns The created job id.
     */
    async function seedRun(input: {
      projectId: string;
      editId: string;
      pool: JobPool;
      kind: string;
      startedAt: Date;
      endedAt: Date | null;
    }): Promise<string> {
      const jobId = randomUUID();
      await enqueueJob(database, {
        id: jobId,
        pool: input.pool,
        kind: input.kind,
        projectId: input.projectId,
      });
      await database.updateTable('jobs').set({ state: 'done' }).where('id', '=', jobId).execute();
      await database
        .insertInto('runs')
        .values({
          id: randomUUID(),
          edit_id: input.editId,
          edit_version_id: null,
          job_id: jobId,
          plan_hash: 'a'.repeat(64),
          started_at: input.startedAt,
          ended_at: input.endedAt,
        })
        .execute();
      return jobId;
    }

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

      // History in the last hour: the first project burned 600
      // slot-seconds in `heavy`, the second only 10, so under equal
      // priority the second project's job must be claimed first even
      // though the first project's candidate was enqueued earlier.
      const historyStartedAt = new Date(Date.now() - 10 * 60_000);
      await seedRun({
        projectId,
        editId: await seedEditId(projectId, 'indebted'),
        pool: 'heavy',
        kind: 'encode',
        startedAt: historyStartedAt,
        endedAt: new Date(historyStartedAt.getTime() + 600 * 1000),
      });
      await seedRun({
        projectId: otherProjectId,
        editId: await seedEditId(otherProjectId, 'fresh'),
        pool: 'heavy',
        kind: 'encode',
        startedAt: historyStartedAt,
        endedAt: new Date(historyStartedAt.getTime() + 10 * 1000),
      });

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

    it('skips a spent project in the claim predicate and reports its used slot-seconds', async () => {
      const now = new Date('2026-12-14T12:00:00.000Z');
      const spentProjectId = randomUUID();
      const freshProjectId = randomUUID();
      const spentName = `spent-${spentProjectId}`;
      const freshName = `fresh-${freshProjectId}`;
      await database
        .insertInto('projects')
        .values([
          {
            id: spentProjectId,
            name: spentName,
            workspace_id: workspaceId,
            created_by: userId,
            daily_slot_seconds: 600,
          },
          {
            id: freshProjectId,
            name: freshName,
            workspace_id: workspaceId,
            created_by: userId,
            daily_slot_seconds: 3600,
          },
        ])
        .execute();
      const spentEditId = await seedEditId(spentProjectId, spentName);

      // One finished run inside today: 15 minutes = 900 slot-seconds,
      // past the spent project's 600-second daily limit.
      await seedRun({
        projectId: spentProjectId,
        editId: spentEditId,
        pool: 'heavy',
        kind: 'encode',
        startedAt: new Date(now.getTime() - 20 * 60_000),
        endedAt: new Date(now.getTime() - 5 * 60_000),
      });
      const snapshot = await readDailyLimitSnapshot(database, now);
      expect(snapshot.limitsByProject.get(spentProjectId)).toEqual({
        name: spentName,
        dailySlotSeconds: 600,
      });
      expect(snapshot.limitsByProject.get(freshProjectId)).toEqual({
        name: freshName,
        dailySlotSeconds: 3600,
      });
      expect(snapshot.usedSlotSecondsByProject.get(spentProjectId)).toBeCloseTo(900, 3);

      const spentJobId = randomUUID();
      const freshJobId = randomUUID();
      await enqueueJob(database, {
        id: spentJobId,
        pool: 'heavy',
        kind: 'encode',
        projectId: spentProjectId,
        priority: 3,
        notBefore: new Date(now.getTime() - 60_000),
      });
      await enqueueJob(database, {
        id: freshJobId,
        pool: 'heavy',
        kind: 'encode',
        projectId: freshProjectId,
        priority: 0,
        notBefore: new Date(now.getTime() - 60_000),
      });

      // Even with higher priority, the spent project's job is skipped in
      // the claim SQL and the fresh project's job wins.
      const claimed = await claimNextJob(database, {
        pool: 'heavy',
        owner: 'daily-worker',
        now,
        blockedProjectIds: [spentProjectId],
      });
      expect(claimed?.id).toBe(freshJobId);
      expect(await completeJob(database, freshJobId, 'daily-worker')).toBe(true);
      const again = await claimNextJob(database, {
        pool: 'heavy',
        owner: 'daily-worker',
        now,
        blockedProjectIds: [spentProjectId],
      });
      expect(again).toBeNull();
      await cancelJob(database, spentJobId);
    });

    it('counts only today seconds for open and midnight-crossing runs', async () => {
      const now = new Date('2026-12-14T01:00:00.000Z');
      const historyProjectId = randomUUID();
      const historyName = `history-${historyProjectId}`;
      await database
        .insertInto('projects')
        .values({
          id: historyProjectId,
          name: historyName,
          workspace_id: workspaceId,
          created_by: userId,
          daily_slot_seconds: 7200,
        })
        .execute();
      const editId = await seedEditId(historyProjectId, historyName);

      // Finished today: 5 minutes.
      await seedRun({
        projectId: historyProjectId,
        editId,
        pool: 'light',
        kind: 'encode',
        startedAt: new Date('2026-12-14T00:00:00.000Z'),
        endedAt: new Date('2026-12-14T00:05:00.000Z'),
      });
      // Finished across midnight: only its 10 minutes after midnight count.
      await seedRun({
        projectId: historyProjectId,
        editId,
        pool: 'light',
        kind: 'encode',
        startedAt: new Date('2026-12-13T23:50:00.000Z'),
        endedAt: new Date('2026-12-14T00:10:00.000Z'),
      });
      // Open run started today: 30 minutes up to now.
      await seedRun({
        projectId: historyProjectId,
        editId,
        pool: 'light',
        kind: 'encode',
        startedAt: new Date('2026-12-14T00:30:00.000Z'),
        endedAt: null,
      });
      // Open run started before midnight: only the hour after midnight counts.
      await seedRun({
        projectId: historyProjectId,
        editId,
        pool: 'light',
        kind: 'encode',
        startedAt: new Date('2026-12-13T23:30:00.000Z'),
        endedAt: null,
      });
      // Finished yesterday: counts nothing today.
      await seedRun({
        projectId: historyProjectId,
        editId,
        pool: 'light',
        kind: 'encode',
        startedAt: new Date('2026-12-13T20:00:00.000Z'),
        endedAt: new Date('2026-12-13T21:00:00.000Z'),
      });

      const snapshot = await readDailyLimitSnapshot(database, now);
      expect(snapshot.limitsByProject.get(historyProjectId)).toEqual({
        name: historyName,
        dailySlotSeconds: 7200,
      });
      expect(snapshot.usedSlotSecondsByProject.get(historyProjectId)).toBeCloseTo(
        300 + 600 + 1800 + 3600,
        3,
      );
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
