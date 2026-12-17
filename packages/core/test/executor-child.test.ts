import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { z } from 'zod';

import type { Asset, NodeContext, NodeKind } from '../src/index.js';
import {
  FileLocks,
  NodeKindRegistry,
  buildPlan,
  executePlan,
  outputAssetKey,
} from '../src/index.js';

/**
 * Harness directory the kill test in `executor.test.ts` prepares. The
 * child writes `slow-started` when its slow node enters execution and
 * `first-done` when its fast first node finishes, and waits for the
 * `resume` trigger file before letting the slow node complete.
 */
const childHarnessDirectory = process.env.CUTWRIGHT_KILL_CHILD_DIR ?? '';

/** Whether this process is the kill-test child instead of the normal suite. */
const isKillChild = childHarnessDirectory !== '';

const silentLogger = {
  debug: (): void => undefined,
  info: (): void => undefined,
  warn: (): void => undefined,
  error: (): void => undefined,
};

/**
 * Waits until a trigger file appears in the harness directory.
 *
 * @param filePath - Trigger file to wait for.
 * @param signal - Aborts the wait when the run is interrupted.
 * @returns Resolves once the trigger exists.
 */
function waitForTriggerFile(filePath: string, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolvePromise, rejectPromise) => {
    if (signal.aborted) {
      rejectPromise(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
      return;
    }
    const check = (): void => {
      if (signal.aborted) {
        rejectPromise(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
        return;
      }
      if (existsSync(filePath)) {
        resolvePromise();
        return;
      }
      setTimeout(check, 15);
    };
    check();
  });
}

/**
 * Writes one output file into a node's temporary directory.
 *
 * @param ctx - Node execution context.
 * @param portname - Output port being produced.
 * @param content - File content to write.
 */
function writeOutputFile(ctx: NodeContext<unknown>, portname: string, content: string): void {
  writeFileSync(join(ctx.tmpDir, `${portname}.bin`), content, 'utf8');
}

describe.skipIf(!isKillChild)('executor kill-test child', () => {
  it('runs fast-then-slow nodes until interrupted, then finishes on resume', async () => {
    const harnessDirectory = resolve(childHarnessDirectory);
    // The kill test signals this worker process directly (a SIGINT to the
    // vitest parent alone would tear the worker down before it can
    // persist the interrupted node's reset to pending).
    writeFileSync(join(harnessDirectory, 'child-pid'), String(process.pid), 'utf8');
    const editDirectory = join(harnessDirectory, 'edit');
    const workDirectory = join(harnessDirectory, 'work');
    mkdirSync(workDirectory, { recursive: true });

    const fastKind: NodeKind<unknown, Record<string, 'video'>> = {
      kind: 'kill-fast',
      version: '1',
      params: z.unknown(),
      inputs: { source: 'video' },
      outputs: { video: 'video' },
      resources: { memoryMb: 64 },
      deterministic: true,
      execute: (ctx) => {
        writeOutputFile(ctx, 'video', 'fast-video');
        writeFileSync(join(harnessDirectory, 'first-done'), 'done', 'utf8');
        const asset: Asset = {
          key: outputAssetKey('first', 'video'),
          type: 'video',
          path: join(ctx.tmpDir, 'video.bin'),
          sha256: '',
          bytes: Buffer.byteLength('fast-video', 'utf8'),
          producedBy: { node: 'first', kind: 'kill-fast', kindVersion: '1', inputs: [] },
        };
        return Promise.resolve({ video: asset });
      },
    };

    const slowKind: NodeKind<unknown, Record<string, 'video'>> = {
      kind: 'kill-slow',
      version: '1',
      params: z.unknown(),
      inputs: { video: 'video' },
      outputs: { video: 'video' },
      resources: { memoryMb: 64 },
      deterministic: true,
      execute: async (ctx) => {
        writeFileSync(join(harnessDirectory, 'slow-started'), 'started', 'utf8');
        await waitForTriggerFile(join(harnessDirectory, 'resume'), ctx.signal);
        writeOutputFile(ctx, 'video', 'slow-video');
        const asset: Asset = {
          key: outputAssetKey('second', 'video'),
          type: 'video',
          path: join(ctx.tmpDir, 'video.bin'),
          sha256: '',
          bytes: Buffer.byteLength('slow-video', 'utf8'),
          producedBy: { node: 'second', kind: 'kill-slow', kindVersion: '1', inputs: [] },
        };
        return { video: asset };
      },
    };

    const registry = new NodeKindRegistry([fastKind, slowKind]);
    const plan = buildPlan(
      [
        {
          id: 'first',
          kind: 'kill-fast',
          params: {},
          inputs: { source: 'source-a' },
        },
        {
          id: 'second',
          kind: 'kill-slow',
          params: {},
          inputs: { video: 'first:video' },
        },
      ],
      registry,
      {
        externalAssets: [{ key: 'source-a', type: 'video', sha256: 'a'.repeat(64) }],
      },
    );

    const controller = new AbortController();
    process.on('SIGINT', () => {
      controller.abort(new Error('interrupted'));
    });
    process.on('SIGTERM', () => {
      controller.abort(new Error('interrupted'));
    });

    const locks = new FileLocks({
      heavyLockPath: join(harnessDirectory, 'heavy.lock'),
      gpuLockPath: join(harnessDirectory, 'gpu.lock'),
    });

    const outcome = await executePlan(plan, {
      registry,
      editDir: editDirectory,
      workDir: workDirectory,
      inputAssets: {
        'source-a': {
          key: 'source-a',
          type: 'video',
          path: 'source-a',
          sha256: 'a'.repeat(64),
          bytes: 0,
          producedBy: { node: 'external', kind: 'external', kindVersion: '0', inputs: [] },
        },
      },
      runId: 'kill-run',
      cacheRootDir: join(editDirectory, 'cache-root'),
      jobs: 2,
      memoryBudgetMb: 1024,
      rate: { num: 30, den: 1 },
      log: silentLogger,
      locks,
      signal: controller.signal,
      progress: {
        emit: (event) => {
          writeFileSync(join(harnessDirectory, 'events.log'), `${JSON.stringify(event)}\n`, {
            encoding: 'utf8',
            flag: 'a',
          });
        },
      },
    });

    expect(outcome.exitCode).toBe(0);
    expect(readFileSync(join(workDirectory, 'first-video.bin'), 'utf8')).toBe('fast-video');
    expect(readFileSync(join(workDirectory, 'second-video.bin'), 'utf8')).toBe('slow-video');
    const stateText = readFileSync(
      join(editDirectory, '.cutwright', 'runs', 'kill-run', 'state.json'),
      'utf8',
    );
    const state = JSON.parse(stateText) as {
      nodes: Record<string, { status: string }>;
    };
    expect(state.nodes.first?.status).toBe('done');
    expect(state.nodes.second?.status).toBe('done');
  });
});
