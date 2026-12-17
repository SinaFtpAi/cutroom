import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ClaimOptions, DatabaseConnection, FailJobResult, JobRow } from '@cutwright/db';

import { InMemoryProjectStore, PressureGate, ProjectService, Scheduler } from '../src/index.js';
import { makeJobRow } from './fixtures.js';

/**
 * Scheduler daily-limit integration tests (P9.11): the real scheduler
 * claim path is fed a real `ProjectService`, so the over-limit project
 * predicate reaches `claimNextJob` and a completed job records its
 * slot-seconds back into today's usage.
 */
const queue = vi.hoisted(() => ({
  jobs: [] as JobRow[],
  claims: [] as ClaimOptions[],
}));

vi.mock('@cutwright/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cutwright/db')>();
  return {
    ...actual,
    reclaimExpiredLeases: () => Promise.resolve({ requeuedJobIds: [], failedJobIds: [] }),
    claimNextJob: (_database: DatabaseConnection, options: ClaimOptions) => {
      queue.claims.push(options);
      const blocked = new Set(options.blockedProjectIds ?? []);
      const index = queue.jobs.findIndex(
        (job) =>
          job.pool === options.pool && !(job.project_id !== null && blocked.has(job.project_id)),
      );
      const claimed = index === -1 ? undefined : queue.jobs.splice(index, 1)[0];
      if (claimed === undefined) {
        return Promise.resolve(null);
      }
      return Promise.resolve({
        ...claimed,
        state: 'leased' as const,
        lease_owner: options.owner,
        lease_expires_at: new Date((options.now ?? new Date()).getTime() + 60_000),
      });
    },
    completeJob: () => Promise.resolve(true),
    failJob: (_database: DatabaseConnection, jobId: string): Promise<FailJobResult> =>
      Promise.resolve({
        outcome: 'retry',
        jobId,
        attempts: 1,
        retryDelaySeconds: 20,
        notBefore: new Date('2026-12-14T09:00:20.000Z'),
      }),
  };
});

let pressureRoot: string;

beforeEach(async () => {
  vi.clearAllMocks();
  queue.jobs.splice(0, Infinity);
  queue.claims.splice(0, Infinity);
  pressureRoot = await mkdtemp(join(tmpdir(), 'cutwright-scheduler-daily-limits-'));
  const directory = join(pressureRoot, 'pressure');
  await mkdir(directory, { recursive: true });
  const idle = 'some avg10=0.00 avg60=0.00 avg300=0.00 total=0\n';
  for (const resource of ['cpu', 'memory', 'io']) {
    await writeFile(join(directory, resource), idle, 'utf8');
  }
});

afterEach(async () => {
  await rm(pressureRoot, { recursive: true, force: true });
});

/**
 * Builds the idle pressure gate over the temp PSI files.
 *
 * @returns The gate.
 */
function idleGate(): PressureGate {
  return new PressureGate({ root: pressureRoot });
}

describe('Scheduler.claimNext daily limits (P9.11)', () => {
  it('skips an over-limit project job and claims another project through the real scheduler', async () => {
    const now = new Date('2026-12-14T09:00:00.000Z');
    const projects = new ProjectService({
      store: new InMemoryProjectStore(),
      now: () => now,
    });
    const over = await projects.createProject({
      name: 'Over project',
      dailySlotSeconds: 600,
      createdBy: 'user-owner',
    });
    const other = await projects.createProject({
      name: 'Other project',
      dailySlotSeconds: 3600,
      createdBy: 'user-owner',
    });
    await projects.recordSlotUsage(over.id, 900);
    queue.jobs.push(
      makeJobRow({
        id: 'job-over',
        pool: 'render',
        project_id: over.id,
        priority: 3,
        not_before: now,
      }),
      makeJobRow({
        id: 'job-other',
        pool: 'render',
        project_id: other.id,
        priority: 0,
        not_before: now,
      }),
    );
    const scheduler = new Scheduler({
      database: {} as unknown as DatabaseConnection,
      pressureGate: idleGate(),
      now: () => now,
      dailyLimits: projects,
    });

    const claimed = await scheduler.claimNext('render', 'worker-1');
    expect(claimed?.id).toBe('job-other');
    expect(queue.claims[0]?.blockedProjectIds).toEqual([over.id]);

    // Only the spent project's job remains: nothing claims, with no error.
    await expect(scheduler.claimNext('render', 'worker-2')).resolves.toBeNull();
    expect(queue.claims[1]?.blockedProjectIds).toEqual([over.id]);
  });

  it('records the finished job slot-seconds into today usage, and the UTC day resets the limit', async () => {
    let now = new Date('2026-12-14T09:00:00.000Z');
    const projects = new ProjectService({
      store: new InMemoryProjectStore(),
      now: () => now,
    });
    const project = await projects.createProject({
      name: 'Series',
      dailySlotSeconds: 30,
      createdBy: 'user-owner',
    });
    await projects.recordSlotUsage(project.id, 30);
    queue.jobs.push(
      makeJobRow({
        id: 'job-1',
        pool: 'light',
        project_id: project.id,
        not_before: now,
      }),
    );
    const scheduler = new Scheduler({
      database: {} as unknown as DatabaseConnection,
      pressureGate: idleGate(),
      now: () => now,
      dailyLimits: projects,
    });

    // Spent project waits.
    await expect(scheduler.claimNext('light', 'worker-1')).resolves.toBeNull();
    expect(queue.claims[0]?.blockedProjectIds).toEqual([project.id]);

    // The next UTC day clears the limit; the job claims and records 45 s.
    now = new Date('2026-12-15T00:00:00.000Z');
    const claimed = await scheduler.claimNext('light', 'worker-1');
    expect(claimed?.id).toBe('job-1');
    expect(queue.claims[1]?.blockedProjectIds).toEqual([]);
    now = new Date('2026-12-15T00:00:45.000Z');
    await expect(scheduler.completeJob('job-1', 'worker-1')).resolves.toBe(true);
    expect(await projects.dailyUsageSeconds(project.id)).toBe(45);
  });

  it('records the failed attempt slot-seconds before retrying', async () => {
    let now = new Date('2026-12-14T09:00:00.000Z');
    const projects = new ProjectService({
      store: new InMemoryProjectStore(),
      now: () => now,
    });
    const project = await projects.createProject({
      name: 'Series',
      dailySlotSeconds: 3600,
      createdBy: 'user-owner',
    });
    queue.jobs.push(
      makeJobRow({
        id: 'job-fail',
        pool: 'light',
        project_id: project.id,
        not_before: now,
      }),
    );
    const scheduler = new Scheduler({
      database: {} as unknown as DatabaseConnection,
      pressureGate: idleGate(),
      now: () => now,
      dailyLimits: projects,
    });

    expect((await scheduler.claimNext('light', 'worker-1'))?.id).toBe('job-fail');
    now = new Date('2026-12-14T09:00:25.000Z');
    const outcome = await scheduler.failJob('job-fail', 'worker-1', 'synthetic failure');
    expect(outcome.outcome).toBe('retry');
    expect(await projects.dailyUsageSeconds(project.id)).toBe(25);
  });
});
