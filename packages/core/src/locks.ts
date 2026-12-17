import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { z } from 'zod';

import { CutwrightError, finding } from './findings.js';
import type { Finding } from './findings.js';

/**
 * A held machine lock (architecture section 9): the lock file path and the
 * release that frees it. A node holds one for the duration of its work so a
 * second heavy or GPU node waits instead of oversubscribing the machine.
 */
export interface LockHandle {
  readonly path: string;
  /**
   * Frees the lock, removing or unlocking its lock file.
   *
   * @returns A promise that resolves once the lock is free.
   */
  release(): Promise<void>;
}

/** Machine-wide heavy lock file path (architecture section 9). */
export const HEAVY_LOCK_PATH = '~/.cache/cutwright/heavy.lock';

/**
 * Shared GPU lock file path (architecture section 9). The default is
 * generic (task P14.08): an instance whose other tools already share a
 * different lock file points `CUTWRIGHT_GPU_LOCK_PATH` at it instead of
 * the product naming that instance's tools folder.
 */
export const GPU_LOCK_PATH = '~/.cache/cutwright/gpu.lock';

/** Environment variable that overrides {@link GPU_LOCK_PATH} (P14.08). */
export const GPU_LOCK_PATH_ENV_VAR = 'CUTWRIGHT_GPU_LOCK_PATH';

/**
 * Finding code for an edit folder already running under a live process: the
 * run lock of architecture sections 8 and 9 (task P1.10, `E43xx` range).
 */
export const EDIT_RUNNING_CODE = 'CR-E4301' as const;

/**
 * Finding code for a lock file whose filesystem operation failed,
 * including an aborted wait (task P1.10, `E43xx` range).
 */
export const LOCK_IO_CODE = 'CR-E4303' as const;

/**
 * Finding code for a lock taken over from a dead process: the takeover is
 * reported as info so the user sees why a stale lock did not block the run
 * (task P1.10, `I43xx` range).
 */
export const STALE_LOCK_TAKEOVER_CODE = 'CR-I4301' as const;

/**
 * Options for {@link FileLocks}: the lock file paths (section 9 defaults,
 * overridable in tests) and a sink notified when a stale lock is taken over
 * from a dead process.
 */
export interface FileLocksOptions {
  /** Heavy lock file path; a leading `~/` expands to the home directory. */
  heavyLockPath?: string;
  /**
   * GPU lock file path; a leading `~/` expands to the home directory.
   * When omitted, `CUTWRIGHT_GPU_LOCK_PATH` wins over the generic default.
   */
  gpuLockPath?: string;
  /** Called with a finding when a stale lock is taken over. */
  onStaleLock?: (staleFinding: Finding) => void;
  /** Process liveness probe; defaults to `process.kill(pid, 0)`. */
  isProcessAlive?: (pid: number) => boolean;
}

/**
 * Boundary schema for one lock file body: the holder's pid, host and the
 * random token proving ownership, parsed before any of it is trusted or
 * the file is treated as belonging to a live process.
 */
const LockHolderSchema = z.strictObject({
  pid: z.number().int().positive(),
  host: z.string().min(1),
  token: z.string().min(1).optional(),
});

/** One parsed lock holder: who holds the lock file and under which token. */
interface LockHolder {
  pid: number;
  host: string;
  token?: string;
}

/** What one lock-file read found: no file, an unreadable body, or a holder. */
type LockFileSnapshot =
  { kind: 'missing' } | { kind: 'unreadable' } | { kind: 'held'; holder: LockHolder };

/** Delay between lock-file polls while a live holder keeps the lock. */
const LOCK_POLL_INTERVAL_MS = 10;

/** Milliseconds one `flock` attempt may take to report ready before it counts as failed. */
const FLOCK_ATTEMPT_TIMEOUT_MS = 5_000;

/** Milliseconds between SIGTERM and SIGKILL when a flock helper is released. */
const FLOCK_KILL_GRACE_MS = 2_000;

/**
 * Sleeper program `flock(1)` execs once it holds the lock: it writes
 * the ownership record (pid, host, token) into the lock file, reports
 * readiness on stdout, then idles. It exits when its stdin reaches
 * EOF, which happens when the owning process dies for any reason, so
 * a killed run can never orphan a held flock. Arguments after `--`
 * are the lock path, owner pid, host and token.
 */
const FLOCK_HELPER_SOURCE = [
  "const fs = require('node:fs');",
  'const [lockPath, pid, host, token] = process.argv.slice(1);',
  "fs.writeFileSync(lockPath, JSON.stringify({ pid: Number(pid), host, token }) + '\\n');",
  "process.stdout.write('ready\\n');",
  'process.stdin.resume();',
  "process.stdin.on('end', () => process.exit(0));",
  'setInterval(() => {}, 1000);',
].join('\n');

/**
 * Reads the `code` property of a Node filesystem error, when present.
 *
 * @param error - The caught error.
 * @returns The error code such as `EEXIST`, or undefined.
 */
function filesystemErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const code: unknown = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Tests whether a failure is a missing file, the outcome a vanishing lock
 * file races to while another process takes or releases it.
 *
 * @param error - The caught error.
 * @returns True when the error reports `ENOENT`.
 */
function isMissingFile(error: unknown): boolean {
  return filesystemErrorCode(error) === 'ENOENT';
}

/**
 * Builds the CR-E4303 error for a failed lock operation, keeping the
 * underlying failure as the cause.
 *
 * @param message - What the lock operation was trying to do.
 * @param cause - The underlying failure, when there is one.
 * @returns The error to throw.
 */
function lockIoError(message: string, cause?: unknown): CutwrightError {
  const options = cause === undefined ? undefined : { cause };
  return new CutwrightError(finding(LOCK_IO_CODE, { message }), options);
}

/**
 * Refuses to keep waiting for a lock once the run signal has fired: waiting
 * for a lock is exactly when the user presses Ctrl-C, so every wait path
 * checks the signal instead of blocking the interrupt.
 *
 * @param signal - Caller cancellation signal.
 * @param message - What the lock operation was trying to do.
 * @throws {CutwrightError} CR-E4303 when the signal is already aborted.
 */
function throwIfSignalAborted(signal: AbortSignal, message: string): void {
  if (signal.aborted) {
    throw lockIoError(message, signal.reason);
  }
}

/**
 * Default liveness probe: signal 0 asks the kernel whether the process
 * exists without delivering a signal. `EPERM` means the process exists
 * under another user; every other failure (including an out-of-range pid
 * a dead lock file can name) means it does not run here.
 *
 * @param pid - Process id named by a lock file.
 * @returns True when a process with that id exists on this machine.
 */
function defaultIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return filesystemErrorCode(error) === 'EPERM';
  }
}

/**
 * Expands a leading `~/` in a lock path to the home directory, so the
 * section 9 defaults (`~/.cache/...`) become the absolute paths the
 * filesystem calls need. Absolute and relative paths pass through.
 *
 * @param lockPath - Lock file path from the options or a section 9 default.
 * @returns The expanded path.
 */
function expandHomePath(lockPath: string): string {
  if (lockPath === '~') {
    return homedir();
  }
  return lockPath.startsWith('~/') ? join(homedir(), lockPath.slice(2)) : lockPath;
}

/**
 * Reads the GPU lock path override from an environment map, treating an
 * unset, empty or whitespace-only `CUTWRIGHT_GPU_LOCK_PATH` as no override
 * (task P14.08). The value is a machine-local path; callers must not
 * print it into shared logs beyond the lock diagnostics themselves.
 *
 * @param env - Environment to read the override from.
 * @returns The trimmed override path, or undefined when unset.
 */
export function gpuLockPathFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const value = env[GPU_LOCK_PATH_ENV_VAR]?.trim();
  return value === undefined || value === '' ? undefined : value;
}

/**
 * Resolves the effective shared GPU lock path: the
 * `CUTWRIGHT_GPU_LOCK_PATH` override when set, else the generic default
 * {@link GPU_LOCK_PATH}, with `~/` expanded and the result made
 * absolute (task P14.08). The Python tools resolve the same variable
 * in `cutwright_py.gpu`, so TypeScript and Python contend on one file.
 *
 * @param env - Environment to read the override from.
 * @returns The absolute GPU lock file path.
 */
export function resolveGpuLockPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return resolve(expandHomePath(gpuLockPathFromEnv(env) ?? GPU_LOCK_PATH));
}

/**
 * Parses one lock file body, returning null for every unreadable shape:
 * a racing release already removed it, the JSON is broken, or a field is
 * missing. Callers treat null as a stale lock they may take over.
 *
 * @param lockText - Lock file contents.
 * @returns The holder, or null when the contents name no holder.
 */
function parseLockHolder(lockText: string): LockHolder | null {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(lockText) as unknown;
  } catch {
    return null;
  }
  const parsedHolder = LockHolderSchema.safeParse(parsedJson);
  if (!parsedHolder.success) {
    return null;
  }
  return {
    pid: parsedHolder.data.pid,
    host: parsedHolder.data.host,
    ...(parsedHolder.data.token === undefined ? {} : { token: parsedHolder.data.token }),
  };
}

/**
 * Waits one lock poll interval. The wait is short enough that the abort
 * check at the top of the polling loop stays responsive to Ctrl-C.
 *
 * @param milliseconds - Delay in milliseconds.
 * @returns Resolves after the delay.
 */
async function sleep(milliseconds: number): Promise<void> {
  await new Promise<void>((resolvePromise) => {
    setTimeout(resolvePromise, milliseconds);
  });
}

/**
 * File-backed machine locks of architecture section 9: one heavy node and
 * one GPU user across the machine, and one run per edit folder.
 *
 * The heavy and GPU locks share one protocol with the Python tools
 * (`cutwright_py.gpu`): a persistent lock file guarded by an OS `flock`
 * (R5b P2 finding 2). The file is created once and never unlinked, so
 * every contender always locks the same inode; the flock itself, not
 * the ownership record inside the file, decides who holds the lock,
 * and a holder that dies releases it in the kernel. Waiters poll with
 * non-blocking flock attempts until the run signal stops them. The
 * ownership record (pid, host, token) is diagnostic only.
 *
 * The per-edit run lock refuses instead of waiting (a second run of
 * the same edit is a usage error, not a queue), but it now uses the
 * same persistent-inode flock: one non-blocking attempt decides the
 * winner in the kernel, so no stale-record recovery can ever unlink
 * a newly acquired live lock (R5b P1 blocker 2). The JSON record in
 * the file is diagnostic only (pid and host for the CR-E4301 refusal
 * and the CR-I4301 takeover note); release drops the flock and never
 * unlinks the file.
 */
export class FileLocks implements Locks {
  /** Absolute heavy lock file path. */
  readonly #heavyLockPath: string;

  /** Absolute GPU lock file path. */
  readonly #gpuLockPath: string;

  /** Notified with a CR-I4301 finding per stale takeover, when supplied. */
  readonly #onStaleLock: ((staleFinding: Finding) => void) | undefined;

  /** Liveness probe for the pid named in an existing lock file. */
  readonly #isProcessAlive: (pid: number) => boolean;

  /**
   * Creates file locks.
   *
   * @param options - Lock file paths and takeover sink.
   */
  constructor(options: FileLocksOptions = {}) {
    this.#heavyLockPath = resolve(expandHomePath(options.heavyLockPath ?? HEAVY_LOCK_PATH));
    // An explicit option wins, then the CUTWRIGHT_GPU_LOCK_PATH override,
    // then the generic default (P14.08): resolveGpuLockPath applies the
    // last two, so the constructor stays a one-line precedence chain.
    this.#gpuLockPath =
      options.gpuLockPath === undefined
        ? resolveGpuLockPath(process.env)
        : resolve(expandHomePath(options.gpuLockPath));
    this.#onStaleLock = options.onStaleLock;
    this.#isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive;
  }

  /**
   * Takes the machine-wide heavy lock under the shared flock protocol,
   * waiting while any process (TypeScript or Python) holds it.
   *
   * @param signal - Aborts the wait when the run is interrupted.
   * @returns The held heavy lock.
   * @throws {CutwrightError} CR-E4303 when the wait is aborted or the lock
   *   file cannot be used.
   */
  acquireHeavy(signal: AbortSignal): Promise<LockHandle> {
    return this.#acquireFlock(this.#heavyLockPath, signal);
  }

  /**
   * Takes the shared GPU lock under the unified flock protocol shared
   * with `cutwright_py.gpu_lock`, waiting while any process holds it.
   *
   * @param signal - Aborts the wait when the run is interrupted.
   * @returns The held GPU lock.
   * @throws {CutwrightError} CR-E4303 when the wait is aborted or the lock
   *   file cannot be used.
   */
  acquireGpu(signal: AbortSignal): Promise<LockHandle> {
    return this.#acquireFlock(this.#gpuLockPath, signal);
  }

  /**
   * Takes the run lock of one edit folder (`<editDir>/.cutwright/lock`),
   * refusing a second run while the recorded holder still lives.
   *
   * @param editDir - Edit folder whose run lock is taken.
   * @param signal - Aborts the wait when the run is interrupted.
   * @returns The held run lock.
   * @throws {CutwrightError} CR-E4301 naming the live holder's pid and host
   *   when one holds the lock; CR-E4303 when the wait is aborted or the
   *   lock file cannot be created.
   */
  async acquireRunLock(editDir: string, signal: AbortSignal): Promise<LockHandle> {
    const lockPath = join(resolve(editDir), '.cutwright', 'lock');
    try {
      await mkdir(dirname(lockPath), { recursive: true });
    } catch (error) {
      throw lockIoError(`Creating the lock directory for ${lockPath} failed.`, error);
    }
    throwIfSignalAborted(signal, `Waiting for the lock at ${lockPath} was aborted.`);
    // The record found before the attempt describes whoever held the
    // file last; the flock attempt alone decides ownership now. Two
    // waiters that both judged that record stale can never both win,
    // and neither can unlink the winner's live lock, because the
    // persistent file is never unlinked at all.
    const priorSnapshot = await this.#readLockFile(lockPath);
    const ownershipToken = randomUUID();
    const holder = await this.#tryFlockOnce(lockPath, ownershipToken, signal);
    if (holder !== null) {
      if (priorSnapshot.kind === 'unreadable') {
        this.#reportStaleTakeover(lockPath, null);
      } else if (priorSnapshot.kind === 'held') {
        this.#reportStaleTakeover(
          lockPath,
          priorSnapshot.holder,
          !this.#isStaleHolder(priorSnapshot.holder),
        );
      }
      return this.#flockHandleFor(lockPath, holder);
    }
    throwIfSignalAborted(signal, `Waiting for the lock at ${lockPath} was aborted.`);
    // Contended: a live process holds the flock. Its diagnostic record
    // is written right after it acquires the flock, so re-read briefly
    // until the record names the holder instead of its predecessor.
    let contendedSnapshot = await this.#readLockFile(lockPath);
    for (let attempt = 0; attempt < 20 && contendedSnapshot.kind !== 'held'; attempt += 1) {
      throwIfSignalAborted(signal, `Waiting for the lock at ${lockPath} was aborted.`);
      await sleep(LOCK_POLL_INTERVAL_MS);
      contendedSnapshot = await this.#readLockFile(lockPath);
    }
    const liveHolder: LockHolder | null =
      contendedSnapshot.kind === 'held' ? contendedSnapshot.holder : null;
    throw new CutwrightError(
      finding(EDIT_RUNNING_CODE, {
        message:
          liveHolder === null
            ? `The edit at ${editDir} is already running.`
            : `The edit at ${editDir} is already running ` +
              `in process ${String(liveHolder.pid)} on ${liveHolder.host}.`,
        data: {
          ...(liveHolder === null ? {} : { pid: liveHolder.pid, host: liveHolder.host }),
          lockPath,
          editDir,
        },
        location: { file: lockPath },
      }),
    );
  }

  /**
   * Takes one machine lock under the persistent-inode flock protocol:
   * polling non-blocking flock attempts until one wins or the run
   * signal stops the wait. The lock file is created if missing and
   * never unlinked, so every contender locks the same inode a Python
   * `flock` holder uses.
   *
   * @param lockPath - Absolute lock file path to take.
   * @param signal - Aborts the wait when the run is interrupted.
   * @returns The held lock handle.
   * @throws {CutwrightError} CR-E4303 when the wait is aborted or the lock
   *   file cannot be used.
   */
  async #acquireFlock(lockPath: string, signal: AbortSignal): Promise<LockHandle> {
    const ownershipToken = randomUUID();
    try {
      await mkdir(dirname(lockPath), { recursive: true });
    } catch (error) {
      throw lockIoError(`Creating the lock directory for ${lockPath} failed.`, error);
    }
    for (;;) {
      throwIfSignalAborted(signal, `Waiting for the lock at ${lockPath} was aborted.`);
      const holder = await this.#tryFlockOnce(lockPath, ownershipToken, signal);
      if (holder !== null) {
        return this.#flockHandleFor(lockPath, holder);
      }
      await sleep(LOCK_POLL_INTERVAL_MS);
    }
  }

  /**
   * Makes one non-blocking flock attempt on `lockPath` through the
   * `flock(1)` utility: it exits at once when another process holds
   * the lock (a contended attempt, reported as null), or execs the
   * sleeper helper that writes the ownership record and reports
   * ready on stdout. The succeeded child is the lock holder: it
   * keeps the flock until it exits.
   *
   * @param lockPath - Absolute lock file path to contend for.
   * @param ownershipToken - Token written into the ownership record.
   * @param signal - Aborts a single attempt; the caller re-checks it.
   * @returns The holding child process, or null when contended.
   * @throws {CutwrightError} CR-E4303 when the lock path is not a usable
   *   file, `flock` cannot start, or an attempt never reports ready.
   */
  async #tryFlockOnce(
    lockPath: string,
    ownershipToken: string,
    signal: AbortSignal,
  ): Promise<ChildProcess | null> {
    // Creating the file here (and opening it as a plain file) both
    // guarantees the persistent inode every contender shares and
    // turns a directory or blocked path into an immediate CR-E4303
    // instead of an endless contended poll. Opening and closing a
    // separate descriptor never disturbs the holder's flock.
    try {
      const probeHandle = await open(lockPath, 'a');
      await probeHandle.close();
    } catch (error) {
      throw lockIoError(`Opening the lock file ${lockPath} failed.`, error);
    }
    return new Promise<ChildProcess | null>((resolveAttempt, rejectAttempt) => {
      let settled = false;
      const child = spawn(
        'flock',
        [
          '-n',
          lockPath,
          process.execPath,
          '-e',
          FLOCK_HELPER_SOURCE,
          '--',
          lockPath,
          String(process.pid),
          hostname(),
          ownershipToken,
        ],
        { stdio: ['pipe', 'pipe', 'pipe'] },
      );
      const attemptTimer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        signal.removeEventListener('abort', onAttemptAbort);
        child.kill('SIGKILL');
        rejectAttempt(lockIoError(`Taking the lock at ${lockPath} timed out.`, undefined));
      }, FLOCK_ATTEMPT_TIMEOUT_MS);
      /**
       * Settles the attempt once, cleaning up the timer and listener.
       *
       * @param holder - Holding child, or null when contended or aborted.
       */
      const settle = (holder: ChildProcess | null): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(attemptTimer);
        signal.removeEventListener('abort', onAttemptAbort);
        resolveAttempt(holder);
      };
      /**
       * Aborts one attempt: the child never became the holder, so it
       * is killed and the attempt reports contended; the caller's
       * loop then throws the aborted-wait error.
       */
      const onAttemptAbort = (): void => {
        child.kill('SIGKILL');
        settle(null);
      };
      signal.addEventListener('abort', onAttemptAbort, { once: true });
      child.stdout.on('data', () => {
        settle(child);
      });
      child.on('error', (error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(attemptTimer);
        signal.removeEventListener('abort', onAttemptAbort);
        rejectAttempt(lockIoError(`Starting the lock helper for ${lockPath} failed.`, error));
      });
      child.on('close', () => {
        // Exiting before the ready line means the flock was held by
        // someone else (`flock -n` exits 1 without execing the helper).
        settle(null);
      });
    });
  }

  /**
   * Builds the handle for one flock holder: releasing ends the
   * helper's stdin and terminates it, which drops the flock in the
   * kernel. The lock file itself is never unlinked.
   *
   * @param lockPath - Absolute lock file path held.
   * @param holder - Helper child process holding the flock.
   * @returns The held lock handle.
   */
  #flockHandleFor(lockPath: string, holder: ChildProcess): LockHandle {
    let released = false;
    return {
      path: lockPath,
      release: async (): Promise<void> => {
        if (released) {
          return;
        }
        released = true;
        if (holder.exitCode !== null || holder.signalCode !== null) {
          return;
        }
        await new Promise<void>((resolveRelease) => {
          const killTimer = setTimeout(() => {
            holder.kill('SIGKILL');
          }, FLOCK_KILL_GRACE_MS);
          holder.once('close', () => {
            clearTimeout(killTimer);
            resolveRelease();
          });
          holder.stdin?.end();
          holder.kill('SIGTERM');
        });
      },
    };
  }

  /**
   * Reads one lock file into a snapshot that keeps the three outcomes
   * the run-lock path must tell apart: no file at all, an unreadable
   * body (a corrupt or foreign record), and a parsed holder. The flock
   * decides ownership; this record is diagnostic only.
   *
   * @param lockPath - Absolute lock file path to inspect.
   * @returns The snapshot of what the read found.
   */
  async #readLockFile(lockPath: string): Promise<LockFileSnapshot> {
    let lockText: string;
    try {
      lockText = await readFile(lockPath, 'utf8');
    } catch (error) {
      return isMissingFile(error) ? { kind: 'missing' } : { kind: 'unreadable' };
    }
    const holder = parseLockHolder(lockText);
    return holder === null ? { kind: 'unreadable' } : { kind: 'held', holder };
  }

  /**
   * Tests whether a read holder proves a live process here: the file must
   * name this host (a pid means nothing across machines) and a pid that
   * still exists. Anything else is the stale file of a dead run.
   *
   * @param holder - Holder read from the lock file, when readable.
   * @returns True when the lock file may be taken over.
   */
  #isStaleHolder(holder: LockHolder): boolean {
    if (holder.host !== hostname()) {
      return true;
    }
    return !this.#isProcessAlive(holder.pid);
  }

  /**
   * Notifies the stale-takeover sink with a CR-I4301 finding naming the
   * dead holder, so the user sees why a stale lock did not block the run.
   *
   * @param lockPath - Absolute lock file path taken over.
   * @param holder - Prior holder read from the file, or null for an
   *   unreadable body.
   * @param priorRecordNamedLiveProcess - True when the prior record
   *   named a live process here, so the flock (not the record) proved
   *   that process was not holding the lock.
   */
  #reportStaleTakeover(
    lockPath: string,
    holder: LockHolder | null,
    priorRecordNamedLiveProcess = false,
  ): void {
    this.#onStaleLock?.(
      finding(STALE_LOCK_TAKEOVER_CODE, {
        message:
          holder === null
            ? `Took over the stale lock at ${lockPath} from a process that is no longer running.`
            : priorRecordNamedLiveProcess
              ? `Took over the lock at ${lockPath} from process ${String(holder.pid)} ` +
                `on ${holder.host}, whose flock was free, so it did not hold the lock.`
              : `Took over the stale lock at ${lockPath} from process ${String(holder.pid)} ` +
                `on ${holder.host}, which is no longer running.`,
        data: {
          lockPath,
          pid: holder?.pid ?? null,
          host: holder?.host ?? null,
        },
        location: { file: lockPath },
      }),
    );
  }
}

/**
 * Machine-guard locks a node context may take (constitution C9).
 *
 * The executor in P1.10 implements these against the section 9 lock files:
 * one heavy node at a time across the machine, one GPU user at a time, and
 * one run per edit folder. Every acquisition is abortable, because waiting
 * for a lock is exactly when the user presses Ctrl-C.
 */
export interface Locks {
  /**
   * Takes the machine-wide heavy lock.
   *
   * @param signal - Aborts the wait when the run is interrupted.
   * @returns The held heavy lock.
   */
  acquireHeavy(signal: AbortSignal): Promise<LockHandle>;
  /**
   * Takes the shared GPU lock.
   *
   * @param signal - Aborts the wait when the run is interrupted.
   * @returns The held GPU lock.
   */
  acquireGpu(signal: AbortSignal): Promise<LockHandle>;
  /**
   * Takes the run lock of one edit folder, refusing a second live run.
   *
   * @param editDir - Edit folder whose run lock is taken.
   * @param signal - Aborts the wait when the run is interrupted.
   * @returns The held run lock.
   */
  acquireRunLock(editDir: string, signal: AbortSignal): Promise<LockHandle>;
}
