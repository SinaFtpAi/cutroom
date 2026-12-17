import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { cp, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { CutwrightError, finding } from '@cutwright/core';
import type { Plan, RunOutcome } from '@cutwright/core';
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { enqueueJob, readMigrations } from '@cutwright/db';
import type { Database, JobRow } from '@cutwright/db';
import { EventHub, StaticProjectMemberships } from '@cutwright/server';
import type { StoredStreamEvent } from '@cutwright/server';

import {
  createWorkerRunExecutor,
  wireWorkerEventsToHub,
  workerCommand,
} from '../src/commands/worker.js';
import { runCli } from '../src/index.js';
import type { CommandContext } from '../src/index.js';
import {
  captureCli,
  makeTempDir,
  parseEnvelopeJson,
  pathExists,
  removeTempDir,
  repoRoot,
  writeTextFile,
  writeWorkspaceFixture,
} from './support.js';

/**
 * The `worker` command (P9.05): argument and configuration validation,
 * the CLI executor that runs a claimed job through `runCommand` (the
 * existing executor path) with progress translation and the payload
 * memory cap, and the live story-min run against a test database. The
 * fake executor injection follows the house precedent in `run.test.ts`:
 * the real node round trips live in the nodes package tests.
 */

/** Scratch workspace folder for one test. */
let workspaceDir = '';

beforeEach(() => {
  workspaceDir = makeTempDir('cutwright-worker-');
});

afterEach(() => {
  removeTempDir(workspaceDir);
});

/**
 * Builds one run job row carrying an edit directory payload.
 *
 * @param editDir - Edit folder the job runs.
 * @param overrides - Job fields to replace.
 * @returns The job row.
 */
function makeRunJob(editDir: string, overrides: Partial<JobRow> = {}): JobRow {
  return {
    id: 'job-1',
    pool: 'light',
    kind: 'run',
    edit_id: 'edit-1',
    project_id: 'project-a',
    priority: 1,
    deadline: null,
    background: false,
    payload: { editDir },
    state: 'leased',
    attempts: 0,
    lease_owner: 'worker-test',
    lease_expires_at: null,
    not_before: new Date('2026-01-01T00:00:00.000Z'),
    eta_seconds: null,
    created_at: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

/**
 * Writes a tiny real video the stub executor can report as its asset.
 *
 * @param directory - Folder holding the stub video file.
 * @returns The video path.
 */
function stubVideoPath(directory: string): string {
  const path = join(directory, 'stub-final.mp4');
  const run = spawnSync(
    'ffmpeg',
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:size=64x64:rate=30:duration=0.2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      path,
    ],
    { encoding: 'utf8', timeout: 60_000 },
  );
  expect(run.status, `stub video generation failed: ${run.stderr}`).toBe(0);
  return path;
}

/**
 * Builds a stub plan executor marking every plan node done and
 * reporting one encode video asset, like the `run.test.ts` doubles.
 *
 * @param counter - Stub call counter, when the test asserts on calls.
 * @returns The stub executor.
 */
function stubExecutor(counter?: { calls: number }): NonNullable<CommandContext['runExecutor']> {
  return (plan: Plan, options): Promise<RunOutcome> => {
    if (counter !== undefined) {
      counter.calls += 1;
    }
    options.progress?.emit({ type: 'node-start', nodeId: plan.nodes[0]?.id ?? 'first' });
    const nodes: RunOutcome['state']['nodes'] = {};
    for (const node of plan.nodes) {
      nodes[node.id] = { status: 'done' };
    }
    const encodeNode = plan.nodes.find(
      (node) => node.kind === 'encode-final' || node.kind === 'encode',
    );
    const videoPath = stubVideoPath(workspaceDir);
    const assets: RunOutcome['assets'] = {};
    if (encodeNode !== undefined) {
      assets[`${encodeNode.id}:video`] = {
        key: `${encodeNode.id}:video`,
        type: 'video',
        path: videoPath,
        sha256: 'c'.repeat(64),
        bytes: statSync(videoPath).size,
        producedBy: { node: encodeNode.id, kind: encodeNode.kind, kindVersion: '1', inputs: [] },
      };
    }
    return Promise.resolve({ exitCode: 0, state: { nodes }, assets, findings: [] });
  };
}

/**
 * Builds a minimal command context for worker command calls.
 *
 * @param overrides - Context fields to replace.
 * @returns The context.
 */
function workerContext(overrides: Partial<CommandContext> = {}): CommandContext {
  return {
    cwd: workspaceDir,
    env: {},
    repoRoot,
    ...overrides,
  };
}

describe('worker command validation', () => {
  it('refuses an unknown pool and a non-positive slot count', async () => {
    const badPool = await workerCommand({ pool: 'bogus' }, workerContext());
    expect(badPool.findings[0]?.code).toBe('CR-E8001');
    expect(badPool.findings[0]?.message).toContain('bogus');

    const badSlots = await workerCommand({ pool: 'light', slots: 0 }, workerContext());
    expect(badSlots.findings[0]?.code).toBe('CR-E8001');
  });

  it('reports a missing database URL by environment name only', async () => {
    const outcome = await workerCommand({ pool: 'light' }, workerContext());
    expect(outcome.findings[0]?.code).toBe('CR-E9603');
    expect(outcome.findings[0]?.message).toContain('CUTWRIGHT_DATABASE_URL');
  });

  it('wires worker --help and a refusal envelope through runCli', async () => {
    const help = captureCli({ cwd: workspaceDir });
    expect(await runCli(['worker', '--help'], help.io)).toBe(0);
    expect(help.stdoutText()).toContain('--pool');

    const refused = captureCli({ cwd: workspaceDir });
    // A usage error takes the frozen exit code 2 (section 7).
    expect(await runCli(['--json', 'worker', '--pool', 'bogus'], refused.io)).toBe(2);
    const envelope = parseEnvelopeJson(refused.stdoutText());
    expect(envelope.command).toBe('worker');
    expect(envelope.ok).toBe(false);
  });
});

describe('worker events reaching the EventHub (audit #5b M3)', () => {
  it('publishes progress and job-state events under the job project, keeping stderr lines', async () => {
    const hub = new EventHub({
      memberships: new StaticProjectMemberships({ 'viewer-1': ['project-a'] }),
    });
    const received: StoredStreamEvent[] = [];
    const subscription = await hub.subscribe({ userId: 'viewer-1', isAdmin: false }, (stored) => {
      received.push(stored);
    });
    const stderrLines: string[] = [];
    let resolveCalls = 0;
    const wired = wireWorkerEventsToHub({
      eventHub: hub,
      pool: 'light',
      writeErr: (text) => {
        stderrLines.push(text);
      },
      resolveRoute: ({ editId }) => {
        resolveCalls += 1;
        return Promise.resolve({ projectId: 'project-a', editId: editId ?? 'edit-1' });
      },
    });

    wired.onProgress({
      type: 'progress',
      job: 'job-1',
      edit: 'edit-1',
      node: 'encode',
      stage: 'encode',
      done: 5,
      total: 10,
      unit: 'frames',
    });
    wired.onJobEvent({ type: 'job', job: 'job-1', state: 'done' });
    await wired.flush();

    expect(received.map((stored) => stored.projectId)).toEqual(['project-a', 'project-a']);
    expect(received.map((stored) => stored.event)).toEqual([
      expect.objectContaining({ type: 'progress', job: 'job-1', edit: 'edit-1', node: 'encode' }),
      expect.objectContaining({ type: 'job', job: 'job-1', state: 'done', pool: 'light' }),
    ]);
    expect(hub.log.readAfter(0).events).toHaveLength(2);
    expect(stderrLines.join('')).toContain('"type":"progress"');
    expect(stderrLines.join('')).toContain('"type":"job"');
    // One cached route lookup serves both events of the job.
    expect(resolveCalls).toBe(1);
    subscription.unsubscribe();
    hub.close();
  });

  it('still writes stderr and publishes nothing when the job has no project route', async () => {
    const hub = new EventHub({
      memberships: new StaticProjectMemberships({ 'viewer-1': ['project-a'] }),
    });
    const stderrLines: string[] = [];
    const wired = wireWorkerEventsToHub({
      eventHub: hub,
      pool: 'light',
      writeErr: (text) => {
        stderrLines.push(text);
      },
      resolveRoute: () => Promise.resolve(null),
    });

    wired.onProgress({
      type: 'progress',
      job: 'job-unrouted',
      edit: 'edit-1',
      node: 'encode',
      stage: 'encode',
      unit: 'frames',
    });
    wired.onJobEvent({ type: 'job', job: 'job-unrouted', state: 'done' });
    await wired.flush();

    expect(hub.log.readAfter(0).events).toEqual([]);
    expect(stderrLines.join('')).toContain('"type":"progress"');
    expect(stderrLines.join('')).toContain('"type":"job"');
    hub.close();
  });
});

describe('worker CLI executor', () => {
  it('runs the edit through runCommand and returns mirrored node outcomes', async () => {
    writeWorkspaceFixture(workspaceDir);
    writeTextFile(join(workspaceDir, 'footage/fixture.mov'), 'fake footage bytes');
    const stages: string[] = [];
    const executor = createWorkerRunExecutor(
      workerContext({ runExecutor: stubExecutor(), writeErr: () => undefined, json: true }),
    );

    const result = await executor(makeRunJob(workspaceDir), {
      signal: new AbortController().signal,
      slots: 1,
      payload: { editDir: workspaceDir },
      reportProgress: (input) => {
        stages.push(input.stage);
      },
    });

    expect(result.runId).toBeTruthy();
    expect(result.planHash).toMatch(/^[0-9a-f]{64}$/);
    expect(result.nodes.length).toBeGreaterThan(0);
    expect(result.nodes.every((node) => node.status === 'done')).toBe(true);
    // The base reel preset legitimately warns about its camera anchor;
    // no error finding may ride along on a completed run.
    expect((result.findings ?? []).filter((item) => item.severity === 'error')).toEqual([]);
    expect(stages).toContain(result.nodes[0]?.nodeId ?? 'first');
  });

  it('refuses a node over the payload memory cap with CR-E4305 before running', async () => {
    writeWorkspaceFixture(workspaceDir);
    writeTextFile(join(workspaceDir, 'footage/fixture.mov'), 'fake footage bytes');
    const counter = { calls: 0 };
    const executor = createWorkerRunExecutor(
      workerContext({
        runExecutor: stubExecutor(counter),
        writeErr: () => undefined,
        json: true,
      }),
    );

    const result = await executor(makeRunJob(workspaceDir), {
      signal: new AbortController().signal,
      slots: 1,
      payload: { editDir: workspaceDir, memoryBudgetMb: 1 },
      reportProgress: () => undefined,
    });

    expect(counter.calls).toBe(0);
    expect(result.findings?.map((item) => item.code)).toContain('CR-E4305');
  });

  it('surfaces an executor node failure as a finding, not a crash', async () => {
    writeWorkspaceFixture(workspaceDir);
    writeTextFile(join(workspaceDir, 'footage/fixture.mov'), 'fake footage bytes');
    const executor = createWorkerRunExecutor(
      workerContext({
        runExecutor: () => {
          throw new CutwrightError(
            finding('CR-E4304', { message: 'Node "ingest" failed.', data: { node: 'ingest' } }),
          );
        },
        writeErr: () => undefined,
        json: true,
      }),
    );

    const result = await executor(makeRunJob(workspaceDir), {
      signal: new AbortController().signal,
      slots: 1,
      payload: { editDir: workspaceDir },
      reportProgress: () => undefined,
    });

    expect(result.findings?.map((item) => item.code)).toContain('CR-E4304');
    expect(result.nodes.length).toBeGreaterThan(0);
  });
});

const databaseUrl = process.env.CUTWRIGHT_TEST_DATABASE_URL;

describe.skipIf(databaseUrl === undefined)(
  'story-min through a worker on a live PostgreSQL (skipped unless CUTWRIGHT_TEST_DATABASE_URL is set)',
  () => {
    it('runs examples/story-min end to end through a worker against a test database', async () => {
      const schema = `test_${randomBytes(6).toString('hex')}`;
      const client = new pg.Client({ connectionString: databaseUrl });
      await client.connect();
      await client.query(`CREATE SCHEMA "${schema}"`);
      await client.query(`SET search_path TO "${schema}"`);
      for (const migration of readMigrations()) {
        await client.query(migration.sql);
      }
      const database = new Kysely<Database>({
        dialect: new PostgresDialect({
          pool: new pg.Pool({
            connectionString: databaseUrl,
            max: 8,
            options: `-c search_path=${schema}`,
          }),
        }),
      });
      try {
        const userId = randomUUID();
        const workspaceId = randomUUID();
        const projectId = randomUUID();
        const creatorId = randomUUID();
        const formatId = randomUUID();
        const editId = randomUUID();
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
            slug: 'demo2',
            display_name: 'Demo2',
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
            title: 'Minimal story example',
            created_by: userId,
          })
          .execute();

        const editDir = join(workspaceDir, 'story-min');
        await cp(join(repoRoot, 'examples', 'story-min'), editDir, { recursive: true });
        await mkdir(join(editDir, 'footage'), { recursive: true });
        // The stub executor never decodes the footage; runCommand only
        // hashes it, so plain bytes stand in for the synthetic clip.
        writeTextFile(join(editDir, 'footage', 'story-min.mov'), 'fake story footage bytes');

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
        const outcome = await workerCommand(
          { pool: 'light', owner: 'worker-cli-test' },
          workerContext({
            env: { CUTWRIGHT_DATABASE_URL: databaseUrl },
            signal: stop.signal,
            runExecutor: stubExecutor(),
            json: true,
            writeErr: (text) => {
              if (text.includes('"type":"job"') && text.includes('"state":"done"')) {
                stop.abort();
              }
            },
          }),
        );

        expect(outcome.findings.filter((item) => item.severity === 'error')).toEqual([]);
        const job = await database
          .selectFrom('jobs')
          .select('state')
          .where('id', '=', jobId)
          .executeTakeFirstOrThrow();
        expect(job.state).toBe('done');
        const runs = await database
          .selectFrom('runs')
          .select(['id', 'plan_hash'])
          .where('job_id', '=', jobId)
          .execute();
        expect(runs).toHaveLength(1);
        expect(runs[0]?.plan_hash).toMatch(/^[0-9a-f]{64}$/);
        const runNodes = await database
          .selectFrom('run_nodes')
          .select(['node_id', 'status'])
          .where('run_id', '=', runs[0]?.id ?? '')
          .execute();
        expect(runNodes.length).toBeGreaterThan(5);
        expect(runNodes.every((node) => node.status === 'done')).toBe(true);
        const pointer = JSON.parse(
          readFileSync(join(editDir, 'renders', 'current.json'), 'utf8'),
        ) as { finalPath: string };
        expect(pathExists(join(editDir, pointer.finalPath))).toBe(true);
        expect(existsSync(join(editDir, 'renders', 'current.json'))).toBe(true);
      } finally {
        await database.destroy();
        await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
        await client.end();
      }
    }, 120_000);
  },
);
