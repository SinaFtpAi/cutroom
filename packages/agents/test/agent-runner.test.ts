import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CutroomError, finding } from '@cutroom/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeAdapter } from '../src/adapters/fake.js';
import {
  AGENT_LEASE_RENEW_MS,
  buildAgentJob,
  claimAndRunOneAgentJob,
  runAgentJobs,
} from '../src/job.js';
import type { AgentJobQueue, ClaimedAgentJob } from '../src/job.js';
import type { AgentAdapter, AgentJob, AgentJobBundle, AgentResult } from '../src/adapter.js';

/**
 * The wrong Persian caption wording the queued `fix-caption` scenario repairs.
 */
const OLD_CAPTION_WORDING = 'نسخه‌ی قدیمی';
const NEW_CAPTION_WORDING = 'نسخه‌ی تازه';

/**
 * The smallest bundle a station job needs: paths the fake adapter never
 * reads, present so the job matches the frozen contract exactly.
 */
const CAPTIONS_BUNDLE: AgentJobBundle = {
  skill: 'skill.md',
  playbook: 'playbook.md',
  preset: 'preset.yaml',
  examples: [],
  notes: [],
  stills: [],
  findings: [],
};

/**
 * One queued job in the in-memory test server below.
 */
interface QueuedJob {
  /** Jobs-table id the queue claims under. */
  jobId: string;
  /** Sandbox folder the job works in. */
  sandboxDir: string;
  /** Queue state the test server reports back. */
  state: 'queued' | 'leased' | 'done' | 'failed';
  /** Result the server stored on completion. */
  result?: AgentResult;
  /** Reason the server stored on failure. */
  failureReason?: string;
}

/**
 * An in-memory stand-in for the server's agent pool (architecture section
 * 13): `claim` leases the next queued job and builds its {@link AgentJob}
 * with {@link buildAgentJob}, exactly as the database-backed queue the P9
 * server owns will. It records completions and failures so a test can
 * assert the whole job path: queued, claimed, run, checked, stored.
 */
class InMemoryAgentQueue implements AgentJobQueue {
  /** Jobs still waiting, in claim order. */
  readonly jobs: QueuedJob[] = [];

  /**
   * Adds one captions job for a sandbox folder.
   *
   * @param jobId - Jobs-table id to claim the job under.
   * @param sandboxDir - Sandbox folder holding the edit text files.
   */
  enqueue(jobId: string, sandboxDir: string): void {
    this.jobs.push({ jobId, sandboxDir, state: 'queued' });
  }

  /** Lease owner of the most recent claim, for test assertions. */
  lastClaimOwner: string | undefined;

  /**
   * Leases the first queued job, or returns `null` when the pool is empty.
   *
   * @param owner - Lease owner name stored by the real queue.
   * @returns The claimed job, or `null`.
   */
  claim(owner: string): Promise<ClaimedAgentJob | null> {
    this.lastClaimOwner = owner;
    const queuedJob = this.jobs.find((job) => job.state === 'queued');
    if (queuedJob === undefined) {
      return Promise.resolve(null);
    }
    queuedJob.state = 'leased';
    const job = buildAgentJob({
      id: queuedJob.jobId,
      role: 'station',
      station: 'captions',
      sandboxDir: queuedJob.sandboxDir,
      bundle: CAPTIONS_BUNDLE,
      model: 'fake-model',
      account: 'fake',
      maxSeconds: 60,
    });
    return Promise.resolve({ jobId: queuedJob.jobId, job, attempts: 0 });
  }

  /**
   * Records a completed job and its result, as the server stores them.
   *
   * @param claimed - The leased job being completed.
   * @param result - The adapter result to store.
   */
  complete(claimed: ClaimedAgentJob, result: AgentResult): Promise<void> {
    const queuedJob = this.jobs.find((job) => job.jobId === claimed.jobId);
    if (queuedJob !== undefined) {
      queuedJob.state = 'done';
      queuedJob.result = result;
    }
    return Promise.resolve();
  }

  /**
   * Records a failed job and the reason, as the server stores them.
   *
   * @param claimed - The leased job being failed.
   * @param reason - Why the job failed, in plain words.
   */
  fail(claimed: ClaimedAgentJob, reason: string): Promise<void> {
    const queuedJob = this.jobs.find((job) => job.jobId === claimed.jobId);
    if (queuedJob !== undefined) {
      queuedJob.state = 'failed';
      queuedJob.failureReason = reason;
    }
    return Promise.resolve();
  }
}

describe('agent job runner (P12.01)', () => {
  let sandboxDir: string;
  let otherSandboxDir: string;

  beforeEach(async () => {
    sandboxDir = await mkdtemp(join(tmpdir(), 'cutroom-runner-sandbox-'));
    otherSandboxDir = await mkdtemp(join(tmpdir(), 'cutroom-runner-other-'));
    await writeFile(
      join(sandboxDir, 'edit.yaml'),
      `version: 1\ncaptions:\n  overrides:\n    L01: ${OLD_CAPTION_WORDING}\n`,
      'utf8',
    );
    await writeFile(
      join(otherSandboxDir, 'edit.yaml'),
      `version: 1\ncaptions:\n  overrides:\n    L01: ${OLD_CAPTION_WORDING}\n`,
      'utf8',
    );
  });

  afterEach(async () => {
    await rm(sandboxDir, { recursive: true, force: true });
    await rm(otherSandboxDir, { recursive: true, force: true });
  });

  it('fixes one caption through the whole job path against the test server', async () => {
    const queue = new InMemoryAgentQueue();
    queue.enqueue('job-caption-1', sandboxDir);
    const summary = await runAgentJobs({
      owner: 'test-runner',
      queue,
      adapter: createFakeAdapter({ scenario: 'fix-caption' }),
    });
    expect(summary).toEqual({ claimed: 1, completed: 1, failed: 0 });
    expect(queue.lastClaimOwner).toBe('test-runner');
    const queuedJob = queue.jobs[0];
    expect(queuedJob?.state).toBe('done');
    expect(queuedJob?.result?.outcome).toBe('changed');
    expect(queuedJob?.result?.changedFiles).toEqual(['edit.yaml']);
    const repaired = await readFile(join(sandboxDir, 'edit.yaml'), 'utf8');
    expect(repaired).toContain(NEW_CAPTION_WORDING);
    expect(repaired).not.toContain(OLD_CAPTION_WORDING);
  });

  it('fails a job whose adapter throws, then runs the next job', async () => {
    const queue = new InMemoryAgentQueue();
    queue.enqueue('job-broken-1', sandboxDir);
    queue.enqueue('job-caption-2', otherSandboxDir);
    const explodingAdapter: AgentAdapter = {
      name: 'fake',
      available: () => Promise.resolve({ ok: true }),
      usage: () => Promise.resolve([]),
      run: async (job: AgentJob) => {
        if (job.id === 'job-broken-1') {
          throw new CutroomError(
            finding('CR-E8004', { message: 'The scenario file cannot be read.' }),
          );
        }
        return createFakeAdapter({ scenario: 'fix-caption' }).run(
          job,
          new AbortController().signal,
        );
      },
    };
    const summary = await runAgentJobs({
      owner: 'test-runner',
      queue,
      adapter: explodingAdapter,
    });
    expect(summary).toEqual({ claimed: 2, completed: 1, failed: 1 });
    expect(queue.jobs[0]?.state).toBe('failed');
    expect(queue.jobs[0]?.failureReason).toContain('CR-E8004');
    expect(queue.jobs[1]?.state).toBe('done');
    await expect(readFile(join(otherSandboxDir, 'edit.yaml'), 'utf8')).resolves.toContain(
      NEW_CAPTION_WORDING,
    );
  });

  it('fails a job whose result names a file outside the sandbox', async () => {
    const queue = new InMemoryAgentQueue();
    queue.enqueue('job-escape-1', sandboxDir);
    const escapingAdapter: AgentAdapter = {
      name: 'fake',
      available: () => Promise.resolve({ ok: true }),
      usage: () => Promise.resolve([]),
      run: () =>
        Promise.resolve({
          outcome: 'changed' as const,
          changedFiles: ['../outside.yaml'],
          summary: 'Scripted escape.',
          reportEvents: [],
        }),
    };
    const summary = await runAgentJobs({
      owner: 'test-runner',
      queue,
      adapter: escapingAdapter,
    });
    expect(summary).toEqual({ claimed: 1, completed: 0, failed: 1 });
    expect(queue.jobs[0]?.result).toBeUndefined();
    expect(queue.jobs[0]?.failureReason).toContain('../outside.yaml');
  });

  it('fails (rather than completes) a job whose agent reports failure', async () => {
    const queue = new InMemoryAgentQueue();
    queue.enqueue('job-failed-1', sandboxDir);
    const failingAdapter: AgentAdapter = {
      name: 'fake',
      available: () => Promise.resolve({ ok: true }),
      usage: () => Promise.resolve([]),
      run: () =>
        Promise.resolve({
          outcome: 'failed' as const,
          changedFiles: [],
          summary: 'The scripted agent failed.',
          reportEvents: [],
        }),
    };
    const summary = await runAgentJobs({
      owner: 'test-runner',
      queue,
      adapter: failingAdapter,
    });
    expect(summary).toEqual({ claimed: 1, completed: 0, failed: 1 });
    expect(queue.jobs[0]?.state).toBe('failed');
    expect(queue.jobs[0]?.failureReason).toContain('The scripted agent failed.');
  });

  it('returns an empty summary when the agent pool has no job', async () => {
    const queue = new InMemoryAgentQueue();
    const summary = await runAgentJobs({
      owner: 'test-runner',
      queue,
      adapter: createFakeAdapter({ scenario: 'fix-caption' }),
    });
    expect(summary).toEqual({ claimed: 0, completed: 0, failed: 0 });
    const single = await claimAndRunOneAgentJob({
      owner: 'test-runner',
      queue,
      adapter: createFakeAdapter({ scenario: 'fix-caption' }),
    });
    expect(single).toBeNull();
  });

  it('stops after maxJobs even when more jobs are queued', async () => {
    const queue = new InMemoryAgentQueue();
    queue.enqueue('job-caption-3', sandboxDir);
    queue.enqueue('job-caption-4', otherSandboxDir);
    const summary = await runAgentJobs({
      owner: 'test-runner',
      queue,
      adapter: createFakeAdapter({ scenario: 'fix-caption' }),
      maxJobs: 1,
    });
    expect(summary).toEqual({ claimed: 1, completed: 1, failed: 0 });
    expect(queue.jobs[1]?.state).toBe('queued');
  });

  it('claims nothing when the caller signal is already aborted', async () => {
    const queue = new InMemoryAgentQueue();
    queue.enqueue('job-caption-5', sandboxDir);
    const controller = new AbortController();
    controller.abort();
    const summary = await runAgentJobs({
      owner: 'test-runner',
      queue,
      adapter: createFakeAdapter({ scenario: 'fix-caption' }),
      signal: controller.signal,
    });
    expect(summary).toEqual({ claimed: 0, completed: 0, failed: 0 });
    expect(queue.jobs[0]?.state).toBe('queued');
  });

  it('aborts a job that runs past its maxSeconds limit', async () => {
    const queue = new InMemoryAgentQueue();
    queue.enqueue('job-slow-1', sandboxDir);
    const seenAborted: boolean[] = [];
    const slowAdapter: AgentAdapter = {
      name: 'fake',
      available: () => Promise.resolve({ ok: true }),
      usage: () => Promise.resolve([]),
      run: async (_job: AgentJob, signal: AbortSignal) => {
        await new Promise<void>((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              resolve();
            },
            { once: true },
          );
        });
        seenAborted.push(signal.aborted);
        return { outcome: 'failed', changedFiles: [], summary: 'Aborted.', reportEvents: [] };
      },
    };
    // The queued job's 60 s limit is replaced below through a claim wrapper.
    const summary = await runAgentJobs({
      owner: 'test-runner',
      queue: {
        claim: async (owner: string) => {
          const claimed = await queue.claim(owner);
          if (claimed === null) {
            return null;
          }
          return { ...claimed, job: { ...claimed.job, maxSeconds: 0.05 } };
        },
        complete: (claimed, result) => queue.complete(claimed, result),
        fail: (claimed, reason) => queue.fail(claimed, reason),
      } satisfies AgentJobQueue,
      adapter: slowAdapter,
    });
    expect(seenAborted).toEqual([true]);
    expect(summary).toEqual({ claimed: 1, completed: 0, failed: 1 });
  });

  it('fails a job past maxSeconds once a slow adapter that ignores its abort settles', async () => {
    // The adapter ignores its signal but still settles after its own
    // work; the limit trips first and the runner waits for the settle
    // before failing the job.
    const queue = new InMemoryAgentQueue();
    queue.enqueue('job-stuck-1', sandboxDir);
    const signals: AbortSignal[] = [];
    const stuckAdapter: AgentAdapter = {
      name: 'fake',
      available: () => Promise.resolve({ ok: true }),
      usage: () => Promise.resolve([]),
      run: (_job: AgentJob, signal: AbortSignal) => {
        signals.push(signal);
        return new Promise<AgentResult>((resolve) => {
          setTimeout(() => {
            resolve({
              outcome: 'failed',
              changedFiles: [],
              summary: 'Stopped late.',
              reportEvents: [],
            });
          }, 150);
        });
      },
    };
    const summary = await runAgentJobs({
      owner: 'test-runner',
      queue: {
        claim: async (owner: string) => {
          const claimed = await queue.claim(owner);
          if (claimed === null) {
            return null;
          }
          return { ...claimed, job: { ...claimed.job, maxSeconds: 0.05 } };
        },
        complete: (claimed, result) => queue.complete(claimed, result),
        fail: (claimed, reason) => queue.fail(claimed, reason),
      } satisfies AgentJobQueue,
      adapter: stuckAdapter,
    });
    expect(summary).toEqual({ claimed: 1, completed: 0, failed: 1 });
    expect(queue.jobs[0]?.state).toBe('failed');
    expect(queue.jobs[0]?.failureReason).toContain('0.05 second limit');
    expect(signals.map((signal) => signal.aborted)).toEqual([true]);
  });

  it('waits for a timed-out adapter to settle before reporting the failure', async () => {
    // The adapter ignores the abort at first, finishes its write
    // late, then settles. The runner must not report the job (and so
    // release the sandbox to the output check or a retry) before that
    // settle, even when the adapter takes longer than any fixed grace.
    const queue = new InMemoryAgentQueue();
    queue.enqueue('job-late-settle-1', sandboxDir);
    const order: string[] = [];
    const lateAdapter: AgentAdapter = {
      name: 'fake',
      available: () => Promise.resolve({ ok: true }),
      usage: () => Promise.resolve([]),
      run: (_job: AgentJob, signal: AbortSignal) =>
        new Promise<AgentResult>((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              setTimeout(() => {
                order.push('adapter-settled');
                resolve({
                  outcome: 'failed',
                  changedFiles: [],
                  summary: 'Stopped late.',
                  reportEvents: [],
                });
              }, 400);
            },
            { once: true },
          );
        }),
    };
    const summary = await runAgentJobs({
      owner: 'test-runner',
      queue: {
        claim: async (owner: string) => {
          const claimed = await queue.claim(owner);
          if (claimed === null) {
            return null;
          }
          return { ...claimed, job: { ...claimed.job, maxSeconds: 0.05 } };
        },
        complete: (claimed, result) => queue.complete(claimed, result),
        fail: (claimed, reason) => {
          order.push('queue-fail');
          return queue.fail(claimed, reason);
        },
      } satisfies AgentJobQueue,
      adapter: lateAdapter,
    });
    expect(order).toEqual(['adapter-settled', 'queue-fail']);
    expect(summary).toEqual({ claimed: 1, completed: 0, failed: 1 });
    expect(queue.jobs[0]?.failureReason).toContain('0.05 second limit');
  });

  it('fails a job whose adapter throws synchronously', async () => {
    const queue = new InMemoryAgentQueue();
    queue.enqueue('job-sync-throw-1', sandboxDir);
    const throwingAdapter: AgentAdapter = {
      name: 'fake',
      available: () => Promise.resolve({ ok: true }),
      usage: () => Promise.resolve([]),
      run: () => {
        throw new Error('The adapter could not start.');
      },
    };
    const summary = await runAgentJobs({
      owner: 'test-runner',
      queue,
      adapter: throwingAdapter,
    });
    expect(summary).toEqual({ claimed: 1, completed: 0, failed: 1 });
    expect(queue.jobs[0]?.failureReason).toBe('The adapter could not start.');
  });

  it('renews the lease while the job runs and stops once it settles', async () => {
    const queue = new InMemoryAgentQueue();
    queue.enqueue('job-long-1', sandboxDir);
    const renewals: string[] = [];
    let renewalsAtSettle = -1;
    let finishRun: (() => void) | undefined;
    const longAdapter: AgentAdapter = {
      name: 'fake',
      available: () => Promise.resolve({ ok: true }),
      usage: () => Promise.resolve([]),
      run: () =>
        new Promise<AgentResult>((resolve) => {
          finishRun = () => {
            renewalsAtSettle = renewals.length;
            resolve({
              outcome: 'no-change',
              changedFiles: [],
              summary: 'Nothing to change.',
              reportEvents: [],
            });
          };
        }),
    };
    const run = runAgentJobs({
      owner: 'test-runner',
      queue: {
        claim: (owner: string) => queue.claim(owner),
        complete: (claimed, result) => queue.complete(claimed, result),
        fail: (claimed, reason) => queue.fail(claimed, reason),
        renew: (claimed) => {
          renewals.push(claimed.jobId);
          // The first renewal fails: one failed renewal must not stop
          // the next ones or fail the job.
          return renewals.length === 1
            ? Promise.reject(new Error('lease store busy'))
            : Promise.resolve();
        },
      } satisfies AgentJobQueue,
      adapter: longAdapter,
      leaseRenewMs: 5,
    });
    await vi.waitFor(() => {
      expect(renewals.length).toBeGreaterThanOrEqual(3);
    });
    finishRun?.();
    const summary = await run;
    expect(summary).toEqual({ claimed: 1, completed: 1, failed: 0 });
    expect(new Set(renewals)).toEqual(new Set(['job-long-1']));
    // No renewal after the run settled.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(renewals).toHaveLength(renewalsAtSettle);
  });

  it('renews every 20 seconds by default', () => {
    expect(AGENT_LEASE_RENEW_MS).toBe(20_000);
  });

  it('passes a caller abort that lands during the claim to the adapter', async () => {
    const queue = new InMemoryAgentQueue();
    queue.enqueue('job-aborted-claim-1', sandboxDir);
    const caller = new AbortController();
    const abortedAtEntry: boolean[] = [];
    const observingAdapter: AgentAdapter = {
      name: 'fake',
      available: () => Promise.resolve({ ok: true }),
      usage: () => Promise.resolve([]),
      run: (_job: AgentJob, signal: AbortSignal) => {
        abortedAtEntry.push(signal.aborted);
        return Promise.resolve({
          outcome: 'failed' as const,
          changedFiles: [],
          summary: 'Aborted before the run.',
          reportEvents: [],
        });
      },
    };
    const summary = await runAgentJobs({
      owner: 'test-runner',
      queue: {
        claim: async (owner: string) => {
          // The caller cancels between the runner's check and the run.
          caller.abort();
          return queue.claim(owner);
        },
        complete: (claimed, result) => queue.complete(claimed, result),
        fail: (claimed, reason) => queue.fail(claimed, reason),
      } satisfies AgentJobQueue,
      adapter: observingAdapter,
      signal: caller.signal,
    });
    expect(abortedAtEntry).toEqual([true]);
    expect(summary).toEqual({ claimed: 1, completed: 0, failed: 1 });
  });

  it('passes a caller abort that lands during the run to the adapter', async () => {
    const queue = new InMemoryAgentQueue();
    queue.enqueue('job-aborted-run-1', sandboxDir);
    const caller = new AbortController();
    const waitingAdapter: AgentAdapter = {
      name: 'fake',
      available: () => Promise.resolve({ ok: true }),
      usage: () => Promise.resolve([]),
      run: async (_job: AgentJob, signal: AbortSignal) => {
        // Listen first, then abort the caller: the runner forwards the
        // caller abort to this signal, and a listener added afterwards
        // would never fire for an already-aborted signal.
        const aborted = new Promise<void>((resolve) => {
          signal.addEventListener(
            'abort',
            () => {
              resolve();
            },
            { once: true },
          );
        });
        caller.abort();
        await aborted;
        return {
          outcome: 'failed' as const,
          changedFiles: [],
          summary: 'Aborted by the caller.',
          reportEvents: [],
        };
      },
    };
    const summary = await runAgentJobs({
      owner: 'test-runner',
      queue,
      adapter: waitingAdapter,
      signal: caller.signal,
    });
    expect(summary).toEqual({ claimed: 1, completed: 0, failed: 1 });
    expect(queue.jobs[0]?.failureReason).toContain('Aborted by the caller.');
  });

  it('rejects job inputs with an empty required field', () => {
    const validInput = {
      id: 'job-bad-fields',
      role: 'station' as const,
      sandboxDir: '/tmp/sandbox',
      bundle: CAPTIONS_BUNDLE,
      model: 'fake-model',
      account: 'fake',
      maxSeconds: 30,
    };
    const invalidInputs = [
      { ...validInput, id: ' ' },
      { ...validInput, sandboxDir: '' },
      { ...validInput, model: '' },
      { ...validInput, account: '  ' },
      { ...validInput, maxSeconds: Number.NaN },
    ];
    for (const invalidInput of invalidInputs) {
      try {
        buildAgentJob(invalidInput);
        expect.unreachable('buildAgentJob should have thrown');
      } catch (error) {
        expect(error).toBeInstanceOf(CutroomError);
        expect((error as CutroomError).finding.code).toBe('CR-E1104');
      }
    }
  });

  it('builds the default MCP command from the sandbox and station', () => {
    const job = buildAgentJob({
      id: 'job-mcp-1',
      role: 'station',
      station: 'captions',
      sandboxDir: '/tmp/sandbox',
      bundle: CAPTIONS_BUNDLE,
      model: 'fake-model',
      account: 'fake',
      maxSeconds: 30,
    });
    expect(job.mcp).toEqual({
      command: 'cutroom',
      args: ['mcp', '--edit', '/tmp/sandbox', '--scope', 'captions'],
    });
    expect(job.station).toBe('captions');
  });

  it('keeps an explicit MCP command and omits --scope without a station', () => {
    const job = buildAgentJob({
      id: 'job-mcp-2',
      role: 'triage',
      sandboxDir: '/tmp/sandbox',
      bundle: CAPTIONS_BUNDLE,
      mcp: { command: 'other-mcp', args: ['serve'] },
      model: 'fake-model',
      account: 'fake',
      maxSeconds: 30,
    });
    expect(job.mcp).toEqual({ command: 'other-mcp', args: ['serve'] });
    expect(job.station).toBeUndefined();
  });

  it('rejects a job input without a positive time limit', () => {
    const buildBadJob = (): void => {
      buildAgentJob({
        id: 'job-bad-1',
        role: 'station',
        sandboxDir: '/tmp/sandbox',
        bundle: CAPTIONS_BUNDLE,
        model: 'fake-model',
        account: 'fake',
        maxSeconds: 0,
      });
    };
    expect(buildBadJob).toThrowError(CutroomError);
    try {
      buildBadJob();
      expect.unreachable('buildAgentJob should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(CutroomError);
      expect((error as CutroomError).finding.code).toBe('CR-E1104');
    }
  });
});
