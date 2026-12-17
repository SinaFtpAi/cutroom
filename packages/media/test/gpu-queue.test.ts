import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CutwrightError, finding } from '@cutwright/core';
import type { Finding, LockHandle, Locks } from '@cutwright/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  GPU_JOB_FAILED_CODE,
  GPU_QUEUE_INVALID_CODE,
  GPU_QUEUE_IO_CODE,
  drainGpuQueue,
  gpuQueuePath,
  readGpuQueue,
  submitGpuJob,
} from '../src/gpu-queue.js';
import type { GpuJobExecution, GpuJobExecutionRequest } from '../src/gpu-queue.js';

/**
 * Tests for the host GPU queue (task P8.14, features F-12/F-13): a
 * sandboxed worker submits typed, allowlisted jobs to one queue file,
 * the host drains them strictly under the GPU lock, and unsafe or
 * non-allowlisted payloads are refused with a registered finding
 * before anything executes.
 */

/** Scratch workspace folder for one test. */
let workspaceDir = '';
/** Queue file path inside the scratch workspace. */
let queuePath = '';

beforeEach(() => {
  workspaceDir = mkdtempSync(join(tmpdir(), 'cutwright-gpu-queue-'));
  queuePath = gpuQueuePath(workspaceDir);
});

afterEach(() => {
  rmSync(workspaceDir, { recursive: true, force: true });
});

/**
 * Submits one valid matte job used across the drain tests.
 *
 * @param overrides - Fields replacing the valid defaults.
 * @returns The validated request written to the queue.
 */
async function submitValidMatteJob(
  overrides: { memoryMb?: number; id?: string } = {},
): Promise<Awaited<ReturnType<typeof submitGpuJob>>> {
  return submitGpuJob(queuePath, {
    id: overrides.id ?? 'job-matte-1',
    kind: 'matte',
    inputs: { video: 'footage/reel.mp4' },
    params: { engine: 'birefnet-lite-onnx', device: 'auto' },
    outputDir: 'gpu-out/matte',
    ...(overrides.memoryMb === undefined ? {} : { memoryMb: overrides.memoryMb }),
  });
}

/**
 * Reads the thrown finding code of a rejected submit, failing the test
 * when the promise resolves or throws anything else.
 *
 * @param promise - Submit attempt expected to refuse.
 * @returns The finding code of the refusal.
 */
async function refusalCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof CutwrightError) {
      return error.finding.code;
    }
    throw error;
  }
  throw new Error('expected the submission to be refused, but it was accepted');
}

/**
 * Waits until a condition holds, failing after about 200 ms so a missing
 * transition never hangs the test run.
 *
 * @param condition - Predicate polled between short timer ticks.
 */
async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (condition()) {
      return;
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 1);
    });
  }
  throw new Error('expected condition did not become true in time');
}

/**
 * Builds a promise with an explicit resolver for gating concurrent tests.
 *
 * @returns The pending promise and its resolve function.
 */
function deferredVoid(): { promise: Promise<void>; resolve: () => void } {
  let resolvePromise: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve;
  });
  return {
    promise,
    resolve: () => {
      resolvePromise?.();
    },
  };
}

/**
 * Fake machine locks recording whether the GPU lock is held right now,
 * so a drain test can prove execution happens only inside the lock.
 */
class FakeLocks implements Locks {
  /** True between GPU lock acquisition and release. */
  gpuHeld = false;
  /** Number of times the GPU lock was taken. */
  gpuAcquisitions = 0;
  /** Pending acquirers waiting for the GPU lock to release. */
  private readonly gpuWaiters: (() => void)[] = [];

  /**
   * Number of GPU lock acquirers currently waiting on the held lock.
   *
   * @returns Count of queued GPU lock requests.
   */
  waitingGpuAcquirers(): number {
    return this.gpuWaiters.length;
  }

  /**
   * Takes the fake heavy lock (never used by the queue drain).
   *
   * @returns A no-op held lock.
   */
  acquireHeavy(): Promise<LockHandle> {
    return Promise.resolve({ path: 'fake-heavy.lock', release: () => Promise.resolve() });
  }

  /**
   * Takes the fake GPU lock, queueing behind an existing holder so
   * overlapping drains serialize the way the real file lock does.
   *
   * @returns The held fake GPU lock.
   */
  acquireGpu(): Promise<LockHandle> {
    this.gpuAcquisitions += 1;
    return new Promise((resolveLock) => {
      const grant = (): void => {
        this.gpuHeld = true;
        resolveLock({
          path: 'fake-gpu.lock',
          release: (): Promise<void> => {
            this.gpuHeld = false;
            const next = this.gpuWaiters.shift();
            if (next !== undefined) {
              next();
            }
            return Promise.resolve();
          },
        });
      };
      if (this.gpuHeld) {
        this.gpuWaiters.push(grant);
      } else {
        grant();
      }
    });
  }

  /**
   * Takes a fake run lock (never used by the queue drain).
   *
   * @returns A no-op held lock.
   */
  acquireRunLock(): Promise<LockHandle> {
    return Promise.resolve({ path: 'fake-run.lock', release: () => Promise.resolve() });
  }
}

describe('gpu queue submit', () => {
  it('writes one validated allowlisted job request to the queue file', async () => {
    const request = await submitValidMatteJob();

    expect(request.kind).toBe('matte');
    expect(request.inputs).toEqual({ video: 'footage/reel.mp4' });
    expect(request.params).toEqual({ engine: 'birefnet-lite-onnx', device: 'auto' });
    expect(request.outputDir).toBe('gpu-out/matte');
    expect(request.id).toBe('job-matte-1');
    expect((): void => {
      new Date(request.createdAt).toISOString();
    }).not.toThrow();

    const lines = readFileSync(queuePath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.type).toBe('submit');

    const snapshot = await readGpuQueue(queuePath);
    expect(snapshot.findings).toEqual([]);
    expect(snapshot.entries).toHaveLength(1);
    expect(snapshot.entries[0]?.status).toBe('pending');
    expect(snapshot.entries[0]?.request.id).toBe('job-matte-1');
  });

  it('generates an id and timestamp when the submitter supplies neither', async () => {
    const request = await submitGpuJob(queuePath, {
      kind: 'transcribe',
      inputs: { audio: 'audio/take.wav' },
      params: { engine: 'taraneh-ct2-int8' },
      outputDir: 'gpu-out/transcribe',
    });

    expect(request.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(request.createdAt).not.toBe('');
  });

  it.each([
    { kind: 'matte', inputs: { video: 'footage/reel.mp4' }, memoryMb: 4096 },
    { kind: 'transcribe', inputs: { audio: 'audio/take.wav' }, memoryMb: 16_384 },
    { kind: 'depth', inputs: { video: 'footage/reel.mp4' }, memoryMb: 8192 },
    { kind: 'segment', inputs: { video: 'footage/reel.mp4' }, memoryMb: 8192 },
  ] as const)(
    'uses the node default memory cap for a $kind job when memoryMb is omitted',
    async (testCase) => {
      const request = await submitGpuJob(queuePath, {
        kind: testCase.kind,
        inputs: testCase.inputs,
        params: {},
        outputDir: `gpu-out/${testCase.kind}`,
      });

      expect(request.memoryMb).toBe(testCase.memoryMb);
    },
  );

  it('refuses a kind outside the allowlist and writes nothing', async () => {
    const code = await refusalCode(
      submitGpuJob(queuePath, {
        kind: 'encode',
        inputs: { video: 'footage/reel.mp4' },
        params: {},
        outputDir: 'gpu-out/encode',
      }),
    );

    expect(code).toBe(GPU_QUEUE_INVALID_CODE);
    expect(existsSync(queuePath)).toBe(false);
  });

  it('refuses a job that carries a shell command instead of typed params', async () => {
    const code = await refusalCode(
      submitGpuJob(queuePath, {
        kind: 'matte',
        inputs: { video: 'footage/reel.mp4' },
        params: { command: 'rm -rf /' },
        outputDir: 'gpu-out/matte',
      }),
    );

    expect(code).toBe(GPU_QUEUE_INVALID_CODE);
    expect(existsSync(queuePath)).toBe(false);
  });

  it('refuses nested unsafe keys, unknown top-level keys and escaping paths', async () => {
    const unsafePayloads: unknown[] = [
      // Nested argv array: a command smuggled inside params.
      {
        kind: 'depth',
        inputs: { video: 'footage/reel.mp4' },
        params: { opts: { argv: ['-c', 'id'] } },
        outputDir: 'gpu-out/depth',
      },
      // Unknown top-level key: the request schema is strict.
      {
        kind: 'matte',
        inputs: { video: 'footage/reel.mp4' },
        params: {},
        outputDir: 'gpu-out/matte',
        shell: '/bin/sh',
      },
      // Absolute input path escapes the workspace.
      {
        kind: 'matte',
        inputs: { video: '/etc/passwd' },
        params: {},
        outputDir: 'gpu-out/matte',
      },
      // Parent traversal escapes the workspace.
      {
        kind: 'segment',
        inputs: { video: '../outside.mp4' },
        params: {},
        outputDir: 'gpu-out/segment',
      },
      // Absolute output folder escapes the workspace.
      {
        kind: 'matte',
        inputs: { video: 'footage/reel.mp4' },
        params: {},
        outputDir: '/tmp/elsewhere',
      },
      // Control characters in a path can never be a plain file path.
      {
        kind: 'matte',
        inputs: { video: 'footage/reel\n.mp4' },
        params: {},
        outputDir: 'gpu-out/matte',
      },
    ];

    for (const payload of unsafePayloads) {
      const code = await refusalCode(submitGpuJob(queuePath, payload));
      expect(code).toBe(GPU_QUEUE_INVALID_CODE);
    }
    expect(existsSync(queuePath)).toBe(false);
  });

  it('refuses a job whose inputs do not match the kind contract', async () => {
    // Transcribe takes audio; a video-named input is a mistyped job.
    const code = await refusalCode(
      submitGpuJob(queuePath, {
        kind: 'transcribe',
        inputs: { video: 'footage/reel.mp4' },
        params: {},
        outputDir: 'gpu-out/transcribe',
      }),
    );

    expect(code).toBe(GPU_QUEUE_INVALID_CODE);
    expect(existsSync(queuePath)).toBe(false);
  });
});

describe('gpu queue drain', () => {
  it('executes a pending job under the GPU lock and writes its result', async () => {
    await submitValidMatteJob();
    const locks = new FakeLocks();
    const heldDuringExecution: boolean[] = [];
    const seenMemoryMb: number[] = [];
    const seenInputs: Record<string, string>[] = [];
    const executor = (execution: GpuJobExecutionRequest): Promise<GpuJobExecution> => {
      heldDuringExecution.push(locks.gpuHeld);
      seenMemoryMb.push(execution.memoryMb);
      seenInputs.push(execution.inputs);
      return Promise.resolve({
        ok: true,
        outputs: { alpha: 'gpu-out/matte/alpha.mp4' },
        findings: [],
      });
    };

    const drained = await drainGpuQueue(queuePath, {
      workspaceDir,
      executor,
      locks,
    });

    expect(heldDuringExecution).toEqual([true]);
    expect(seenMemoryMb).toEqual([4096]);
    expect(seenInputs).toEqual([{ video: join(workspaceDir, 'footage/reel.mp4') }]);
    expect(drained.findings).toEqual([]);
    expect(drained.results).toHaveLength(1);
    expect(drained.results[0]?.status).toBe('done');
    expect(drained.results[0]?.outputs).toEqual({ alpha: 'gpu-out/matte/alpha.mp4' });
    expect(locks.gpuHeld).toBe(false);

    const snapshot = await readGpuQueue(queuePath);
    expect(snapshot.entries[0]?.status).toBe('done');
    expect(snapshot.entries[0]?.result?.outputs).toEqual({ alpha: 'gpu-out/matte/alpha.mp4' });

    // A second drain finds nothing pending and executes nothing.
    const second = await drainGpuQueue(queuePath, { workspaceDir, executor, locks });
    expect(second.results).toEqual([]);
    expect(heldDuringExecution).toEqual([true]);
  });

  it('passes an explicit memory cap override to the executor', async () => {
    await submitValidMatteJob({ memoryMb: 2048 });
    const locks = new FakeLocks();
    const seenMemoryMb: number[] = [];
    const executor = (execution: GpuJobExecutionRequest): Promise<GpuJobExecution> => {
      seenMemoryMb.push(execution.memoryMb);
      return Promise.resolve({ ok: true, outputs: {}, findings: [] });
    };

    await drainGpuQueue(queuePath, { workspaceDir, executor, locks });

    expect(seenMemoryMb).toEqual([2048]);
  });

  it('executes a pending job once when two drains overlap', async () => {
    await submitValidMatteJob();
    const locks = new FakeLocks();
    const firstExecutionStarted = deferredVoid();
    const finishFirstExecution = deferredVoid();
    let executions = 0;
    const executor = async (): Promise<GpuJobExecution> => {
      executions += 1;
      if (executions === 1) {
        firstExecutionStarted.resolve();
        await finishFirstExecution.promise;
      }
      return { ok: true, outputs: {}, findings: [] };
    };

    const firstDrain = drainGpuQueue(queuePath, { workspaceDir, executor, locks });
    await firstExecutionStarted.promise;
    const secondDrain = drainGpuQueue(queuePath, { workspaceDir, executor, locks });
    await waitFor(() => locks.waitingGpuAcquirers() === 1);
    finishFirstExecution.resolve();
    const [first, second] = await Promise.all([firstDrain, secondDrain]);

    expect(executions).toBe(1);
    expect(first.results.map((result) => result.jobId)).toEqual(['job-matte-1']);
    expect(second.results).toEqual([]);
    expect(locks.gpuHeld).toBe(false);
  });

  it('writes a structured failed result when the executor reports failure findings', async () => {
    await submitValidMatteJob();
    const locks = new FakeLocks();
    const failure = finding('CR-E2001', {
      message: 'The mattehq matte operation failed.',
      data: { reason: 'tool-failed' },
    });
    const executor = (): Promise<GpuJobExecution> =>
      Promise.resolve({ ok: false, outputs: {}, findings: [failure] });

    const drained = await drainGpuQueue(queuePath, { workspaceDir, executor, locks });

    expect(drained.results).toHaveLength(1);
    expect(drained.results[0]?.status).toBe('failed');
    expect(drained.results[0]?.findings.map((item: Finding) => item.code)).toEqual(['CR-E2001']);
    expect(drained.findings.map((item) => item.code)).toContain('CR-E2001');

    const snapshot = await readGpuQueue(queuePath);
    expect(snapshot.entries[0]?.status).toBe('failed');
    expect(snapshot.entries[0]?.result?.findings.map((item) => item.code)).toEqual(['CR-E2001']);
  });

  it('writes a failed result with the registered job-failed code when the executor throws', async () => {
    await submitValidMatteJob();
    const locks = new FakeLocks();
    const executor = (): Promise<GpuJobExecution> => Promise.reject(new Error('spawn blew up'));

    const drained = await drainGpuQueue(queuePath, { workspaceDir, executor, locks });

    expect(drained.results[0]?.status).toBe('failed');
    expect(drained.results[0]?.findings.map((item) => item.code)).toEqual([GPU_JOB_FAILED_CODE]);
    expect(locks.gpuHeld).toBe(false);
  });

  it('never executes a non-allowlisted entry already inside the queue file', async () => {
    await submitValidMatteJob();
    const rogueLine = JSON.stringify({
      type: 'submit',
      job: {
        id: 'job-rogue-1',
        kind: 'shell',
        inputs: { video: 'footage/reel.mp4' },
        params: { command: 'id' },
        outputDir: 'gpu-out/shell',
        createdAt: '2026-12-17T00:00:00.000Z',
      },
    });
    writeFileSync(queuePath, `${rogueLine}\n`, { flag: 'a' });
    const locks = new FakeLocks();
    const executedKinds: string[] = [];
    const executor = (execution: GpuJobExecutionRequest): Promise<GpuJobExecution> => {
      executedKinds.push(execution.request.kind);
      return Promise.resolve({ ok: true, outputs: {}, findings: [] });
    };

    const drained = await drainGpuQueue(queuePath, { workspaceDir, executor, locks });

    expect(executedKinds).toEqual(['matte']);
    expect(drained.results.map((result) => result.jobId)).toEqual(['job-matte-1']);
    expect(drained.findings.map((item) => item.code)).toContain(GPU_QUEUE_INVALID_CODE);
  });
});

describe('gpu queue read', () => {
  it('treats a missing queue file as an empty queue', async () => {
    const snapshot = await readGpuQueue(queuePath);

    expect(snapshot.entries).toEqual([]);
    expect(snapshot.findings).toEqual([]);
  });

  it('reports a malformed queue line as a finding and still reads valid lines', async () => {
    await submitValidMatteJob();
    writeFileSync(queuePath, 'this is not json\n', { flag: 'a' });

    const snapshot = await readGpuQueue(queuePath);

    expect(snapshot.entries.map((entry) => entry.request.id)).toEqual(['job-matte-1']);
    expect(snapshot.findings.map((item) => item.code)).toEqual([GPU_QUEUE_INVALID_CODE]);
    expect(snapshot.findings[0]?.data?.line).toBe(2);
  });

  it('refuses a stored submit line that omits id, createdAt or memoryMb', async () => {
    mkdirSync(join(workspaceDir, '.cutwright'), { recursive: true });
    const completeJob = {
      id: 'job-stored-1',
      kind: 'matte',
      inputs: { video: 'footage/reel.mp4' },
      params: {},
      outputDir: 'gpu-out/matte',
      memoryMb: 4096,
      createdAt: '2026-12-17T00:00:00.000Z',
    };
    for (const field of ['id', 'createdAt', 'memoryMb'] as const) {
      const job = Object.fromEntries(Object.entries(completeJob).filter(([key]) => key !== field));
      writeFileSync(queuePath, `${JSON.stringify({ type: 'submit', job })}\n`);
      const snapshot = await readGpuQueue(queuePath);

      expect(snapshot.entries).toEqual([]);
      expect(snapshot.findings.map((item) => item.code)).toEqual([GPU_QUEUE_INVALID_CODE]);
      expect(snapshot.findings[0]?.data?.path).toBe(field);
    }
  });

  it('exposes registered codes for invalid jobs, IO failures and failed jobs', () => {
    expect(GPU_QUEUE_INVALID_CODE).toBe('CR-E9230');
    expect(GPU_QUEUE_IO_CODE).toBe('CR-E9231');
    expect(GPU_JOB_FAILED_CODE).toBe('CR-E9232');
  });
});
