import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CutroomError, finding } from '@cutroom/core';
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

/** State file of the managed picks server, under the reel's `.cutroom/` folder. */
export const PICKS_SERVER_STATE_FILE = 'picks-server.json';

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
  const statePath = join(reelDir, '.cutroom', PICKS_SERVER_STATE_FILE);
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
  const { pid, port, url, takesPath, choicesPath, takesHash, starting } = validated.data;
  return {
    pid,
    port,
    url,
    takesPath,
    choicesPath,
    ...(takesHash === undefined ? {} : { takesHash }),
    ...(starting === undefined ? {} : { starting }),
  };
}

/**
 * Writes the managed server state file atomically (temp sibling,
 * fsynced, then renamed), creating the `.cutroom` folder when needed.
 *
 * @param reelDir - Reel folder.
 * @param state - The state to record.
 */
export async function writePicksServerState(
  reelDir: string,
  state: PicksServerState,
): Promise<void> {
  const statePath = join(reelDir, '.cutroom', PICKS_SERVER_STATE_FILE);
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
    throw new CutroomError(
      finding(FILE_PROBLEM_CODE, {
        message: `The picks server state ${statePath} could not be written.`,
        hint: 'Check that the reel folder is writable and has enough free space, then run cutroom picks --open again.',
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
 * given pid (a newer server may have replaced it).
 *
 * @param reelDir - Reel folder.
 * @param pid - Process id that owned the state.
 */
export async function removePicksServerState(reelDir: string, pid: number): Promise<void> {
  const current = readPicksServerState(reelDir);
  if (current?.pid === pid) {
    const statePath = join(reelDir, '.cutroom', PICKS_SERVER_STATE_FILE);
    try {
      await rm(statePath, { force: true });
    } catch (error) {
      throw new CutroomError(
        finding(FILE_PROBLEM_CODE, {
          message: `The picks server state ${statePath} could not be removed.`,
          hint: 'Check that the reel folder is writable, then run cutroom picks --open again.',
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
 * @throws {CutroomError} When the child exits before recording a ready state.
 */
export async function waitForManagedPicksServer(options: {
  reelDir: string;
  childPid: number;
  logPath: string;
  isChildAlive: () => boolean;
  pollIntervalMs?: number;
}): Promise<PicksServerState> {
  const pollIntervalMs = options.pollIntervalMs ?? SERVER_POLL_INTERVAL_MS;
  for (;;) {
    const state = readPicksServerState(options.reelDir);
    if (state?.pid === options.childPid && state.starting !== true) {
      return state;
    }
    if (!options.isChildAlive()) {
      throw new CutroomError(
        finding(SERVER_START_CODE, {
          message: 'The picks server could not start.',
          hint: `Read ${options.logPath} for the server error, fix it, then run cutroom picks --open again.`,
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
  /** Serve entry to spawn; defaults to `bin/cutroom-picks-serve` beside this package. */
  binPath?: string;
}

/**
 * The default managed-server starter: spawns the non-CLI serve entry
 * (`bin/cutroom-picks-serve`) detached, its output going to
 * `.cutroom/picks-server.log`, then waits while the child is alive
 * for its ready state.
 *
 * @param request - Takes document and reel folder to serve.
 * @param deps - Spawn seams (tests point the bin at a missing path).
 * @returns The recorded server state.
 * @throws {CutroomError} `CR-E8004` when the log folder or file cannot
 *   be opened; otherwise when the child exits before recording state.
 */
export async function spawnManagedPicksServer(
  request: PicksServerRequest,
  deps: PicksServerSpawnDeps = {},
): Promise<PicksServerState> {
  const binPath =
    deps.binPath ??
    join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'cutroom-picks-serve');
  const logDir = join(request.reelDir, '.cutroom');
  const logPath = join(logDir, 'picks-server.log');
  let logFd: number;
  try {
    mkdirSync(logDir, { recursive: true });
    logFd = openSync(logPath, 'a');
  } catch (error) {
    throw new CutroomError(
      finding(FILE_PROBLEM_CODE, {
        message: `The picks server log ${logPath} could not be opened.`,
        hint: 'Check that the reel folder is writable and has enough free space, then run cutroom picks --open again.',
        location: { file: logPath },
        data: {
          path: logPath,
          detail: error instanceof Error ? error.message : 'unknown error',
        },
      }),
      { cause: error },
    );
  }
  const child = spawn(binPath, [request.takesPath], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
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
    return typeof payload.takesHash === 'string' ? payload.takesHash : undefined;
  } catch {
    return undefined;
  }
}
