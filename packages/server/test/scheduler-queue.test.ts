import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DatabaseConnection } from '@cutwright/db';

import { PressureGate, Scheduler } from '../src/index.js';
import { makeJobRow } from './fixtures.js';

/**
 * Scheduler glue tests (P9.04, section 13). They mock the `@cutwright/db`
 * queue functions so each test pins exactly what the scheduler asks the
 * database to do: reclaim before claim, the pressure switch, owner and
 * clock forwarding, cancellation events and ETA persistence. The SQL
 * itself is covered by `@cutwright/db`'s own suites.
 */
const dbMocks = vi.hoisted(() => ({
  cancelJob: vi.fn(),
  claimNextJob: vi.fn(),
  completeJob: vi.fn(),
  failJob: vi.fn(),
  listQueuedJobs: vi.fn(),
  projectSlotSeconds: vi.fn(),
  reclaimExpiredLeases: vi.fn(),
  renewLease: vi.fn(),
  setJobEtaSeconds: vi.fn(),
}));

vi.mock('@cutwright/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cutwright/db')>();
  return { ...actual, ...dbMocks };
});

/**
 * A database handle that must never run a queue query; the only method
 * the scheduler calls directly is the cancellation lookup, which returns
 * the supplied row.
 *
 * @param row - The row the cancellation lookup returns.
 * @returns An unreachable queue handle with a canned cancellation lookup.
 */
function fakeDatabase(row?: { id: string; pool: string; kind: string }): DatabaseConnection {
  return {
    selectFrom: () => ({
      select: () => ({
        where: () => ({ executeTakeFirst: () => Promise.resolve(row) }),
      }),
    }),
  } as unknown as DatabaseConnection;
}

let pressureRoot: string;

beforeEach(async () => {
  vi.clearAllMocks();
  dbMocks.reclaimExpiredLeases.mockResolvedValue({ requeuedJobIds: [], failedJobIds: [] });
  dbMocks.claimNextJob.mockResolvedValue(null);
  dbMocks.cancelJob.mockResolvedValue(false);
  dbMocks.renewLease.mockResolvedValue(false);
  dbMocks.completeJob.mockResolvedValue(false);
  dbMocks.failJob.mockResolvedValue({ outcome: 'not-owned', jobId: 'job-1' });
  dbMocks.listQueuedJobs.mockResolvedValue([]);
  dbMocks.projectSlotSeconds.mockResolvedValue(new Map());
  dbMocks.setJobEtaSeconds.mockResolvedValue(true);
  pressureRoot = await mkdtemp(join(tmpdir(), 'cutwright-scheduler-queue-'));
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
 * Builds a pressure gate with the idle fake PSI files.
 *
 * @returns The gate.
 */
function idleGate(): PressureGate {
  return new PressureGate({ root: pressureRoot });
}

describe('Scheduler claim path', () => {
  it('reclaims expired leases, then claims for the owner with the clock', async () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    const row = makeJobRow({ state: 'leased', lease_owner: 'worker-1' });
    dbMocks.claimNextJob.mockResolvedValue(row);
    const database = fakeDatabase();
    const scheduler = new Scheduler({
      database,
      pressureGate: idleGate(),
      now: () => now,
      slotsByPool: { light: 2 },
    });

    await expect(scheduler.claimNext('light', 'worker-1')).resolves.toBe(row);
    expect(dbMocks.reclaimExpiredLeases).toHaveBeenCalledWith(database, { now });
    expect(dbMocks.claimNextJob).toHaveBeenCalledWith(database, {
      pool: 'light',
      owner: 'worker-1',
      now,
      excludeBackground: false,
      maxActiveSlots: 2,
    });
  });

  it('pauses heavy claims under pressure before any queue query', async () => {
    await writeFile(
      join(pressureRoot, 'pressure', 'cpu'),
      'some avg10=95.00 avg60=0.00 avg300=0.00 total=0\n',
      'utf8',
    );
    const scheduler = new Scheduler({ database: fakeDatabase(), pressureGate: idleGate() });
    await expect(scheduler.claimNext('heavy', 'worker-1')).resolves.toBeNull();
    expect(scheduler.blockedReason()).toContain('cpu');
    expect(dbMocks.reclaimExpiredLeases).not.toHaveBeenCalled();
    expect(dbMocks.claimNextJob).not.toHaveBeenCalled();
  });

  it('still claims light foreground work under pressure, excluding background jobs', async () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    await writeFile(
      join(pressureRoot, 'pressure', 'io'),
      'some avg10=90.00 avg60=0.00 avg300=0.00 total=0\n',
      'utf8',
    );
    const scheduler = new Scheduler({
      database: fakeDatabase(),
      pressureGate: idleGate(),
      now: () => now,
    });
    await scheduler.claimNext('light', 'worker-1');
    expect(dbMocks.reclaimExpiredLeases).toHaveBeenCalled();
    expect(dbMocks.claimNextJob).toHaveBeenCalledWith(expect.anything(), {
      pool: 'light',
      owner: 'worker-1',
      now,
      excludeBackground: true,
      maxActiveSlots: 1,
    });
  });
});

describe('Scheduler lease and outcome forwarding', () => {
  it('renews, completes, fails and reclaims with the scheduler clock', async () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    dbMocks.renewLease.mockResolvedValue(true);
    dbMocks.completeJob.mockResolvedValue(true);
    dbMocks.failJob.mockResolvedValue({ outcome: 'retry', jobId: 'job-1', attempts: 1 });
    const database = fakeDatabase();
    const scheduler = new Scheduler({ database, pressureGate: idleGate(), now: () => now });

    await expect(scheduler.renewLease('job-1', 'worker-1')).resolves.toBe(true);
    expect(dbMocks.renewLease).toHaveBeenCalledWith(database, 'job-1', 'worker-1', { now });

    await expect(scheduler.completeJob('job-1', 'worker-1')).resolves.toBe(true);
    expect(dbMocks.completeJob).toHaveBeenCalledWith(database, 'job-1', 'worker-1');

    await scheduler.failJob('job-1', 'worker-1', 'node crashed');
    expect(dbMocks.failJob).toHaveBeenCalledWith(database, 'job-1', 'worker-1', {
      now,
      reason: 'node crashed',
    });

    await scheduler.failJob('job-1', 'worker-1');
    expect(dbMocks.failJob).toHaveBeenLastCalledWith(database, 'job-1', 'worker-1', { now });

    await scheduler.reclaimExpiredLeases();
    expect(dbMocks.reclaimExpiredLeases).toHaveBeenCalledWith(database, { now });
  });

  it('returns the cancellation stream event with the job pool and kind', async () => {
    dbMocks.cancelJob.mockResolvedValue(true);
    const scheduler = new Scheduler({
      database: fakeDatabase({ id: 'job-1', pool: 'heavy', kind: 'encode' }),
      pressureGate: idleGate(),
    });
    await expect(scheduler.cancelJob('job-1')).resolves.toEqual({
      cancelled: true,
      event: { type: 'job.cancelled', jobId: 'job-1', pool: 'heavy', kind: 'encode' },
    });
  });

  it('returns no event when the job was already final', async () => {
    dbMocks.cancelJob.mockResolvedValue(false);
    const scheduler = new Scheduler({ database: fakeDatabase(), pressureGate: idleGate() });
    await expect(scheduler.cancelJob('job-1')).resolves.toEqual({
      cancelled: false,
      event: null,
    });
  });

  it('falls back to light/unknown when the cancelled row cannot be read', async () => {
    dbMocks.cancelJob.mockResolvedValue(true);
    const scheduler = new Scheduler({ database: fakeDatabase(), pressureGate: idleGate() });
    const result = await scheduler.cancelJob('job-1');
    expect(result.event).toMatchObject({ pool: 'light', kind: 'unknown' });
  });
});

describe('Scheduler ETA refresh', () => {
  it('orders by claim order with debts, divides by slots and stores each ETA', async () => {
    const earlier = new Date('2026-01-01T00:00:00.000Z');
    const later = new Date('2026-01-01T00:00:01.000Z');
    const latest = new Date('2026-01-01T00:00:02.000Z');
    dbMocks.listQueuedJobs.mockResolvedValue([
      makeJobRow({ id: 'job-a1', project_id: 'project-a', created_at: earlier }),
      makeJobRow({ id: 'job-b1', project_id: 'project-b', created_at: later }),
      makeJobRow({ id: 'job-a2', project_id: 'project-a', created_at: latest }),
    ]);
    dbMocks.projectSlotSeconds.mockResolvedValue(
      new Map([
        ['project-a', 100],
        ['project-b', 0],
      ]),
    );
    const scheduler = new Scheduler({
      database: fakeDatabase(),
      pressureGate: idleGate(),
      slotsByPool: { light: 2 },
    });

    const etas = await scheduler.refreshEtas('light', () => 10);
    expect([...etas.entries()]).toEqual([
      ['job-b1', 0],
      ['job-a1', 5],
      ['job-a2', 10],
    ]);
    expect(dbMocks.setJobEtaSeconds).toHaveBeenCalledTimes(3);
    expect(dbMocks.setJobEtaSeconds).toHaveBeenCalledWith(expect.anything(), 'job-b1', 0);
    expect(dbMocks.setJobEtaSeconds).toHaveBeenCalledWith(expect.anything(), 'job-a1', 5);
    expect(dbMocks.setJobEtaSeconds).toHaveBeenCalledWith(expect.anything(), 'job-a2', 10);
    expect(scheduler.slotsFor('light')).toBe(2);
  });
});
