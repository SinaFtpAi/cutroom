import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, unlink, writeFile } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { z } from 'zod';

import { CutroomError, finding } from './findings.js';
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
export const HEAVY_LOCK_PATH = '~/.cache/cutroom/heavy.lock';

/** Shared GPU lock file path (architecture section 9). */
export const GPU_LOCK_PATH = '~/.cache/sina-tools/gpu.lock';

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
  /** GPU lock file path; a leading `~/` expands to the home directory. */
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
 * Tests whether a failure is the exclusive-create collision that means
 * the lock file already exists under a holder.
 *
 * @param error - The caught error.
 * @returns True when the error reports `EEXIST`.
 */
function isExistingFile(error: unknown): boolean {
  return filesystemErrorCode(error) === 'EEXIST';
}

/**
 * Builds the CR-E4303 error for a failed lock operation, keeping the
 * underlying failure as the cause.
 *
 * @param message - What the lock operation was trying to do.
 * @param cause - The underlying failure, when there is one.
 * @returns The error to throw.
 */
function lockIoError(message: string, cause?: unknown): CutroomError {
  const options = cause === undefined ? undefined : { cause };
  return new CutroomError(finding(LOCK_IO_CODE, { message }), options);
}

/**
 * Refuses to keep waiting for a lock once the run signal has fired: waiting
 * for a lock is exactly when the user presses Ctrl-C, so every wait path
 * checks the signal instead of blocking the interrupt.
 *
 * @param signal - Caller cancellation signal.
 * @param message - What the lock operation was trying to do.
 * @throws {CutroomError} CR-E4303 when the signal is already aborted.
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
 * (`cutroom_py.gpu`): a persistent lock file guarded by an OS `flock`
 * (R5b P2 finding 2). The file is created once and never unlinked, so
 * every contender always locks the same inode; the flock itself, not
 * the ownership record inside the file, decides who holds the lock,
 * and a holder that dies releases it in the kernel. Waiters poll with
 * non-blocking flock attempts until the run signal stops them. The
 * ownership record (pid, host, token) is diagnostic only.
 *
 * The per-edit run lock is TypeScript-only and refuses instead of
 * waiting, so it keeps its exclusively created JSON record: a live
 * holder refuses the new run with CR-E4301, a dead holder's file is
 * taken over with a CR-I4301 info finding through `onStaleLock`, and
 * release only unlinks while the token still matches this acquisition.
 * No Python flock holder ever uses that path, so its unlink takeover
 * can never orphan a flock.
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
    this.#gpuLockPath = resolve(expandHomePath(options.gpuLockPath ?? GPU_LOCK_PATH));
    this.#onStaleLock = options.onStaleLock;
    this.#isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive;
  }

  /**
   * Takes the machine-wide heavy lock under the shared flock protocol,
   * waiting while any process (TypeScript or Python) holds it.
   *
   * @param signal - Aborts the wait when the run is interrupted.
   * @returns The held heavy lock.
   * @throws {CutroomError} CR-E4303 when the wait is aborted or the lock
   *   file cannot be used.
   */
  acquireHeavy(signal: AbortSignal): Promise<LockHandle> {
    return this.#acquireFlock(this.#heavyLockPath, signal);
  }

  /**
   * Takes the shared GPU lock under the unified flock protocol shared
   * with `cutroom_py.gpu_lock`, waiting while any process holds it.
   *
   * @param signal - Aborts the wait when the run is interrupted.
   * @returns The held GPU lock.
   * @throws {CutroomError} CR-E4303 when the wait is aborted or the lock
   *   file cannot be used.
   */
  acquireGpu(signal: AbortSignal): Promise<LockHandle> {
    return this.#acquireFlock(this.#gpuLockPath, signal);
  }

  /**
   * Takes the run lock of one edit folder (`<editDir>/.cutroom/lock`),
   * refusing a second run while the recorded holder still lives.
   *
   * @param editDir - Edit folder whose run lock is taken.
   * @param signal - Aborts the wait when the run is interrupted.
   * @returns The held run lock.
   * @throws {CutroomError} CR-E4301 naming the live holder's pid and host
   *   when one holds the lock; CR-E4303 when the wait is aborted or the
   *   lock file cannot be created.
   */
  acquireRunLock(editDir: string, signal: AbortSignal): Promise<LockHandle> {
    return this.#acquire(join(resolve(editDir), '.cutroom', 'lock'), signal, false, editDir);
  }

  /**
   * Takes one lock file: exclusively creating it under a fresh ownership
   * token, waiting out a live holder when `waitForLiveHolder` holds (the
   * heavy and GPU locks), refusing at once when it does not (the run
   * lock), and taking over a dead holder's file with a CR-I4301 finding.
   *
   * @param lockPath - Absolute lock file path to take.
   * @param signal - Aborts the wait when the run is interrupted.
   * @param waitForLiveHolder - True to poll until a live holder releases.
   * @param editDirectory - Edit folder for the CR-E4301 message, run lock only.
   * @returns The held lock.
   */
  async #acquire(
    lockPath: string,
    signal: AbortSignal,
    waitForLiveHolder: boolean,
    editDirectory: string | undefined,
  ): Promise<LockHandle> {
    const ownershipToken = randomUUID();
    try {
      await mkdir(dirname(lockPath), { recursive: true });
    } catch (error) {
      throw lockIoError(`Creating the lock directory for ${lockPath} failed.`, error);
    }
    for (;;) {
      throwIfSignalAborted(signal, `Waiting for the lock at ${lockPath} was aborted.`);
      if (await this.#tryCreateLockFile(lockPath, ownershipToken)) {
        return this.#handleFor(lockPath, ownershipToken);
      }
      const snapshot = await this.#readLockFile(lockPath);
      if (snapshot.kind === 'missing') {
        // The holder released between our failed create and this read;
        // retrying the create is the whole answer, no takeover finding.
        continue;
      }
      if (snapshot.kind === 'unreadable' || this.#isStaleHolder(snapshot.holder)) {
        const tookOver = await this.#takeOverStaleLock(
          lockPath,
          snapshot.kind === 'held' ? snapshot.holder : null,
        );
        if (!tookOver) {
          await sleep(LOCK_POLL_INTERVAL_MS);
        }
        continue;
      }
      const holder = snapshot.holder;
      if (!waitForLiveHolder) {
        // Only the run lock refuses instead of waiting, and it is the one
        // caller that passes its edit folder for the message.
        throw new CutroomError(
          finding(EDIT_RUNNING_CODE, {
            message:
              `The edit at ${editDirectory ?? lockPath} is already running ` +
              `in process ${String(holder.pid)} on ${holder.host}.`,
            data: { pid: holder.pid, host: holder.host, lockPath, editDir: editDirectory },
            location: { file: lockPath },
          }),
        );
      }
      await sleep(LOCK_POLL_INTERVAL_MS);
    }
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
   * @throws {CutroomError} CR-E4303 when the wait is aborted or the lock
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
   * @throws {CutroomError} CR-E4303 when the lock path is not a usable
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
   * Tries to create one lock file exclusively, fully written. The holder
   * record is first written to a uniquely named staging file beside the
   * lock, then hard-linked onto the lock path: `link` fails atomically
   * when the lock already exists, so exactly one waiter wins, and every
   * reader only ever sees a complete record (never the empty file a
   * direct exclusive create briefly exposes). The staging file is
   * removed either way; a crash between link and removal leaves only a
   * staging file, never a corrupt lock.
   *
   * @param lockPath - Absolute lock file path to create.
   * @param ownershipToken - Token naming this acquisition as the holder.
   * @returns True when this call created and filled the file.
   * @throws {CutroomError} CR-E4303 when staging or linking fails for a
   *   reason other than the file already existing.
   */
  async #tryCreateLockFile(lockPath: string, ownershipToken: string): Promise<boolean> {
    const stagingPath = `${lockPath}.tmp-${String(process.pid)}-${ownershipToken}`;
    const holderRecord = `${JSON.stringify({
      pid: process.pid,
      host: hostname(),
      token: ownershipToken,
    })}\n`;
    try {
      await writeFile(stagingPath, holderRecord, { flag: 'wx', encoding: 'utf8' });
    } catch (error) {
      throw lockIoError(`Writing the lock staging file ${stagingPath} failed.`, error);
    }
    try {
      await link(stagingPath, lockPath);
      return true;
    } catch (error) {
      if (isExistingFile(error)) {
        return false;
      }
      throw lockIoError(`Creating the lock file ${lockPath} failed.`, error);
    } finally {
      await unlink(stagingPath).catch(() => undefined);
    }
  }

  /**
   * Reads one lock file into a snapshot that keeps the three outcomes the
   * acquisition loop must tell apart: no file at all (the holder just
   * released, so retry the create), an unreadable body (corrupt or a
   * racing writer, so verify before any takeover), and a parsed holder.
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
   * Takes over one stale lock file: re-reading it first and unlinking
   * only while it still shows the stale body just judged, so a racing
   * release-plus-reacquire (a new live holder whose record replaced the
   * stale one) is never deleted by mistake. When the re-read shows a
   * different body, the takeover backs off without a finding and the
   * caller loops to judge the new holder. A file another waiter already
   * removed is the normal race here and counts as taken over.
   *
   * @param lockPath - Absolute lock file path to take over.
   * @param holder - Stale holder judged stale, or null for an unreadable body.
   * @returns True when the stale file was removed (or already gone).
   */
  async #takeOverStaleLock(lockPath: string, holder: LockHolder | null): Promise<boolean> {
    const currentSnapshot = await this.#readLockFile(lockPath);
    if (currentSnapshot.kind === 'missing') {
      this.#reportStaleTakeover(lockPath, holder);
      return true;
    }
    if (currentSnapshot.kind === 'held' && holder !== null) {
      const currentHolder = currentSnapshot.holder;
      const unchanged =
        currentHolder.pid === holder.pid &&
        currentHolder.host === holder.host &&
        currentHolder.token === holder.token;
      if (!unchanged) {
        return false;
      }
    } else if (currentSnapshot.kind === 'held' && holder === null) {
      // The body became readable since the first read: a writer finished
      // landing its record, so this file is no longer unreadable. Back
      // off; the caller's next loop judges the parsed holder.
      return false;
    }
    try {
      await unlink(lockPath);
    } catch (error) {
      if (!isMissingFile(error)) {
        throw lockIoError(`Removing the stale lock file ${lockPath} failed.`, error);
      }
    }
    this.#reportStaleTakeover(lockPath, holder);
    return true;
  }

  /**
   * Notifies the stale-takeover sink with a CR-I4301 finding naming the
   * dead holder, so the user sees why a stale lock did not block the run.
   *
   * @param lockPath - Absolute lock file path taken over.
   * @param holder - Stale holder removed, or null for an unreadable body.
   */
  #reportStaleTakeover(lockPath: string, holder: LockHolder | null): void {
    this.#onStaleLock?.(
      finding(STALE_LOCK_TAKEOVER_CODE, {
        message:
          holder === null
            ? `Took over the stale lock at ${lockPath} from a process that is no longer running.`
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

  /**
   * Builds the handle handed to one lock holder, whose release only
   * unlinks the file while it still carries this acquisition's token.
   *
   * @param lockPath - Absolute lock file path held.
   * @param ownershipToken - Token this acquisition wrote into the file.
   * @returns The held lock handle.
   */
  #handleFor(lockPath: string, ownershipToken: string): LockHandle {
    return {
      path: lockPath,
      release: async (): Promise<void> => {
        await this.#release(lockPath, ownershipToken);
      },
    };
  }

  /**
   * Frees one lock file when it still carries this acquisition's token.
   * A file already gone, unreadable, or since taken over by a new holder
   * is left alone: the stale file that remains is taken over by the next
   * run, which is safer than deleting another holder's lock.
   *
   * @param lockPath - Absolute lock file path to free.
   * @param ownershipToken - Token this acquisition wrote into the file.
   */
  async #release(lockPath: string, ownershipToken: string): Promise<void> {
    try {
      const holder = parseLockHolder(await readFile(lockPath, 'utf8'));
      if (holder?.token === ownershipToken) {
        await unlink(lockPath);
      }
    } catch {
      // The lock is already gone or unreadable; the next run takes over
      // any stale file that remains, so releasing never throws.
    }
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
