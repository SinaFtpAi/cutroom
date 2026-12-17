import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FileLocks } from '@cutwright/core';
import { run as runCappedProcess } from '@cutwright/media';
import type { SpawnResult } from '@cutwright/media';

/**
 * Runs one test body inside a fresh temporary directory and removes the
 * directory afterwards, so fixtures never leak between tests. Shared by
 * every graphics test file so the setup lives in one place.
 *
 * @param body - Test body receiving the temporary directory.
 */
export async function withTempDir(
  body: (directory: string) => Promise<void> | void,
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'cutwright-graphics-'));
  try {
    await body(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Options for one guarded heavy browser or media launch in tests. */
export interface GuardedRunRequest {
  /** Working directory for the child; the test process cwd when unset. */
  cwd?: string | undefined;
  /** Memory cap in megabytes for the capped runner (default 4096). */
  memoryMb?: number | undefined;
  /** Milliseconds before the child is aborted (default: no deadline). */
  timeoutMs?: number | undefined;
  /** Environment for the child, merged by the caller when given. */
  env?: NodeJS.ProcessEnv | undefined;
}

/** Runs one child process under the heavy lock through the capped runner. */
export type GuardedRun = (
  command: string,
  args: readonly string[],
  request?: GuardedRunRequest,
) => Promise<SpawnResult>;

/**
 * Runs a test body that launches browsers or media tools under
 * Cutwright's machine guards (Codex R2 finding 7): the machine-wide
 * heavy lock (`@cutwright/core` FileLocks) is held for the whole body,
 * and every launch goes through `@cutwright/media`'s memory-capped
 * process runner instead of a direct spawn, so a normal test run can
 * never bypass the memory cap or oversubscribe the machine with a
 * second heavy job.
 *
 * @param body - Test body receiving the guarded capped runner.
 * @returns Whatever the body returns.
 */
export async function withHeavyProcessGuards<T>(
  body: (runGuarded: GuardedRun) => Promise<T>,
): Promise<T> {
  const locks = new FileLocks();
  const handle = await locks.acquireHeavy(new AbortController().signal);
  const runGuarded: GuardedRun = async (command, args, request = {}) => {
    const controller = new AbortController();
    const timer =
      request.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            controller.abort();
          }, request.timeoutMs);
    try {
      return await runCappedProcess(command, args, {
        memoryMb: request.memoryMb ?? 4096,
        signal: controller.signal,
        ...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
        ...(request.env !== undefined ? { env: request.env } : {}),
      });
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  };
  try {
    return await body(runGuarded);
  } finally {
    await handle.release();
  }
}
