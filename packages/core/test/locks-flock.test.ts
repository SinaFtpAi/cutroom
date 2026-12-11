import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FileLocks } from '../src/locks.js';

/**
 * Cross-language contention tests for the unified GPU lock protocol
 * (R5b P2 finding 2): TypeScript and Python share one persistent
 * inode guarded by `flock`, so a lock held on either side blocks the
 * other side. The Python probe here is a one-shot `fcntl.flock`
 * attempt on the same path, which is exactly the syscall
 * `cutroom_py.gpu_lock` uses; the Python-side test in
 * `py/cutroom_py/tests/test_gpu.py` covers the real helper.
 */

let testDirectory = '';

beforeEach(() => {
  testDirectory = mkdtempSync(join(tmpdir(), 'cutroom-flock-locks-'));
});

afterEach(() => {
  rmSync(testDirectory, { recursive: true, force: true });
});

/**
 * Tries to take one lock file from Python with a non-blocking flock.
 *
 * @param lockPath - Lock file to contend for.
 * @returns True when Python acquired the flock (exit 0).
 */
function pythonTryFlock(lockPath: string): boolean {
  const script = [
    'import fcntl, sys',
    `handle = open(sys.argv[1], 'a+')`,
    'try:',
    '    fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)',
    'except BlockingIOError:',
    '    sys.exit(1)',
    `print('acquired')`,
  ].join('\n');
  const run = spawnSync('python3', ['-c', script, lockPath], { encoding: 'utf8', timeout: 30_000 });
  return run.status === 0;
}

describe('unified flock GPU/heavy protocol (R5b P2 finding 2)', () => {
  it('blocks a Python flock while TypeScript holds the GPU lock, on the same inode', async () => {
    const gpuLockPath = join(testDirectory, 'gpu.lock');
    const locks = new FileLocks({ gpuLockPath });
    const handle = await locks.acquireGpu(new AbortController().signal);

    expect(existsSync(gpuLockPath)).toBe(true);
    expect(pythonTryFlock(gpuLockPath)).toBe(false);

    await handle.release();

    // The lock file is never unlinked: the inode persists for the
    // next contender, and Python can take the flock once released.
    expect(existsSync(gpuLockPath)).toBe(true);
    expect(pythonTryFlock(gpuLockPath)).toBe(true);
    const owner = JSON.parse(readFileSync(gpuLockPath, 'utf8')) as { pid: number };
    expect(owner.pid).toBe(process.pid);
  });

  it('keeps a second TypeScript GPU acquisition waiting until release', async () => {
    const gpuLockPath = join(testDirectory, 'gpu-wait.lock');
    const locks = new FileLocks({ gpuLockPath });
    const signal = new AbortController().signal;
    const first = await locks.acquireGpu(signal);
    let secondSettled = false;
    const secondPromise = locks.acquireGpu(signal).then((handle) => {
      secondSettled = true;
      return handle;
    });
    await new Promise((resolvePromise) => {
      setTimeout(resolvePromise, 80);
    });
    expect(secondSettled).toBe(false);
    await first.release();
    const second = await secondPromise;
    await second.release();
    expect(existsSync(gpuLockPath)).toBe(true);
  });
});
