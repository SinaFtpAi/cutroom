import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import type { ClaimOptions, DatabaseConnection, JobRow } from '@cutwright/db';

import {
  PressureGate,
  Scheduler,
  computeFairShareDebts,
  selectNextQueuedJob,
} from '../src/index.js';
import type { QueueJobView } from '../src/index.js';
import { makeJobView as makeJob } from './fixtures.js';

/**
 * Scheduler simulation tests (P9.04): an hour of equal-priority work for
 * two projects must share slot-time fairly; urgent work jumps the queue;
 * background work waits for foreground work; pressure stops heavy and
 * background claims while already-running jobs are left alone.
 */

/**
 * An in-memory pool behind the scheduler's claim: the fake
 * `claimNextJob` leases queued jobs and, like the real claim SQL,
 * refuses once live leases reach `maxActiveSlots`. Every claim's
 * options are recorded so a test can see what the scheduler passed.
 */
const fakeQueue = vi.hoisted(() => ({
  queued: [] as string[],
  leased: [] as string[],
  claims: [] as ClaimOptions[],
}));

vi.mock('@cutwright/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cutwright/db')>();
  return {
    ...actual,
    reclaimExpiredLeases: () => Promise.resolve({ requeuedJobIds: [], failedJobIds: [] }),
    claimNextJob: (_database: DatabaseConnection, options: ClaimOptions) => {
      fakeQueue.claims.push(options);
      const slotsFull =
        options.maxActiveSlots !== undefined && fakeQueue.leased.length >= options.maxActiveSlots;
      const nextId = fakeQueue.queued[0];
      if (slotsFull || nextId === undefined) {
        return Promise.resolve(null);
      }
      fakeQueue.queued.shift();
      fakeQueue.leased.push(nextId);
      return Promise.resolve({ id: nextId, pool: options.pool, state: 'leased' } as JobRow);
    },
  };
});

/**
 * A database handle that must never be called: the pressure and
 * validation tests stop before any queue query runs. The cast is sound
 * for those paths only; a test that reaches a query needs a real
 * database (see `queue-live.test.ts` in `@cutwright/db`).
 *
 * @returns An unreachable database handle.
 */
function dummyDatabase(): DatabaseConnection {
  return {} as unknown as DatabaseConnection;
}

describe('simulated hour: fair share between two equal-priority projects', () => {
  it('gives each project slot-time within 20 percent, alternating', () => {
    const durationSeconds = 10;
    const jobsPerProject = 200;
    const createdAt = new Date('2026-01-01T00:00:00.000Z');
    const pending: { view: QueueJobView; projectId: string }[] = [];
    // Project A's jobs are all older, so fair share (not age) must alternate.
    for (let index = 0; index < jobsPerProject; index += 1) {
      pending.push({
        view: makeJob({
          projectId: 'project-a',
          createdAt: new Date(createdAt.getTime() + index * 1000),
          notBefore: createdAt,
        }),
        projectId: 'project-a',
      });
    }
    for (let index = 0; index < jobsPerProject; index += 1) {
      pending.push({
        view: makeJob({
          projectId: 'project-b',
          createdAt: new Date(createdAt.getTime() + (1000 + index) * 1000),
          notBefore: createdAt,
        }),
        projectId: 'project-b',
      });
    }

    const slotSeconds = new Map<string, number>([
      ['project-a', 0],
      ['project-b', 0],
    ]);
    const completionOrder: string[] = [];
    let simulatedNow = createdAt;
    while (pending.length > 0) {
      const debts = computeFairShareDebts(slotSeconds, ['project-a', 'project-b']);
      const next = selectNextQueuedJob(
        pending.map((entry) => entry.view),
        { pool: 'light', now: simulatedNow, fairShareDebt: debts },
      ).job;
      if (next === undefined) {
        throw new Error('simulation stalled: jobs remain but none were claimable');
      }
      const pendingIndex = pending.findIndex((entry) => entry.view.id === next.id);
      const entry = pending[pendingIndex];
      if (entry === undefined) {
        throw new Error('simulation stalled: selected job left the pending list');
      }
      pending.splice(pendingIndex, 1);
      completionOrder.push(entry.projectId);
      slotSeconds.set(entry.projectId, (slotSeconds.get(entry.projectId) ?? 0) + durationSeconds);
      simulatedNow = new Date(simulatedNow.getTime() + durationSeconds * 1000);
    }

    const projectASeconds = slotSeconds.get('project-a') ?? 0;
    const projectBSeconds = slotSeconds.get('project-b') ?? 0;
    const totalSeconds = projectASeconds + projectBSeconds;
    expect(totalSeconds).toBe(400 * durationSeconds);
    expect(Math.abs(projectASeconds - totalSeconds / 2) / (totalSeconds / 2)).toBeLessThanOrEqual(
      0.2,
    );
    for (let index = 1; index < completionOrder.length; index += 1) {
      expect(completionOrder[index]).not.toBe(completionOrder[index - 1]);
    }
  });
});

describe('urgent and background rules through the pure selector', () => {
  const now = new Date('2026-01-01T01:00:00.000Z');

  it('claims an urgent job next', () => {
    const normal = makeJob({ priority: 1, createdAt: new Date('2026-01-01T00:00:00Z') });
    const urgent = makeJob({ priority: 3, createdAt: new Date('2026-01-01T00:30:00Z') });
    expect(selectNextQueuedJob([normal, urgent], { pool: 'light', now }).job?.id).toBe(urgent.id);
  });

  it('never runs background work while foreground work waits', () => {
    const background = makeJob({ background: true, createdAt: new Date('2026-01-01T00:00:00Z') });
    const foreground = makeJob({
      background: false,
      createdAt: new Date('2026-01-01T00:30:00Z'),
    });
    expect(selectNextQueuedJob([background, foreground], { pool: 'light', now }).job?.id).toBe(
      foreground.id,
    );
  });
});

describe('Scheduler with pressure', () => {
  it('claims no heavy job while CPU pressure is above threshold', async () => {
    // Fake PSI files above the CPU threshold: the scheduler must refuse
    // the heavy claim before touching the queue (the dummy database
    // would return a job-less result either way, so pair this with the
    // reason check below to prove the pressure path ran).
    const pressureRoot = await mkdtemp(join(tmpdir(), 'cutwright-scheduler-pressure-'));
    try {
      const pressureBody = 'some avg10=95.00 avg60=1 total=1\nfull avg10=0 total=0\n';
      const pressureDirectory = join(pressureRoot, 'pressure');
      await mkdir(pressureDirectory, { recursive: true });
      await writeFile(join(pressureDirectory, 'cpu'), pressureBody, 'utf8');
      await writeFile(
        join(pressureDirectory, 'memory'),
        pressureBody.replace('95.00', '0.00'),
        'utf8',
      );
      await writeFile(join(pressureDirectory, 'io'), pressureBody.replace('95.00', '0.00'), 'utf8');
      const gate = new PressureGate({ root: pressureRoot });
      const scheduler = new Scheduler({ database: dummyDatabase(), pressureGate: gate });
      await expect(scheduler.claimNext('heavy', 'worker-1')).resolves.toBeNull();
      expect(scheduler.blockedReason()).toContain('cpu');
    } finally {
      await rm(pressureRoot, { recursive: true, force: true });
    }
  });

  it('validates pool slots at construction with CR-E9602', () => {
    expect(
      () => new Scheduler({ database: dummyDatabase(), slotsByPool: { heavy: 0 } }),
    ).toThrowError(/CR-E9602|Scheduler configuration/);
  });
});

describe('Scheduler pool slot cap', () => {
  /**
   * Builds a pressure gate reading calm PSI files, so the claim path
   * runs without depending on the host's real pressure.
   *
   * @param root - Folder to write the fake `pressure` files under.
   * @returns The gate.
   */
  async function calmGate(root: string): Promise<PressureGate> {
    const pressureDirectory = join(root, 'pressure');
    await mkdir(pressureDirectory, { recursive: true });
    const calmBody = 'some avg10=0.00 avg60=0 total=0\nfull avg10=0 total=0\n';
    for (const resource of ['cpu', 'memory', 'io']) {
      await writeFile(join(pressureDirectory, resource), calmBody, 'utf8');
    }
    return new PressureGate({ root });
  }

  it('refuses a second claim once the pool holds its slots of live leases', async () => {
    const pressureRoot = await mkdtemp(join(tmpdir(), 'cutwright-scheduler-slots-'));
    try {
      fakeQueue.queued.splice(0, Infinity, 'job-1', 'job-2', 'job-3');
      fakeQueue.leased.splice(0, Infinity);
      fakeQueue.claims.splice(0, Infinity);
      const scheduler = new Scheduler({
        database: dummyDatabase(),
        slotsByPool: { render: 1, light: 2 },
        pressureGate: await calmGate(pressureRoot),
      });
      await expect(scheduler.claimNext('render', 'worker-1')).resolves.toMatchObject({
        id: 'job-1',
      });
      // A second worker asks while the first job still holds its lease.
      await expect(scheduler.claimNext('render', 'worker-2')).resolves.toBeNull();
      expect(fakeQueue.leased).toEqual(['job-1']);
      expect(fakeQueue.claims.map((claim) => [claim.pool, claim.maxActiveSlots])).toEqual([
        ['render', 1],
        ['render', 1],
      ]);
      // A pool with more slots takes more work before it refuses.
      await expect(scheduler.claimNext('light', 'worker-3')).resolves.toMatchObject({
        id: 'job-2',
      });
      await expect(scheduler.claimNext('light', 'worker-4')).resolves.toBeNull();
      expect(fakeQueue.claims.at(-1)?.maxActiveSlots).toBe(2);
    } finally {
      await rm(pressureRoot, { recursive: true, force: true });
    }
  });
});
