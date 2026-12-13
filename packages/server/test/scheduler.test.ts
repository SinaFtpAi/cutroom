import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely';
import { describe, expect, it } from 'vitest';

import type { Database } from '@cutroom/db';

import {
  PressureGate,
  Scheduler,
  computeFairShareDebts,
  selectNextQueuedJob,
} from '../src/index.js';
import type { QueueJobView } from '../src/index.js';

/**
 * Scheduler simulation tests (P9.04): an hour of equal-priority work for
 * two projects must share slot-time fairly; urgent work jumps the queue;
 * background work waits for foreground work; pressure stops heavy and
 * background claims while already-running jobs are left alone.
 */
let jobCounter = 0;

/**
 * Builds one queued job view.
 *
 * @param overrides - Fields to replace.
 * @returns The job view.
 */
function makeJob(overrides: Partial<QueueJobView> = {}): QueueJobView {
  jobCounter += 1;
  return {
    id: `job-${String(jobCounter)}`,
    pool: 'light',
    kind: 'transcribe',
    state: 'queued',
    background: false,
    priority: 1,
    deadline: null,
    projectId: 'project-a',
    notBefore: new Date('2026-01-01T00:00:00.000Z'),
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

/**
 * Builds a dummy database that returns no rows, for Scheduler tests that
 * must stop before touching the database (pressure-blocked claims).
 *
 * @returns A Kysely instance over the dummy driver.
 */
function dummyDatabase(): Kysely<Database> {
  return new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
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
      );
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
    expect(selectNextQueuedJob([normal, urgent], { pool: 'light', now })?.id).toBe(urgent.id);
  });

  it('never runs background work while foreground work waits', () => {
    const background = makeJob({ background: true, createdAt: new Date('2026-01-01T00:00:00Z') });
    const foreground = makeJob({
      background: false,
      createdAt: new Date('2026-01-01T00:30:00Z'),
    });
    expect(selectNextQueuedJob([background, foreground], { pool: 'light', now })?.id).toBe(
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
    const pressureRoot = await mkdtemp(join(tmpdir(), 'cutroom-scheduler-pressure-'));
    try {
      const pressureBody = 'some avg10=95.00 avg60=1 total=1\nfull avg10=0 total=0\n';
      await writeFile(join(pressureRoot, 'cpu'), pressureBody, 'utf8');
      await writeFile(join(pressureRoot, 'memory'), pressureBody.replace('95.00', '0.00'), 'utf8');
      await writeFile(join(pressureRoot, 'io'), pressureBody.replace('95.00', '0.00'), 'utf8');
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
