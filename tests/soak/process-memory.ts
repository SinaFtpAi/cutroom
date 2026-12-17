import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const BOOTSTRAP = join(REPO_ROOT, 'tests', 'soak', 'child-bootstrap.mjs');
const JOB_CHILD = join(REPO_ROOT, 'tests', 'soak', 'job-child.mjs');

/**
 * Reads one live process's kernel peak resident memory from
 * `/proc/<pid>/status` (`VmHWM`), the same kernel high-water mark the
 * memory-caps check compares with the process cap.
 *
 * @param pid - OS process id.
 * @returns Peak RSS in megabytes (fractional, not rounded or clamped).
 * @throws {Error} When the process has exited or the kernel reading is absent.
 */
export function readPeakRssMb(pid: number): number {
  let status: string;
  try {
    status = readFileSync(`/proc/${String(pid)}/status`, 'utf8');
  } catch {
    throw new Error(`could not read /proc/${String(pid)}/status for peak memory measurement`);
  }
  const match = /^VmHWM:\s+(\d+)\s+kB$/mu.exec(status);
  if (match?.[1] === undefined) {
    throw new Error(`no VmHWM line in /proc/${String(pid)}/status`);
  }
  return Number(match[1]) / 1024;
}

/**
 * Walks a live process tree through `/proc/<pid>/task/<pid>/children`
 * and returns the highest kernel peak RSS among its descendants.
 *
 * @param rootPid - Parent process id whose descendants are sampled.
 * @returns Highest descendant `VmHWM` in MB, or 0 when no child is readable.
 */
export function readDescendantPeakRssMb(rootPid: number): number {
  let maximum = 0;
  const pending = [rootPid];
  const visited = new Set<number>();
  while (pending.length > 0) {
    const pid = pending.pop();
    if (pid === undefined || visited.has(pid)) {
      continue;
    }
    visited.add(pid);
    let childText: string;
    try {
      childText = readFileSync(`/proc/${String(pid)}/task/${String(pid)}/children`, 'utf8');
    } catch {
      continue;
    }
    for (const token of childText.trim().split(/\s+/u)) {
      if (token === '') {
        continue;
      }
      const childPid = Number(token);
      if (!Number.isInteger(childPid) || childPid <= 0) {
        continue;
      }
      pending.push(childPid);
      try {
        maximum = Math.max(maximum, readPeakRssMb(childPid));
      } catch {
        // The child exited between the children read and the status read.
      }
    }
  }
  return maximum;
}

/**
 * Real worker child process running the shipped `Worker` class, kept
 * alive during the soak so its kernel peak RSS can be measured with the
 * server and per-job child processes.
 */
export class SoakWorkerProcess {
  #child: ChildProcess | null = null;
  #pid = 0;

  /** OS process id of the running worker child. */
  get pid(): number {
    return this.#pid;
  }

  /**
   * Spawns the worker child and waits until the real `Worker` settled one
   * job and reported readiness over IPC.
   *
   * @returns The ready child process id.
   */
  async start(): Promise<number> {
    const child = spawn(
      process.execPath,
      ['--experimental-transform-types', '--no-warnings', BOOTSTRAP, 'worker-child-main.ts'],
      {
        cwd: REPO_ROOT,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      },
    );
    this.#child = child;
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString('utf8')}`.slice(-4000);
    });
    const pid = await new Promise<number>((resolveReady, rejectReady) => {
      const timeout = setTimeout(() => {
        rejectReady(new Error(`soak worker child did not become ready: ${stderr.trim()}`));
      }, 15_000);
      child.on('message', (raw: unknown) => {
        const message = raw as { type?: unknown; pid?: unknown };
        if (message.type === 'ready' && typeof message.pid === 'number') {
          clearTimeout(timeout);
          resolveReady(message.pid);
        }
      });
      child.once('exit', (code, signal) => {
        clearTimeout(timeout);
        rejectReady(
          new Error(
            `soak worker child exited before ready (code=${String(code)}, signal=${String(signal)}): ${stderr.trim()}`,
          ),
        );
      });
    });
    this.#pid = pid;
    return pid;
  }

  /**
   * Stops the worker child, preferring its clean close message and
   * falling back to SIGKILL after the grace period.
   */
  async stop(): Promise<void> {
    const child = this.#child;
    this.#child = null;
    if (child === null) {
      return;
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    const exited = new Promise<void>((resolveExit) => {
      child.once('exit', () => {
        resolveExit();
      });
    });
    if (child.connected) {
      child.send({ type: 'close' });
    }
    await Promise.race([
      exited,
      new Promise<void>((resolveTimeout) => {
        setTimeout(resolveTimeout, 1000);
      }),
    ]);
    child.kill('SIGKILL');
    await exited;
  }
}

/**
 * Runs one real child process for a soak job: it writes the job's output
 * bytes to a real file and reports its kernel peak RSS. The parent uses
 * that measured peak rather than any generated or clamped value.
 *
 * @param input - Output file, bytes to write and declared memory cap.
 * @returns Measured peak MB and actual bytes written.
 */
export async function runJobChild(input: {
  outputPath: string;
  bytes: number;
  capMb: number;
}): Promise<{ peakMb: number; bytesWritten: number }> {
  mkdirSync(dirname(input.outputPath), { recursive: true });
  const child = spawn(
    process.execPath,
    [JOB_CHILD, input.outputPath, String(input.bytes), String(input.capMb)],
    { cwd: REPO_ROOT, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout = `${stdout}${chunk.toString('utf8')}`.slice(-4000);
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = `${stderr}${chunk.toString('utf8')}`.slice(-4000);
  });
  const code = await new Promise<number | null>((resolveExit) => {
    child.once('exit', (exitCode) => {
      resolveExit(exitCode);
    });
  });
  if (code !== 0) {
    throw new Error(`job child failed (${String(code)}): ${stderr.trim()}`);
  }
  const lines = stdout
    .trim()
    .split('\n')
    .filter((line) => line.trim() !== '');
  const last = lines.at(-1);
  if (last === undefined) {
    throw new Error('job child printed no measurement');
  }
  const parsed = JSON.parse(last) as { peakMb?: unknown; bytesWritten?: unknown };
  if (typeof parsed.peakMb !== 'number' || typeof parsed.bytesWritten !== 'number') {
    throw new Error('job child measurement is missing peakMb or bytesWritten');
  }
  return { peakMb: parsed.peakMb, bytesWritten: parsed.bytesWritten };
}

/** Absolute repo root used by the child process helpers. */
export const SOAK_REPO_ROOT = resolve(REPO_ROOT);
