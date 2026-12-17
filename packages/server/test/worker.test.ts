import { rm } from 'node:fs/promises';

import { afterEach, describe, expect, it } from 'vitest';

import { CutwrightError, EXECUTOR_INTERRUPTED_CODE, finding } from '@cutwright/core';
import type { JobRow } from '@cutwright/db';

import { Worker } from '../src/index.js';
import type {
  RunMirrorRecord,
  WorkerJobExecutor,
  WorkerProgressEvent,
  WorkerSchedulerPort,
  WorkerStreamEvent,
} from '../src/index.js';
import { InMemoryIntakeStore, IntakeService } from '../src/intake/index.js';
import type { IntakeJob } from '../src/intake/index.js';
import { FakeScheduler, makeEditDir, makeFakeClock, makePlanExecutor } from './worker-fixtures.js';

/**
 * Worker tests (P9.05) against an in-memory scheduler: claim and
 * complete through the real executor, progress throttling to the
 * frozen section 12 shape, lease renewal and loss, SIGTERM release,
 * kill-and-resume without redoing finished nodes, a memory-cap
 * refusal becoming a finding and a failed job (never a dead worker),
 * and invalid payloads. The live suite proves the same flows against
 * PostgreSQL.
 */

/** Scratch edit directories to remove after each test. */
const scratchDirs: string[] = [];

/**
 * Creates a scratch edit directory tracked for cleanup.
 *
 * @returns The directory.
 */
async function scratchEditDir(): Promise<string> {
  const editDir = await makeEditDir();
  scratchDirs.push(editDir);
  return editDir;
}

afterEach(async () => {
  await Promise.all(
    scratchDirs.splice(0).map(async (dir) => {
      await rm(dir, { recursive: true, force: true });
    }),
  );
});

/**
 * Builds one run job row for the fake scheduler.
 *
 * @param overrides - Fields to replace.
 * @returns The job row.
 */
function makeRunJob(overrides: Partial<JobRow> = {}): JobRow {
  return {
    id: 'job-1',
    pool: 'light',
    kind: 'run',
    edit_id: 'edit-1',
    project_id: 'project-a',
    priority: 1,
    deadline: null,
    background: false,
    payload: {},
    state: 'queued',
    attempts: 0,
    lease_owner: null,
    lease_expires_at: null,
    not_before: new Date('2026-01-01T00:00:00.000Z'),
    eta_seconds: null,
    created_at: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

/**
 * Waits for one condition with a deadline.
 *
 * @param condition - Returns true when met.
 * @param label - What is being waited for.
 */
async function waitFor(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await new Promise((resolvePromise) => {
      setTimeout(resolvePromise, 5);
    });
  }
}

/**
 * A mirror port that records every run it is handed.
 */
class RecordingMirror {
  /** Records handed to the mirror, in order. */
  readonly records: RunMirrorRecord[] = [];

  /**
   * Records one mirrored run.
   *
   * @param record - The run record.
   */
  recordRun(record: RunMirrorRecord): Promise<void> {
    this.records.push(record);
    return Promise.resolve();
  }
}

describe('Worker run completion', () => {
  it('claims a run job, executes it, mirrors run state and completes it', async () => {
    const clock = makeFakeClock();
    const editDir = await scratchEditDir();
    const scheduler = new FakeScheduler(clock);
    scheduler.enqueue(makeRunJob({ payload: { editDir } }));
    const mirror = new RecordingMirror();
    const progressEvents: WorkerProgressEvent[] = [];
    const streamEvents: WorkerStreamEvent[] = [];
    const stop = new AbortController();
    const worker = new Worker({
      pool: 'light',
      owner: 'worker-test',
      scheduler,
      executor: makePlanExecutor({ executions: new Map(), now: clock.now }),
      mirror,
      releaseJob: (jobId, owner) => scheduler.releaseJob(jobId, owner),
      signal: stop.signal,
      now: clock.now,
      pollIntervalMs: 2,
      onProgress: (event) => {
        progressEvents.push(event);
      },
      onJobEvent: (event) => {
        streamEvents.push(event);
        if (event.state === 'done') {
          stop.abort();
        }
      },
    });

    const summary = await worker.run();

    expect(scheduler.storedJob('job-1')?.state).toBe('done');
    expect(summary.outcomes).toHaveLength(1);
    expect(summary.outcomes[0]?.outcome).toBe('done');
    expect(summary.outcomes[0]?.jobId).toBe('job-1');
    expect(mirror.records).toHaveLength(1);
    const mirrored = mirror.records[0];
    expect(mirrored?.editId).toBe('edit-1');
    expect(mirrored?.jobId).toBe('job-1');
    expect(mirrored?.planHash).toMatch(/^[0-9a-f]{64}$/);
    expect(mirrored?.nodes.map((node) => [node.nodeId, node.status])).toEqual([
      ['first', 'done'],
      ['second', 'done'],
    ]);
    expect(streamEvents).toContainEqual({ type: 'job', job: 'job-1', state: 'done' });
    // Every emitted progress event carries the frozen section 12 shape.
    for (const event of progressEvents) {
      expect(event.type).toBe('progress');
      expect(event.job).toBe('job-1');
      expect(event.edit).toBe('edit-1');
      expect(event.node).toBeTruthy();
      expect(event.stage).toBeTruthy();
      expect(event.unit).toBe('frames');
    }
    expect(progressEvents.some((event) => event.node === 'second')).toBe(true);
  });

  it('throttles progress to at most one event per 0.5 s and coalesces the rest', async () => {
    const clock = makeFakeClock();
    const editDir = await scratchEditDir();
    const scheduler = new FakeScheduler(clock);
    scheduler.enqueue(makeRunJob({ payload: { editDir } }));
    const progressEvents: WorkerProgressEvent[] = [];
    const stop = new AbortController();
    const executor: WorkerJobExecutor = (_job, ctx) => {
      ctx.reportProgress({ stage: 'second', node: 'second', done: 10, total: 100, unit: 'frames' });
      // Same fake instant: these coalesce into the pending slot.
      ctx.reportProgress({ stage: 'second', node: 'second', done: 20, total: 100, unit: 'frames' });
      ctx.reportProgress({ stage: 'second', node: 'second', done: 30, total: 100, unit: 'frames' });
      clock.advance(600);
      ctx.reportProgress({ stage: 'second', node: 'second', done: 40, total: 100, unit: 'frames' });
      clock.advance(5000);
      ctx.reportProgress({ stage: 'second', node: 'second', done: 50, total: 100, unit: 'frames' });
      return Promise.resolve({
        runId: 'manual-run',
        planHash: 'b'.repeat(64),
        nodes: [{ nodeId: 'second', kind: 'fake-second', status: 'done' }],
      });
    };
    const worker = new Worker({
      pool: 'light',
      owner: 'worker-test',
      scheduler,
      executor,
      mirror: new RecordingMirror(),
      releaseJob: (jobId, owner) => scheduler.releaseJob(jobId, owner),
      signal: stop.signal,
      now: clock.now,
      pollIntervalMs: 2,
      onProgress: (event) => {
        progressEvents.push(event);
      },
      onJobEvent: () => {
        stop.abort();
      },
    });

    await worker.run();

    // First report emits at once; the 20 and 30 reports inside the
    // 0.5 s window coalesce away; at +600 ms the 40 report emits with
    // a rate of 40 frames over 0.6 s and an ETA from the remainder.
    expect(progressEvents.map((event) => event.done)).toEqual([10, 40, 50]);
    const secondEvent = progressEvents[1];
    expect(secondEvent?.rate).toBeCloseTo(40 / 0.6, 5);
    expect(secondEvent?.etaSeconds).toBeCloseTo(60 / (40 / 0.6), 5);
  });
});

describe('Worker leases', () => {
  it('renews the lease while a job runs and stops renewing after it ends', async () => {
    const clock = makeFakeClock();
    const editDir = await scratchEditDir();
    const scheduler = new FakeScheduler(clock);
    scheduler.enqueue(makeRunJob({ payload: { editDir } }));
    let openGate: () => void = () => undefined;
    const gate = new Promise<void>((resolvePromise) => {
      openGate = () => {
        resolvePromise();
      };
    });
    const stop = new AbortController();
    const worker = new Worker({
      pool: 'light',
      owner: 'worker-test',
      scheduler,
      executor: makePlanExecutor({
        executions: new Map(),
        secondNode: 'gate-first',
        gate,
        now: clock.now,
      }),
      mirror: new RecordingMirror(),
      releaseJob: (jobId, owner) => scheduler.releaseJob(jobId, owner),
      signal: stop.signal,
      now: clock.now,
      pollIntervalMs: 2,
      renewIntervalMs: 5,
      onJobEvent: () => {
        stop.abort();
      },
    });

    const running = worker.run();
    await waitFor(
      () => (scheduler.renewalsByJobId.get('job-1') ?? 0) >= 2,
      'lease renewals while the gate holds',
    );
    openGate();
    await running;

    expect(scheduler.storedJob('job-1')?.state).toBe('done');
    const renewalsAtEnd = scheduler.renewalsByJobId.get('job-1') ?? 0;
    await new Promise((resolvePromise) => {
      setTimeout(resolvePromise, 30);
    });
    expect(scheduler.renewalsByJobId.get('job-1') ?? 0).toBe(renewalsAtEnd);
  });

  it('stops without touching the job when the lease is lost', async () => {
    const clock = makeFakeClock();
    const editDir = await scratchEditDir();
    const scheduler = new FakeScheduler(clock);
    scheduler.enqueue(makeRunJob({ payload: { editDir } }));
    const stop = new AbortController();
    const mirror = new RecordingMirror();
    const worker = new Worker({
      pool: 'light',
      owner: 'worker-test',
      scheduler,
      executor: makePlanExecutor({
        executions: new Map(),
        secondNode: 'block-until-abort',
        now: clock.now,
      }),
      mirror,
      releaseJob: (jobId, owner) => scheduler.releaseJob(jobId, owner),
      signal: stop.signal,
      now: clock.now,
      pollIntervalMs: 2,
      renewIntervalMs: 5,
    });

    const running = worker.run();
    await waitFor(() => (scheduler.renewalsByJobId.get('job-1') ?? 0) >= 1, 'first renewal');
    // Another owner takes the job over: our renewals now fail.
    const stored = scheduler.storedJob('job-1');
    expect(stored?.lease_owner).toBe('worker-test');
    scheduler.enqueue({
      ...(stored ?? makeRunJob()),
      lease_owner: 'worker-other',
      lease_expires_at: new Date(clock.nowMs + 60_000),
    });
    stop.abort();
    const summary = await running;

    expect(summary.outcomes).toEqual([
      expect.objectContaining({ jobId: 'job-1', outcome: 'lease-lost' }),
    ]);
    // The job stays with its new owner: no complete, fail or release.
    const after = scheduler.storedJob('job-1');
    expect(after?.state).toBe('leased');
    expect(after?.lease_owner).toBe('worker-other');
    expect(after?.attempts).toBe(0);
  });
});

describe('Worker free-slot polling (audit #5b M1)', () => {
  it('claims a newly enqueued job in a free slot while another slot still runs', async () => {
    const clock = makeFakeClock();
    const editDir = await scratchEditDir();
    const scheduler = new FakeScheduler(clock);
    scheduler.enqueue(makeRunJob({ id: 'job-1', payload: { editDir } }));
    let openGate: () => void = () => undefined;
    const gate = new Promise<void>((resolvePromise) => {
      openGate = () => {
        resolvePromise();
      };
    });
    const startedJobIds: string[] = [];
    const executor: WorkerJobExecutor = async (job, ctx) => {
      startedJobIds.push(job.id);
      if (job.id === 'job-1') {
        await new Promise<void>((resolvePromise) => {
          void gate.then(resolvePromise);
          ctx.signal.addEventListener(
            'abort',
            () => {
              resolvePromise();
            },
            { once: true },
          );
        });
      }
      return {
        nodes: [{ nodeId: 'only', kind: 'fake', status: 'done' }],
        planHash: 'a'.repeat(64),
      };
    };
    const stop = new AbortController();
    const worker = new Worker({
      pool: 'light',
      owner: 'worker-test',
      slots: 2,
      scheduler,
      executor,
      mirror: new RecordingMirror(),
      releaseJob: (jobId, owner) => scheduler.releaseJob(jobId, owner),
      signal: stop.signal,
      now: clock.now,
      pollIntervalMs: 5,
      renewIntervalMs: 60_000,
      onJobEvent: (event) => {
        if (event.job === 'job-1' && event.state === 'done') {
          stop.abort();
        }
      },
    });

    const running = worker.run();
    await waitFor(() => startedJobIds.includes('job-1'), 'job-1 to start in slot 1');
    scheduler.enqueue(
      makeRunJob({
        id: 'job-2',
        payload: { editDir },
        created_at: new Date('2026-01-01T00:01:00.000Z'),
      }),
    );
    await waitFor(
      () => scheduler.storedJob('job-2')?.state === 'done',
      'job-2 to finish in the free slot while job-1 still runs',
    );

    expect(startedJobIds).toContain('job-2');
    expect(scheduler.storedJob('job-1')?.state).toBe('leased');
    openGate();
    const summary = await running;

    expect(summary.outcomes.map((outcome) => [outcome.jobId, outcome.outcome])).toEqual([
      ['job-2', 'done'],
      ['job-1', 'done'],
    ]);
  });
});

describe('Worker lease renewal failures (audit #5b M2)', () => {
  it('retries after one transient renewLease throw without killing the job', async () => {
    const clock = makeFakeClock();
    const editDir = await scratchEditDir();
    const scheduler = new FakeScheduler(clock);
    scheduler.enqueue(makeRunJob({ payload: { editDir } }));
    let renewAttempts = 0;
    const flakyScheduler: WorkerSchedulerPort = {
      claimNext: (pool, owner) => scheduler.claimNext(pool, owner),
      renewLease: async (jobId, owner) => {
        renewAttempts += 1;
        if (renewAttempts === 1) {
          throw new Error('transient database error');
        }
        return await scheduler.renewLease(jobId, owner);
      },
      completeJob: (jobId, owner) => scheduler.completeJob(jobId, owner),
      failJob: (jobId, owner, reason) => scheduler.failJob(jobId, owner, reason),
    };
    let openGate: () => void = () => undefined;
    const gate = new Promise<void>((resolvePromise) => {
      openGate = () => {
        resolvePromise();
      };
    });
    let executorAborted = false;
    const executor: WorkerJobExecutor = async (_job, ctx) => {
      await new Promise<void>((resolvePromise, rejectPromise) => {
        void gate.then(resolvePromise);
        ctx.signal.addEventListener(
          'abort',
          () => {
            executorAborted = true;
            rejectPromise(new Error('executor aborted'));
          },
          { once: true },
        );
      });
      return {
        nodes: [{ nodeId: 'only', kind: 'fake', status: 'done' }],
        planHash: 'a'.repeat(64),
      };
    };
    const stop = new AbortController();
    const worker = new Worker({
      pool: 'light',
      owner: 'worker-test',
      scheduler: flakyScheduler,
      executor,
      mirror: new RecordingMirror(),
      releaseJob: (jobId, owner) => scheduler.releaseJob(jobId, owner),
      signal: stop.signal,
      now: clock.now,
      pollIntervalMs: 5,
      renewIntervalMs: 5,
      leaseMs: 1000,
      onJobEvent: () => {
        stop.abort();
      },
    });

    const running = worker.run();
    await waitFor(
      () => renewAttempts >= 2 && (scheduler.renewalsByJobId.get('job-1') ?? 0) >= 1,
      'a successful renewal after the transient throw',
    );
    expect(executorAborted).toBe(false);
    expect(scheduler.storedJob('job-1')?.state).toBe('leased');
    openGate();
    const summary = await running;

    expect(summary.outcomes).toEqual([
      expect.objectContaining({ jobId: 'job-1', outcome: 'done' }),
    ]);
    expect(scheduler.storedJob('job-1')?.state).toBe('done');
  });

  it('aborts cleanly when renewLease returns false', async () => {
    const clock = makeFakeClock();
    const editDir = await scratchEditDir();
    const scheduler = new FakeScheduler(clock);
    scheduler.enqueue(makeRunJob({ payload: { editDir } }));
    let completeCalls = 0;
    let failCalls = 0;
    const refusingScheduler: WorkerSchedulerPort = {
      claimNext: (pool, owner) => scheduler.claimNext(pool, owner),
      renewLease: () => Promise.resolve(false),
      completeJob: async (jobId, owner) => {
        completeCalls += 1;
        return await scheduler.completeJob(jobId, owner);
      },
      failJob: async (jobId, owner, reason) => {
        failCalls += 1;
        return await scheduler.failJob(jobId, owner, reason);
      },
    };
    let executorAborted = false;
    const executor: WorkerJobExecutor = (_job, ctx) =>
      new Promise((_resolvePromise, rejectPromise) => {
        ctx.signal.addEventListener(
          'abort',
          () => {
            executorAborted = true;
            rejectPromise(new Error('executor aborted'));
          },
          { once: true },
        );
      });
    const stop = new AbortController();
    const worker = new Worker({
      pool: 'light',
      owner: 'worker-test',
      scheduler: refusingScheduler,
      executor,
      mirror: new RecordingMirror(),
      releaseJob: (jobId, owner) => scheduler.releaseJob(jobId, owner),
      signal: stop.signal,
      now: clock.now,
      pollIntervalMs: 5,
      renewIntervalMs: 5,
    });

    const running = worker.run();
    await waitFor(() => executorAborted, 'the executor to abort on lease loss');
    stop.abort();
    const summary = await running;

    expect(summary.outcomes).toEqual([
      expect.objectContaining({ jobId: 'job-1', outcome: 'lease-lost' }),
    ]);
    expect(completeCalls).toBe(0);
    expect(failCalls).toBe(0);
    const stored = scheduler.storedJob('job-1');
    expect(stored?.state).toBe('leased');
    expect(stored?.attempts).toBe(0);
  });

  it('aborts only when renewal errors persist past the lease deadline', async () => {
    const clock = makeFakeClock();
    const editDir = await scratchEditDir();
    const scheduler = new FakeScheduler(clock);
    scheduler.enqueue(makeRunJob({ payload: { editDir } }));
    let renewAttempts = 0;
    const failingScheduler: WorkerSchedulerPort = {
      claimNext: (pool, owner) => scheduler.claimNext(pool, owner),
      renewLease: () => {
        renewAttempts += 1;
        return Promise.reject(new Error('database still down'));
      },
      completeJob: (jobId, owner) => scheduler.completeJob(jobId, owner),
      failJob: (jobId, owner, reason) => scheduler.failJob(jobId, owner, reason),
    };
    let executorAborted = false;
    const executor: WorkerJobExecutor = (_job, ctx) =>
      new Promise((_resolvePromise, rejectPromise) => {
        ctx.signal.addEventListener(
          'abort',
          () => {
            executorAborted = true;
            rejectPromise(new Error('executor aborted'));
          },
          { once: true },
        );
      });
    const stop = new AbortController();
    const worker = new Worker({
      pool: 'light',
      owner: 'worker-test',
      scheduler: failingScheduler,
      executor,
      mirror: new RecordingMirror(),
      releaseJob: (jobId, owner) => scheduler.releaseJob(jobId, owner),
      signal: stop.signal,
      now: clock.now,
      pollIntervalMs: 5,
      renewIntervalMs: 5,
      leaseMs: 100,
    });

    const running = worker.run();
    await waitFor(() => renewAttempts >= 3, 'repeated failing renewals before the deadline');
    expect(executorAborted).toBe(false);
    clock.advance(200);
    await waitFor(() => executorAborted, 'the executor to abort past the lease deadline');
    stop.abort();
    const summary = await running;

    expect(summary.outcomes).toEqual([
      expect.objectContaining({ jobId: 'job-1', outcome: 'lease-lost' }),
    ]);
  });
});

describe('Worker kill and resume', () => {
  it('reclaims a killed worker job and resumes without redoing finished nodes', async () => {
    const clock = makeFakeClock();
    const editDir = await scratchEditDir();
    const scheduler = new FakeScheduler(clock);
    scheduler.enqueue(makeRunJob({ payload: { editDir } }));
    const executions = new Map<string, number>();
    const executor = makePlanExecutor({
      executions,
      secondNode: 'block-until-abort-first',
      now: clock.now,
    });

    // Worker one claims the job, finishes `first`, then blocks in
    // `second` with no further progress.
    const stopFirst = new AbortController();
    const firstWorker = new Worker({
      pool: 'light',
      owner: 'worker-dead',
      scheduler,
      executor,
      mirror: new RecordingMirror(),
      releaseJob: (jobId, owner) => scheduler.releaseJob(jobId, owner),
      signal: stopFirst.signal,
      now: clock.now,
      pollIntervalMs: 2,
      renewIntervalMs: 5,
    });
    const firstRun = firstWorker.run();
    await waitFor(() => executions.get('second') === 1, 'second node to block');
    expect(executions.get('first')).toBe(1);

    // The worker dies: renewals stop mattering once its lease expires
    // and the scheduler reclaims the job with one attempt counted.
    scheduler.expireAllLeases();
    clock.advance(1000);
    const reclaimed = await scheduler.reclaimExpiredLeases();
    expect(reclaimed.requeuedJobIds).toContain('job-1');
    expect(scheduler.storedJob('job-1')?.attempts).toBe(1);
    // The dead worker's loop ends here (its aborted executor settles
    // and releases the edit run lock), so only worker two can claim.
    stopFirst.abort();
    const firstSummary = await firstRun;
    expect(firstSummary.outcomes[0]?.outcome).toBe('lease-lost');

    // Worker two claims it after the retry backoff and resumes.
    clock.advance(31_000);
    const stopSecond = new AbortController();
    const secondMirror = new RecordingMirror();
    const secondWorker = new Worker({
      pool: 'light',
      owner: 'worker-new',
      scheduler,
      executor,
      mirror: secondMirror,
      releaseJob: (jobId, owner) => scheduler.releaseJob(jobId, owner),
      signal: stopSecond.signal,
      now: clock.now,
      pollIntervalMs: 2,
      renewIntervalMs: 5,
      onJobEvent: (event) => {
        if (event.state === 'done') {
          stopSecond.abort();
        }
      },
    });
    const secondSummary = await secondWorker.run();

    expect(secondSummary.outcomes).toEqual([
      expect.objectContaining({ jobId: 'job-1', outcome: 'done' }),
    ]);
    expect(scheduler.storedJob('job-1')?.state).toBe('done');
    // `first` ran exactly once across both workers; `second` ran its
    // blocked first try and its resumed try.
    expect(executions.get('first')).toBe(1);
    expect(executions.get('second')).toBe(2);
    expect(secondMirror.records[0]?.nodes.map((node) => node.nodeId)).toEqual(['first', 'second']);
  });
});

describe('Worker shutdown', () => {
  it('releases the lease cleanly on SIGTERM without counting an attempt', async () => {
    const clock = makeFakeClock();
    const editDir = await scratchEditDir();
    const scheduler = new FakeScheduler(clock);
    scheduler.enqueue(makeRunJob({ payload: { editDir } }));
    const executions = new Map<string, number>();
    const mirror = new RecordingMirror();
    const stop = new AbortController();
    const worker = new Worker({
      pool: 'light',
      owner: 'worker-test',
      scheduler,
      executor: makePlanExecutor({
        executions,
        secondNode: 'block-until-abort',
        now: clock.now,
      }),
      mirror,
      releaseJob: (jobId, owner) => scheduler.releaseJob(jobId, owner),
      signal: stop.signal,
      now: clock.now,
      pollIntervalMs: 2,
      renewIntervalMs: 5,
    });

    const running = worker.run();
    await waitFor(() => executions.get('second') === 1, 'second node to block');
    stop.abort();
    const summary = await running;

    expect(summary.outcomes).toEqual([
      expect.objectContaining({ jobId: 'job-1', outcome: 'released' }),
    ]);
    const stored = scheduler.storedJob('job-1');
    expect(stored?.state).toBe('queued');
    expect(stored?.attempts).toBe(0);
    expect(stored?.lease_owner).toBeNull();
    const mirrored = mirror.records[0];
    expect(mirrored?.nodes.map((node) => [node.nodeId, node.status])).toEqual([
      ['first', 'done'],
      ['second', 'pending'],
    ]);
  });

  it('releases the lease when the executor reports the interrupt as a finding', async () => {
    const clock = makeFakeClock();
    const editDir = await scratchEditDir();
    const scheduler = new FakeScheduler(clock);
    scheduler.enqueue(makeRunJob({ payload: { editDir } }));
    const stop = new AbortController();
    let executorStarted = false;
    // The CLI executor turns a SIGTERM into a returned CR-E4306
    // finding (runCommand catches it) instead of throwing, so the
    // worker must make the same clean-release decision from findings.
    const executor: WorkerJobExecutor = async (_job, ctx) => {
      executorStarted = true;
      await new Promise<void>((resolvePromise) => {
        if (ctx.signal.aborted) {
          resolvePromise();
          return;
        }
        ctx.signal.addEventListener(
          'abort',
          () => {
            resolvePromise();
          },
          { once: true },
        );
      });
      return {
        nodes: [{ nodeId: 'first', kind: 'fake-first', status: 'pending' }],
        findings: [
          finding(EXECUTOR_INTERRUPTED_CODE, {
            message: 'Run was interrupted before it finished.',
          }),
        ],
      };
    };
    const worker = new Worker({
      pool: 'light',
      owner: 'worker-test',
      scheduler,
      executor,
      mirror: new RecordingMirror(),
      releaseJob: (jobId, owner) => scheduler.releaseJob(jobId, owner),
      signal: stop.signal,
      now: clock.now,
      pollIntervalMs: 2,
      renewIntervalMs: 5,
    });

    const running = worker.run();
    await waitFor(() => executorStarted, 'the executor to start');
    stop.abort();
    const summary = await running;

    expect(summary.outcomes).toEqual([
      expect.objectContaining({ jobId: 'job-1', outcome: 'released' }),
    ]);
    expect(summary.outcomes[0]?.findings.map((item) => item.code)).toContain(
      EXECUTOR_INTERRUPTED_CODE,
    );
    const stored = scheduler.storedJob('job-1');
    expect(stored?.state).toBe('queued');
    expect(stored?.attempts).toBe(0);
    expect(stored?.lease_owner).toBeNull();
  });
});

describe('Worker failures', () => {
  it('turns a memory-cap refusal into a finding and a failed job, then keeps working', async () => {
    const clock = makeFakeClock();
    const badEditDir = await scratchEditDir();
    const goodEditDir = await scratchEditDir();
    const scheduler = new FakeScheduler(clock);
    // Third failure: the queue fails the job for good on this try.
    scheduler.enqueue(
      makeRunJob({
        id: 'job-capped',
        attempts: 2,
        payload: { editDir: badEditDir, memoryBudgetMb: 128 },
        created_at: new Date('2026-01-01T00:00:00.000Z'),
      }),
    );
    scheduler.enqueue(
      makeRunJob({
        id: 'job-good',
        payload: { editDir: goodEditDir },
        created_at: new Date('2026-01-01T00:01:00.000Z'),
      }),
    );
    const stop = new AbortController();
    const worker = new Worker({
      pool: 'light',
      owner: 'worker-test',
      scheduler,
      // The capped job declares 512 MB per node against a 128 MB cap.
      executor: makePlanExecutor({ executions: new Map(), memoryMb: 512, now: clock.now }),
      mirror: new RecordingMirror(),
      releaseJob: (jobId, owner) => scheduler.releaseJob(jobId, owner),
      signal: stop.signal,
      now: clock.now,
      pollIntervalMs: 2,
      onJobEvent: (event) => {
        if (event.job === 'job-good' && event.state === 'done') {
          stop.abort();
        }
      },
    });

    const summary = await worker.run();

    const capped = summary.outcomes.find((outcome) => outcome.jobId === 'job-capped');
    expect(capped?.outcome).toBe('failed');
    expect(capped?.findings.map((finding) => finding.code)).toContain('CR-E4305');
    expect(scheduler.storedJob('job-capped')?.state).toBe('failed');
    // The worker did not die on the refusal: the next job completed.
    expect(scheduler.storedJob('job-good')?.state).toBe('done');
  });

  it('reports an invalid payload as CR-E9603 and moves to the next job', async () => {
    const clock = makeFakeClock();
    const goodEditDir = await scratchEditDir();
    const scheduler = new FakeScheduler(clock);
    scheduler.enqueue(makeRunJob({ id: 'job-bad-payload', payload: {} }));
    scheduler.enqueue(
      makeRunJob({
        id: 'job-good',
        payload: { editDir: goodEditDir },
        created_at: new Date('2026-01-01T00:01:00.000Z'),
      }),
    );
    const stop = new AbortController();
    let executorCalls = 0;
    const planExecutor = makePlanExecutor({ executions: new Map(), now: clock.now });
    const worker = new Worker({
      pool: 'light',
      owner: 'worker-test',
      scheduler,
      executor: async (job, ctx) => {
        executorCalls += 1;
        return await planExecutor(job, ctx);
      },
      mirror: new RecordingMirror(),
      releaseJob: (jobId, owner) => scheduler.releaseJob(jobId, owner),
      signal: stop.signal,
      now: clock.now,
      pollIntervalMs: 2,
      onJobEvent: (event) => {
        if (event.job === 'job-good') {
          stop.abort();
        }
      },
    });

    const summary = await worker.run();

    const bad = summary.outcomes.find((outcome) => outcome.jobId === 'job-bad-payload');
    expect(bad?.outcome).toBe('retry');
    expect(bad?.findings[0]?.code).toBe('CR-E9603');
    expect(executorCalls).toBe(1);
    expect(scheduler.storedJob('job-good')?.state).toBe('done');
  });

  it('rejects a null edit id for a run job as CR-E9603', async () => {
    const clock = makeFakeClock();
    const editDir = await scratchEditDir();
    const scheduler = new FakeScheduler(clock);
    scheduler.enqueue(makeRunJob({ edit_id: null, payload: { editDir } }));
    const stop = new AbortController();
    const worker = new Worker({
      pool: 'light',
      owner: 'worker-test',
      scheduler,
      executor: makePlanExecutor({ executions: new Map(), now: clock.now }),
      mirror: new RecordingMirror(),
      releaseJob: (jobId, owner) => scheduler.releaseJob(jobId, owner),
      signal: stop.signal,
      now: clock.now,
      pollIntervalMs: 2,
      onJobEvent: () => {
        stop.abort();
      },
    });

    const summary = await worker.run();

    expect(summary.outcomes[0]?.outcome).toBe('retry');
    expect(summary.outcomes[0]?.findings[0]?.code).toBe('CR-E9603');
  });

  it('keeps the job moving when mirroring fails and reports CR-E9604', async () => {
    const clock = makeFakeClock();
    const editDir = await scratchEditDir();
    const scheduler = new FakeScheduler(clock);
    scheduler.enqueue(makeRunJob({ payload: { editDir } }));
    const stop = new AbortController();
    const worker = new Worker({
      pool: 'light',
      owner: 'worker-test',
      scheduler,
      executor: makePlanExecutor({ executions: new Map(), now: clock.now }),
      mirror: {
        recordRun: () => Promise.reject(new Error('database mirror down')),
      },
      releaseJob: (jobId, owner) => scheduler.releaseJob(jobId, owner),
      signal: stop.signal,
      now: clock.now,
      pollIntervalMs: 2,
      onJobEvent: () => {
        stop.abort();
      },
    });

    const summary = await worker.run();

    expect(summary.outcomes[0]?.outcome).toBe('done');
    expect(summary.outcomes[0]?.findings.map((finding) => finding.code)).toContain('CR-E9604');
    expect(scheduler.storedJob('job-1')?.state).toBe('done');
  });

  it('reports a terminally failed intake job to IntakeService.jobFailed (M1)', async () => {
    const clock = makeFakeClock();
    const editDir = await scratchEditDir();
    const scheduler = new FakeScheduler(clock);
    const uploaderId = '00000000-0000-4000-8000-0000000000c9';
    const uploadId = 'upload-intake-1';
    const mediaSha256 = 'a'.repeat(64);
    // The intake store holds this upload's three jobs, queued by
    // intake; the worker job row below is the proxy one of them.
    const intakeStore = new InMemoryIntakeStore();
    const seededJobs: IntakeJob[] = (
      [
        ['job-ingest-1', 'ingest', 'light'],
        ['job-proxy-1', 'proxy', 'render'],
        ['job-transcribe-1', 'transcribe', 'heavy'],
      ] as const
    ).map(([id, kind, pool]) => ({
      id,
      editId: 'edit-1',
      projectId: 'project-a',
      pool,
      kind,
      priorityRank: 1,
      deadline: null,
      state: 'queued' as const,
      payload: {
        uploadId,
        uploaderId,
        mediaSha256,
        ...(kind === 'transcribe' ? { align: 'after-picks' as const } : {}),
      },
    }));
    await intakeStore.queueIntake(seededJobs, 'edit-1', ['rough-cut']);
    const intake = new IntakeService(intakeStore);
    // Third failure (attempts 2): the scheduler fails this job for good.
    scheduler.enqueue(
      makeRunJob({
        id: 'job-proxy-1',
        pool: 'render',
        kind: 'proxy',
        project_id: 'project-a',
        attempts: 2,
        payload: { editDir, uploadId, uploaderId, mediaSha256 },
      }),
    );
    const failureFinding = finding('CR-E4305', {
      message: 'The proxy node exceeded its memory cap.',
    });
    const stop = new AbortController();
    const worker = new Worker({
      pool: 'render',
      owner: 'worker-intake',
      scheduler,
      executor: (job) =>
        Promise.resolve({
          nodes: [{ nodeId: 'proxy', kind: job.kind, status: 'failed' as const }],
          findings: [failureFinding],
        }),
      mirror: new RecordingMirror(),
      releaseJob: (jobId, owner) => scheduler.releaseJob(jobId, owner),
      signal: stop.signal,
      now: clock.now,
      pollIntervalMs: 2,
      intake,
      onJobEvent: (event) => {
        if (event.state === 'failed') {
          stop.abort();
        }
      },
    });

    const summary = await worker.run();

    expect(summary.outcomes[0]?.outcome).toBe('failed');
    expect(scheduler.storedJob('job-proxy-1')?.state).toBe('failed');
    // The terminal settle reached intake: the proxy job failed, its
    // same-upload siblings were cancelled, and the uploader was told.
    const storedJobs = intakeStore.jobs();
    expect(storedJobs.find((job) => job.id === 'job-proxy-1')?.state).toBe('failed');
    expect(
      storedJobs
        .filter((job) => job.id !== 'job-proxy-1')
        .every((job) => job.state === 'cancelled'),
    ).toBe(true);
    const notifications = intakeStore.notifications();
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({ userId: uploaderId, editId: 'edit-1' });
    expect(notifications[0]?.text).toContain('CR-E4305');
    expect(notifications[0]?.text).toContain('The proxy node exceeded its memory cap.');
  });

  it('does not report a retried intake failure to intake (M1)', async () => {
    const clock = makeFakeClock();
    const editDir = await scratchEditDir();
    const scheduler = new FakeScheduler(clock);
    const intakeStore = new InMemoryIntakeStore();
    const seededJob: IntakeJob = {
      id: 'job-proxy-2',
      editId: 'edit-1',
      projectId: 'project-a',
      pool: 'render',
      kind: 'proxy',
      priorityRank: 1,
      deadline: null,
      state: 'queued',
      payload: {
        uploadId: 'upload-intake-2',
        uploaderId: '00000000-0000-4000-8000-0000000000c9',
        mediaSha256: 'b'.repeat(64),
      },
    };
    await intakeStore.queueIntake([seededJob], 'edit-1', ['rough-cut']);
    // First failure (attempts 0): the scheduler retries the job, so
    // intake must change nothing yet.
    scheduler.enqueue(
      makeRunJob({
        id: 'job-proxy-2',
        pool: 'render',
        kind: 'proxy',
        project_id: 'project-a',
        attempts: 0,
        payload: {
          editDir,
          uploadId: 'upload-intake-2',
          uploaderId: '00000000-0000-4000-8000-0000000000c9',
          mediaSha256: 'b'.repeat(64),
        },
      }),
    );
    const stop = new AbortController();
    const worker = new Worker({
      pool: 'render',
      owner: 'worker-intake-retry',
      scheduler,
      executor: (job) =>
        Promise.resolve({
          nodes: [{ nodeId: 'proxy', kind: job.kind, status: 'failed' as const }],
          findings: [finding('CR-E4305', { message: 'The proxy node exceeded its memory cap.' })],
        }),
      mirror: new RecordingMirror(),
      releaseJob: (jobId, owner) => scheduler.releaseJob(jobId, owner),
      signal: stop.signal,
      now: clock.now,
      pollIntervalMs: 2,
      intake: new IntakeService(intakeStore),
      onJobEvent: (event) => {
        if (event.state === 'queued') {
          stop.abort();
        }
      },
    });

    const summary = await worker.run();

    expect(summary.outcomes[0]?.outcome).toBe('retry');
    expect(intakeStore.jobs()[0]?.state).toBe('queued');
    expect(intakeStore.notifications()).toHaveLength(0);
  });

  it('refuses a non-positive slot count with CR-E9603', () => {
    const clock = makeFakeClock();
    let caught: unknown;
    try {
      new Worker({
        pool: 'light',
        owner: 'worker-test',
        slots: 0,
        scheduler: new FakeScheduler(clock),
        executor: () => Promise.reject(new Error('never called')),
        mirror: new RecordingMirror(),
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CutwrightError);
    if (caught instanceof CutwrightError) {
      expect(caught.finding.code).toBe('CR-E9603');
    }
  });
});
