import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { link, mkdir, open, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CutwrightError, finding } from '@cutwright/core';
import { z } from 'zod';

/**
 * Managed picks server state and spawning (task P4.02, split from the
 * picks command): the on-disk server record, waiting for the detached
 * child, and the health probe `--status` and `--open` use before they
 * trust a recorded pid. The child records a starting state before it
 * renders any clip, and the parent waits while the child is alive, so
 * a slow first render (dozens of x264 clips) is never cut off by a
 * fixed startup timeout.
 */

/** State file of the managed picks server, under the reel's `.cutwright/` folder. */
export const PICKS_SERVER_STATE_FILE = 'picks-server.json';

/** Ownership lock file of the managed picks server, beside the state file. */
export const PICKS_SERVER_LOCK_FILE = 'picks-server.lock';

/** Environment variable carrying the startup owner's instance id to the serve child. */
export const PICKS_SERVER_INSTANCE_ENV = 'CUTWRIGHT_PICKS_INSTANCE_ID';

/** Finding code for a file that cannot be read or written. */
const FILE_PROBLEM_CODE = 'CR-E8004';
/** Finding code when the managed server process fails to start. */
const SERVER_START_CODE = 'CR-E2001';
/** Poll interval while waiting for the managed child's state file. */
const SERVER_POLL_INTERVAL_MS = 50;
/** How long a health probe waits for the recorded server, in milliseconds. */
const HEALTH_TIMEOUT_MS = 2_000;

/**
 * Recorded state of one managed picks server.
 */
export interface PicksServerState {
  /** Process id of the server child. */
  pid: number;
  /** Port the server listens on. */
  port: number;
  /** Base URL of the picks page. */
  url: string;
  /** Absolute path of the takes document being served. */
  takesPath: string;
  /** Absolute path of the choices file being saved. */
  choicesPath: string;
  /** SHA-256 of the takes document the server was started from. */
  takesHash?: string;
  /** True while the child is still rendering clips before it listens. */
  starting?: boolean;
  /**
   * Instance id of the startup that owns this record: the health
   * route reports the same id (with pid) so reuse and stop decisions
   * act only on the recorded instance, never a recycled pid.
   */
  instanceId?: string;
}

/**
 * The state file at the trust boundary: a positive pid, a real port
 * range, a loopback http URL on that port, and a takes hash when the
 * writer recorded one. Anything else reads as no state at all.
 */
const PicksServerStateSchema = z.looseObject({
  pid: z.number().int().positive(),
  port: z.number().int().min(1).max(65535),
  url: z.url().refine((value) => {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1';
  }, 'must be a loopback http URL'),
  takesPath: z.string().min(1),
  choicesPath: z.string().min(1),
  takesHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  starting: z.boolean().optional(),
  instanceId: z.string().min(1).optional(),
});

/**
 * Reads the proxy duration in seconds for one proxy file.
 *
 * @param proxyPath - Absolute proxy video path.
 * @param signal - Cancellation signal for the probe.
 * @returns The duration in seconds.
 */
export type PicksDurationProbe = (
  proxyPath: string,
  signal: AbortSignal | undefined,
) => Promise<number>;

/**
 * Request handed to the managed-server starter.
 */
export interface PicksServerRequest {
  /** Absolute path of the takes document to serve. */
  takesPath: string;
  /** Reel folder (the parent of the folder holding takes.yaml). */
  reelDir: string;
  /**
   * Instance id of the startup owning the serve child (the `--open`
   * lock holder passes its own); generated when absent.
   */
  instanceId?: string;
}

/** The exclusive picks-server ownership lock: one startup at a time per reel. */
export interface PicksServerLock {
  /** Instance id naming this lock acquisition (and the server state it starts). */
  instanceId: string;
  /** Frees the lock when it still carries this instance id. */
  release: () => Promise<void>;
}

/**
 * Probes a recorded server's health route: resolves with the takes
 * hash it reports, or undefined when it does not answer as a picks
 * server (dead, recycled pid, or another program on the port).
 */
export type PicksServerHealthProbe = (state: PicksServerState) => Promise<string | undefined>;

/**
 * Checks whether a process id is still running (signal 0).
 *
 * @param pid - Process id to check.
 * @returns True when the process exists.
 */
export function defaultIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Reads and validates the managed server state file of one reel.
 *
 * @param reelDir - Reel folder.
 * @returns The state, or undefined when missing or malformed.
 */
export function readPicksServerState(reelDir: string): PicksServerState | undefined {
  const statePath = join(reelDir, '.cutwright', PICKS_SERVER_STATE_FILE);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(statePath, 'utf8')) as unknown;
  } catch {
    return undefined;
  }
  const validated = PicksServerStateSchema.safeParse(parsed);
  if (!validated.success) {
    return undefined;
  }
  // The recorded URL must name the recorded port explicitly: a URL
  // with no port (or a different one) cannot be the server this state
  // describes, so the state reads as absent rather than half-trusted.
  const urlPort = new URL(validated.data.url).port;
  if (Number(urlPort) !== validated.data.port) {
    return undefined;
  }
  const { pid, port, url, takesPath, choicesPath, takesHash, starting, instanceId } =
    validated.data;
  return {
    pid,
    port,
    url,
    takesPath,
    choicesPath,
    ...(takesHash === undefined ? {} : { takesHash }),
    ...(starting === undefined ? {} : { starting }),
    ...(instanceId === undefined ? {} : { instanceId }),
  };
}

/**
 * Writes the managed server state file atomically (temp sibling,
 * fsynced, then renamed), creating the `.cutwright` folder when needed.
 *
 * @param reelDir - Reel folder.
 * @param state - The state to record.
 */
export async function writePicksServerState(
  reelDir: string,
  state: PicksServerState,
): Promise<void> {
  const statePath = join(reelDir, '.cutwright', PICKS_SERVER_STATE_FILE);
  const directory = dirname(statePath);
  const tempPath = join(directory, `.picks-server-${randomUUID()}.tmp`);
  try {
    await mkdir(directory, { recursive: true });
    const handle = await open(tempPath, 'w');
    try {
      await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tempPath, statePath);
    const directoryHandle = await open(directory, 'r');
    try {
      await directoryHandle.sync();
    } finally {
      await directoryHandle.close();
    }
  } catch (error) {
    // No temp file survives a failed write, and the failure surfaces
    // as the registered file code with the state path named.
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw new CutwrightError(
      finding(FILE_PROBLEM_CODE, {
        message: `The picks server state ${statePath} could not be written.`,
        hint: 'Check that the reel folder is writable and has enough free space, then run cutwright picks --open again.',
        location: { file: statePath },
        data: {
          path: statePath,
          detail: error instanceof Error ? error.message : 'unknown error',
        },
      }),
      { cause: error },
    );
  }
}

/**
 * Removes the managed server state file when it still names the
 * given pid (and, when an instance id is given, that instance: a
 * newer server may have replaced the record, and a recycled pid
 * must never let cleanup delete another instance's state).
 *
 * @param reelDir - Reel folder.
 * @param pid - Process id that owned the state.
 * @param instanceId - Instance id that owned the state, when known.
 */
export async function removePicksServerState(
  reelDir: string,
  pid: number,
  instanceId?: string,
): Promise<void> {
  const current = readPicksServerState(reelDir);
  if (current?.pid === pid && (instanceId === undefined || current.instanceId === instanceId)) {
    const statePath = join(reelDir, '.cutwright', PICKS_SERVER_STATE_FILE);
    try {
      await rm(statePath, { force: true });
    } catch (error) {
      throw new CutwrightError(
        finding(FILE_PROBLEM_CODE, {
          message: `The picks server state ${statePath} could not be removed.`,
          hint: 'Check that the reel folder is writable, then run cutwright picks --open again.',
          location: { file: statePath },
          data: {
            path: statePath,
            detail: error instanceof Error ? error.message : 'unknown error',
          },
        }),
        { cause: error },
      );
    }
  }
}

/** Boundary schema for one ownership lock file body. */
const PicksServerLockSchema = z.looseObject({
  pid: z.number().int().positive(),
  instanceId: z.string().min(1),
});

/** Poll interval while a live startup owns the reel. */
const SERVER_LOCK_POLL_INTERVAL_MS = 25;

/**
 * Takes the exclusive picks-server ownership lock of one reel:
 * exactly one startup (an `--open` parent, or a directly run serve)
 * may inspect, render and spawn at a time, so concurrent `--open`
 * calls can never both render the same clips or bind the same port.
 * The lock file is created by hard-linking a fully written staging
 * file (atomic, like the machine locks); a live holder is waited
 * out (the signal still stops the wait), a dead holder's file is
 * taken over only while a re-read still shows that same holder.
 * Release unlinks only while the file still carries this instance.
 *
 * @param reelDir - Reel folder holding `.cutwright/`.
 * @param options - Instance id, cancellation signal, liveness and poll seams.
 * @returns The held lock, naming its instance id.
 * @throws {CutwrightError} `CR-E8004` when the wait is aborted or the
 *   lock file cannot be created or removed.
 */
export async function acquirePicksServerLock(
  reelDir: string,
  options: {
    instanceId?: string;
    signal?: AbortSignal;
    isProcessAlive?: (pid: number) => boolean;
    pollIntervalMs?: number;
  } = {},
): Promise<PicksServerLock> {
  const instanceId = options.instanceId ?? randomUUID();
  const isAlive = options.isProcessAlive ?? defaultIsProcessAlive;
  const pollIntervalMs = options.pollIntervalMs ?? SERVER_LOCK_POLL_INTERVAL_MS;
  const lockPath = join(reelDir, '.cutwright', PICKS_SERVER_LOCK_FILE);
  const holderRecord = `${JSON.stringify({ pid: process.pid, instanceId })}\n`;
  const lockIoError = (message: string, cause?: unknown): CutwrightError =>
    new CutwrightError(
      finding(FILE_PROBLEM_CODE, {
        message,
        hint: 'Check that the reel folder is writable, then run cutwright picks --open again.',
        location: { file: lockPath },
        data: { path: lockPath, instanceId },
      }),
      cause === undefined ? undefined : { cause },
    );
  try {
    await mkdir(dirname(lockPath), { recursive: true });
  } catch (error) {
    throw lockIoError(`The picks server lock folder for ${lockPath} could not be created.`, error);
  }
  for (;;) {
    if (options.signal?.aborted === true) {
      throw lockIoError(
        `Waiting for the picks server lock at ${lockPath} was cancelled.`,
        options.signal.reason,
      );
    }
    const stagingPath = `${lockPath}.tmp-${String(process.pid)}-${instanceId}`;
    try {
      await writeFile(stagingPath, holderRecord, { flag: 'wx', encoding: 'utf8' });
    } catch (error) {
      throw lockIoError(`The picks server lock ${lockPath} could not be created.`, error);
    }
    let created = false;
    try {
      await link(stagingPath, lockPath);
      created = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        await unlink(stagingPath).catch(() => undefined);
        throw lockIoError(`The picks server lock ${lockPath} could not be created.`, error);
      }
    }
    await unlink(stagingPath).catch(() => undefined);
    if (created) {
      return {
        instanceId,
        release: async (): Promise<void> => {
          try {
            const current = PicksServerLockSchema.safeParse(
              JSON.parse(await readFile(lockPath, 'utf8')) as unknown,
            );
            if (current.success && current.data.instanceId === instanceId) {
              await rm(lockPath, { force: true });
            }
          } catch {
            // Already gone or replaced: never delete another holder's lock.
          }
        },
      };
    }
    // The lock is held: read its holder and wait, or take over a dead one.
    let holder: z.infer<typeof PicksServerLockSchema> | null = null;
    let missing = false;
    try {
      const parsed = PicksServerLockSchema.safeParse(
        JSON.parse(await readFile(lockPath, 'utf8')) as unknown,
      );
      holder = parsed.success ? parsed.data : null;
    } catch {
      missing = true;
    }
    if (missing) {
      continue;
    }
    if (holder !== null && !isAlive(holder.pid)) {
      // Dead holder: unlink only while a re-read still shows it.
      try {
        const reread = PicksServerLockSchema.safeParse(
          JSON.parse(await readFile(lockPath, 'utf8')) as unknown,
        );
        if (
          reread.success &&
          reread.data.pid === holder.pid &&
          reread.data.instanceId === holder.instanceId
        ) {
          await rm(lockPath, { force: true });
        }
      } catch {
        // Vanished or replaced meanwhile: the next loop retries cleanly.
      }
      continue;
    }
    await new Promise<void>((resolvePromise) => {
      setTimeout(resolvePromise, pollIntervalMs);
    });
  }
}

/**
 * Hashes takes document text (SHA-256 hex), the value the server
 * state records so a stale server is detectable after an edit.
 *
 * @param text - The takes.yaml file text.
 * @returns The hex digest.
 */
export function hashTakesDocumentText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Hashes the takes document currently on disk.
 *
 * @param takesPath - Absolute takes.yaml path.
 * @returns The hex digest.
 */
export async function hashTakesDocumentFile(takesPath: string): Promise<string> {
  return hashTakesDocumentText(await readFile(takesPath, 'utf8'));
}

/**
 * Waits for the managed child to record its ready state, for as long
 * as the child is alive: the child renders every clip before it
 * listens, and a real first run routinely takes longer than any fixed
 * startup timeout. A starting state (recorded before rendering) keeps
 * the wait observable without making `--open` fail early.
 *
 * @param options - Reel folder, child pid, log path and liveness check.
 * @returns The recorded ready state.
 * @throws {CutwrightError} When the child exits before recording a ready state.
 */
export async function waitForManagedPicksServer(options: {
  reelDir: string;
  childPid: number;
  logPath: string;
  isChildAlive: () => boolean;
  pollIntervalMs?: number;
  /** When given, only the ready state of this instance counts (a recycled pid never does). */
  instanceId?: string;
}): Promise<PicksServerState> {
  const pollIntervalMs = options.pollIntervalMs ?? SERVER_POLL_INTERVAL_MS;
  for (;;) {
    const state = readPicksServerState(options.reelDir);
    if (
      state?.pid === options.childPid &&
      state.starting !== true &&
      (options.instanceId === undefined || state.instanceId === options.instanceId)
    ) {
      return state;
    }
    if (!options.isChildAlive()) {
      throw new CutwrightError(
        finding(SERVER_START_CODE, {
          message: 'The picks server could not start.',
          hint: `Read ${options.logPath} for the server error, fix it, then run cutwright picks --open again.`,
          data: { logPath: options.logPath, pid: options.childPid },
        }),
      );
    }
    await new Promise<void>((resolvePromise) => {
      setTimeout(resolvePromise, pollIntervalMs);
    });
  }
}

/**
 * Injectable seams of {@link spawnManagedPicksServer}.
 */
export interface PicksServerSpawnDeps {
  /** Serve entry to spawn; defaults to `bin/cutwright-picks-serve` beside this package. */
  binPath?: string;
}

/**
 * The default managed-server starter: spawns the non-CLI serve entry
 * (`bin/cutwright-picks-serve`) detached, its output going to
 * `.cutwright/picks-server.log`, then waits while the child is alive
 * for its ready state.
 *
 * @param request - Takes document and reel folder to serve.
 * @param deps - Spawn seams (tests point the bin at a missing path).
 * @returns The recorded server state.
 * @throws {CutwrightError} `CR-E8004` when the log folder or file cannot
 *   be opened; otherwise when the child exits before recording state.
 */
export async function spawnManagedPicksServer(
  request: PicksServerRequest,
  deps: PicksServerSpawnDeps = {},
): Promise<PicksServerState> {
  const binPath =
    deps.binPath ??
    join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'cutwright-picks-serve');
  const logDir = join(request.reelDir, '.cutwright');
  const logPath = join(logDir, 'picks-server.log');
  let logFd: number;
  try {
    mkdirSync(logDir, { recursive: true });
    logFd = openSync(logPath, 'a');
  } catch (error) {
    throw new CutwrightError(
      finding(FILE_PROBLEM_CODE, {
        message: `The picks server log ${logPath} could not be opened.`,
        hint: 'Check that the reel folder is writable and has enough free space, then run cutwright picks --open again.',
        location: { file: logPath },
        data: {
          path: logPath,
          detail: error instanceof Error ? error.message : 'unknown error',
        },
      }),
      { cause: error },
    );
  }
  const instanceId = request.instanceId ?? randomUUID();
  const child = spawn(binPath, [request.takesPath], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: { ...process.env, [PICKS_SERVER_INSTANCE_ENV]: instanceId },
  });
  closeSync(logFd);
  // A spawn failure (the bin missing or not executable) fires
  // 'error' instead of 'exit': record it so the wait loop below ends
  // with the could-not-start finding instead of polling forever.
  let spawnFailed = false;
  child.on('error', (error) => {
    spawnFailed = true;
    try {
      appendFileSync(logPath, `could not spawn the picks server: ${error.message}\n`);
    } catch {
      // The log hint in the thrown finding already names the path.
    }
  });
  child.unref();
  const childPid = child.pid ?? -1;
  return waitForManagedPicksServer({
    reelDir: request.reelDir,
    childPid,
    logPath,
    instanceId,
    isChildAlive: () => !spawnFailed && child.exitCode === null && child.signalCode === null,
  });
}

/**
 * The default health probe: asks the recorded server's health route
 * which takes document it serves, so reuse checks compare documents
 * and not just pids (a recycled pid reads alive but answers nothing).
 *
 * @param state - The recorded server state.
 * @returns The takes hash the server reports, or undefined when unreachable.
 */
export async function probePicksServerHealth(state: PicksServerState): Promise<string | undefined> {
  try {
    const url = new URL(state.url);
    const response = await fetch(new URL('/health', url), {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    if (!response.ok) {
      return undefined;
    }
    const payload = (await response.json()) as Record<string, unknown>;
    // The payload must claim this port and health: any program that
    // merely answers JSON on the recorded port is not our server.
    if (payload.ok !== true || payload.port !== state.port) {
      return undefined;
    }
    // When the record names an instance, the answering process must
    // prove it is that instance (pid + instance id from /health): a
    // recycled pid or a newer server on the port never passes.
    if (
      state.instanceId !== undefined &&
      (payload.instanceId !== state.instanceId || payload.pid !== state.pid)
    ) {
      return undefined;
    }
    return typeof payload.takesHash === 'string' ? payload.takesHash : undefined;
  } catch {
    return undefined;
  }
}
