import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { CutwrightError, finding } from '@cutwright/core';
import { renderChoicesTable, validateChoices } from '@cutwright/takes';

import type { CommandContext, CommandOutcome } from '../render.js';
import { loadPicksFixture, resolvePicksPaths } from './picks-serve.js';
import type { PicksPaths } from './picks-serve.js';
import {
  acquirePicksServerLock,
  defaultIsProcessAlive,
  hashTakesDocumentFile,
  probePicksServerHealth,
  readPicksServerState,
  spawnManagedPicksServer,
  waitForManagedPicksServer,
} from './picks-server.js';
import type {
  PicksDurationProbe,
  PicksServerHealthProbe,
  PicksServerLock,
  PicksServerRequest,
  PicksServerState,
} from './picks-server.js';

export { servePicksCommand } from './picks-serve.js';
export {
  PICKS_SERVER_INSTANCE_ENV,
  PICKS_SERVER_LOCK_FILE,
  PICKS_SERVER_STATE_FILE,
  acquirePicksServerLock,
  hashTakesDocumentText,
  readPicksServerState,
  removePicksServerState,
  waitForManagedPicksServer,
  writePicksServerState,
} from './picks-server.js';
export type {
  PicksDurationProbe,
  PicksServerHealthProbe,
  PicksServerLock,
  PicksServerRequest,
  PicksServerSpawnDeps,
  PicksServerState,
} from './picks-server.js';

/**
 * `cutwright picks` (task P4.02): the human gate command.
 *
 * `--open` starts the managed picks server (a detached child serving
 * the page on loopback, spawned through the non-CLI
 * `bin/cutwright-picks-serve` entry, never a hidden CLI flag), records
 * it in `.cutwright/picks-server.json`, and prints its URL; `--status`
 * reads that state back; `--read` validates the saved
 * `edit/choices.json` against `takes.yaml` and prints the choices
 * table. Exactly one mode is required.
 *
 * The target path may name the reel folder (holding `edit/`), the
 * `edit` folder itself, or the `takes.yaml` file. File layout mirrors
 * the legacy take-pick tool: manifest and clips under
 * `tmp/take-choice/`, the page and choices under `edit/`. The serve
 * mode itself lives in `picks-serve.ts`. This file runs past the
 * 300-line guide on purpose: the three modes share one server
 * inspection verdict, and splitting that agreement across modules
 * would hide the reuse rules `--open` depends on.
 */

/**
 * Injectable seams of the picks command, faked in tests.
 */
export interface PicksCommandDeps {
  /** Proxy duration probe; defaults to the shared takes/media probe. */
  probeDurationSeconds?: PicksDurationProbe;
  /** Starts the detached managed server; defaults to spawning the serve entry. */
  startManagedServer?: (request: PicksServerRequest) => Promise<PicksServerState>;
  /** Whether a pid is still running; defaults to signal 0. */
  isProcessAlive?: (pid: number) => boolean;
  /** Asks a recorded server which takes document it serves; defaults to its health route. */
  probeServerHealth?: PicksServerHealthProbe;
  /** Stops a stale recorded server (only ever called for a server that answered as ours). */
  stopProcess?: (pid: number) => void;
  /** Records managed-server state; defaults to the atomic state writer (serve mode seam). */
  writeServerState?: (reelDir: string, state: PicksServerState) => Promise<void>;
  /** Probes the proxy dimensions for the 4K render guard; defaults to the shared media probe. */
  probeProxyDimensions?: (
    proxyPath: string,
    signal: AbortSignal | undefined,
  ) => Promise<{ width: number | null; height: number | null }>;
  /** Takes the shared heavy lock for clip renders; defaults to the machine file lock. */
  acquireHeavyLock?: (signal: AbortSignal | undefined) => Promise<{ release: () => Promise<void> }>;
  /** Takes the exclusive picks-server ownership lock; defaults to the reel lock file. */
  acquireServerLock?: (
    reelDir: string,
    signal: AbortSignal | undefined,
  ) => Promise<PicksServerLock>;
}

/**
 * Arguments of `cutwright picks`.
 */
export interface PicksCommandArgs {
  /** Edit folder, edit folder's `edit` subfolder, or takes.yaml (defaults to the cwd). */
  path?: string;
  /** Start the managed server and print its URL. */
  open?: boolean;
  /** Validate the saved choices against takes.yaml and print them. */
  read?: boolean;
  /** Show the managed server and gate status. */
  status?: boolean;
}

/** Finding code when no takes document exists at the target. */
const PATH_NOT_FOUND_CODE = 'CR-E8002';
/** Finding code for a command line without exactly one picks mode. */
const USAGE_CODE = 'CR-E8001';
/** Finding code for a choices file problem (the takes input code). */
const CHOICES_INPUT_CODE = 'CR-E3701';

/** Poll interval while a stale server is asked to exit. */
const STALE_EXIT_POLL_MS = 50;
/** How long a stale server is given to exit before the new child tries the port. */
const STALE_EXIT_TIMEOUT_MS = 2_000;

/** How a recorded server state relates to the takes document asked for. */
type PicksServerInspection =
  | { verdict: 'absent' }
  | { verdict: 'dead' | 'unreachable' | 'starting'; state: PicksServerState }
  | { verdict: 'stale' | 'reusable'; state: PicksServerState };

/**
 * Inspects a recorded server before trusting it: pid liveness, the
 * paths it was started for, and its health answer (which takes
 * document it actually serves). A pid alone never proves reuse, so a
 * recycled pid or an edited takes.yaml cannot read as running. A
 * live child still rendering its clips has recorded a `starting`
 * state and is not listening yet: that is its own verdict, never
 * "unreachable", so a second `--open` waits on it instead of
 * spawning a duplicate that renders the same clips concurrently.
 *
 * @param paths - Resolved target paths.
 * @param expectedHash - Hash of the takes document on disk now.
 * @param deps - Command seams.
 * @returns The verdict and, when recorded, the state.
 */
async function inspectPicksServer(
  paths: PicksPaths,
  expectedHash: string,
  deps: PicksCommandDeps,
): Promise<PicksServerInspection> {
  const state = readPicksServerState(paths.reelDir);
  if (state === undefined) {
    return { verdict: 'absent' };
  }
  const isAlive = deps.isProcessAlive ?? defaultIsProcessAlive;
  if (!isAlive(state.pid)) {
    return { verdict: 'dead', state };
  }
  if (state.starting === true) {
    return { verdict: 'starting', state };
  }
  const probe = deps.probeServerHealth ?? probePicksServerHealth;
  const healthHash = await probe(state).catch(() => undefined);
  if (healthHash === undefined) {
    return { verdict: 'unreachable', state };
  }
  // The health route answered as a picks server, so it is ours and a
  // mismatch is safe to act on: reusable only when paths and the
  // served document both match what is on disk now.
  const reusable =
    state.takesPath === paths.takesPath &&
    state.choicesPath === paths.choicesPath &&
    state.takesHash === expectedHash &&
    healthHash === expectedHash;
  return { verdict: reusable ? 'reusable' : 'stale', state };
}

/**
 * Hashes the takes document on disk for a reuse check, or an empty
 * string when it cannot be read (no recorded server can match it).
 *
 * @param takesPath - Absolute takes.yaml path.
 * @returns The hex digest, or an empty string.
 */
async function currentTakesHash(takesPath: string): Promise<string> {
  try {
    return await hashTakesDocumentFile(takesPath);
  } catch {
    return '';
  }
}

/**
 * Builds the `--status` outcome: whether the managed server verifiably
 * runs for this takes document, and whether choices are saved yet.
 * The choices line is always reported (finding 13).
 *
 * @param paths - Resolved target paths.
 * @param deps - Command seams.
 * @returns The outcome.
 */
async function statusOutcome(paths: PicksPaths, deps: PicksCommandDeps): Promise<CommandOutcome> {
  const inspection = await inspectPicksServer(paths, await currentTakesHash(paths.takesPath), deps);
  const running = inspection.verdict === 'reusable';
  const starting = inspection.verdict === 'starting';
  const choicesSaved = existsSync(paths.choicesPath);
  const choicesLine = choicesSaved
    ? 'Choices are saved; run cutwright picks --read to validate them.'
    : 'No choices saved yet.';
  let firstLine = 'Picks server is not running.';
  if (running) {
    firstLine = `Picks server is running at ${inspection.state.url} (pid ${String(inspection.state.pid)}).`;
  } else if (starting) {
    firstLine = `Picks server is starting at ${inspection.state.url} (pid ${String(inspection.state.pid)}).`;
  } else if (inspection.verdict === 'stale') {
    firstLine =
      'Picks server is not running (the recorded server serves a different takes document).';
  } else if (inspection.verdict === 'unreachable') {
    firstLine = 'Picks server is not running (the recorded server does not answer).';
  }
  return {
    command: 'picks',
    result: {
      running,
      ...(running || starting
        ? {
            pid: inspection.state.pid,
            port: inspection.state.port,
            url: inspection.state.url,
            ...(starting ? { starting: true } : {}),
          }
        : {}),
      choicesPath: paths.choicesPath,
      choicesSaved,
    },
    findings: [],
    humanLines: [firstLine, choicesLine],
  };
}

/**
 * Waits briefly for a stopped stale server to exit, so the new child
 * can bind the port it held.
 *
 * @param pid - Process id asked to exit.
 * @param isProcessAlive - Pid liveness check.
 */
async function waitForProcessExit(
  pid: number,
  isProcessAlive: (pid: number) => boolean,
): Promise<void> {
  const deadlineMs = Date.now() + STALE_EXIT_TIMEOUT_MS;
  while (Date.now() < deadlineMs && isProcessAlive(pid)) {
    await new Promise<void>((resolvePromise) => {
      setTimeout(resolvePromise, STALE_EXIT_POLL_MS);
    });
  }
}

/**
 * Builds the `--open` outcome: reuse a verifiably matching managed
 * server, wait for one that is still starting (never spawn a second
 * child rendering the same clips), stop a stale one of ours, or
 * start one through the starter seam and report its URL.
 *
 * @param paths - Resolved target paths.
 * @param deps - Command seams.
 * @returns The outcome.
 */
async function openOutcome(
  paths: PicksPaths,
  deps: PicksCommandDeps,
  signal?: AbortSignal,
): Promise<CommandOutcome> {
  // Exclusive reel ownership for the whole inspect/spawn/wait: two
  // concurrent --open calls can never both pass the absent check
  // and spawn children that render the same clips on the same port.
  // The second waits here, then re-inspects and reuses the first's
  // ready server.
  const acquireLock =
    deps.acquireServerLock ??
    ((reelDir: string, lockSignal: AbortSignal | undefined) =>
      acquirePicksServerLock(reelDir, {
        ...(lockSignal === undefined ? {} : { signal: lockSignal }),
        ...(deps.isProcessAlive === undefined ? {} : { isProcessAlive: deps.isProcessAlive }),
      }));
  const lock = await acquireLock(paths.reelDir, signal);
  try {
    const expectedHash = await currentTakesHash(paths.takesPath);
    let inspection = await inspectPicksServer(paths, expectedHash, deps);
    if (inspection.verdict === 'starting') {
      // The recorded child is alive and rendering; wait for its ready
      // state (as long as the child lives), then judge it afresh.
      const isAlive = deps.isProcessAlive ?? defaultIsProcessAlive;
      const startingPid = inspection.state.pid;
      await waitForManagedPicksServer({
        reelDir: paths.reelDir,
        childPid: startingPid,
        logPath: join(paths.reelDir, '.cutwright', 'picks-server.log'),
        isChildAlive: () => isAlive(startingPid),
        ...(inspection.state.instanceId === undefined
          ? {}
          : { instanceId: inspection.state.instanceId }),
      });
      inspection = await inspectPicksServer(paths, expectedHash, deps);
    }
    if (inspection.verdict === 'reusable') {
      return {
        command: 'picks',
        result: {
          running: true,
          pid: inspection.state.pid,
          port: inspection.state.port,
          url: inspection.state.url,
          reused: true,
        },
        findings: [],
        humanLines: [`Picks server already running at ${inspection.state.url}.`],
      };
    }
    if (inspection.verdict === 'stale') {
      // SIGTERM only a server still proven to be the recorded instance
      // (health answered with its pid + instance id, and the record on
      // disk still names it): a replaced record is never signalled.
      const current = readPicksServerState(paths.reelDir);
      if (
        current?.pid === inspection.state.pid &&
        current.instanceId === inspection.state.instanceId
      ) {
        const stopProcess =
          deps.stopProcess ??
          ((pid: number): void => {
            try {
              process.kill(pid, 'SIGTERM');
            } catch {
              // Already gone: the spawn below is the recovery.
            }
          });
        stopProcess(inspection.state.pid);
        await waitForProcessExit(
          inspection.state.pid,
          deps.isProcessAlive ?? defaultIsProcessAlive,
        );
      }
    }
    const start = deps.startManagedServer ?? spawnManagedPicksServer;
    const started = await start({
      takesPath: paths.takesPath,
      reelDir: paths.reelDir,
      instanceId: lock.instanceId,
    });
    return {
      command: 'picks',
      result: {
        running: true,
        pid: started.pid,
        port: started.port,
        url: started.url,
        reused: false,
      },
      findings: [],
      humanLines: [`Picks page: ${started.url}`],
    };
  } finally {
    await lock.release().catch(() => undefined);
  }
}

/**
 * Builds the `--read` outcome: the saved choices validated against
 * the manifest, printed as the takepick tables.
 *
 * @param paths - Resolved target paths.
 * @param deps - Command seams.
 * @param signal - Cancellation signal.
 * @returns The outcome.
 */
async function readOutcome(
  paths: PicksPaths,
  deps: PicksCommandDeps,
  signal: AbortSignal | undefined,
): Promise<CommandOutcome> {
  if (!existsSync(paths.choicesPath)) {
    return {
      command: 'picks',
      findings: [
        finding(CHOICES_INPUT_CODE, {
          message: 'No choices saved yet for this reel.',
          hint: 'Run cutwright picks --open, pick one take per line and save, then run cutwright picks --read.',
          location: { file: paths.choicesPath },
          data: { choicesPath: paths.choicesPath },
        }),
      ],
    };
  }
  // Validation only: the transcript is not read here (finding 4).
  const { manifest } = await loadPicksFixture(paths, deps, signal, false);
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(paths.choicesPath, 'utf8')) as unknown;
  } catch (error) {
    throw new CutwrightError(
      finding(CHOICES_INPUT_CODE, {
        message: `The saved choices in ${paths.choicesPath} are not valid JSON.`,
        hint: 'Save the choices again on the picks page, or fix the JSON, then run cutwright picks --read.',
        location: { file: paths.choicesPath },
        data: { choicesPath: paths.choicesPath },
      }),
      { cause: error },
    );
  }
  const choices = validateChoices(parsed, manifest);
  return {
    command: 'picks',
    result: {
      valid: true,
      choicesPath: paths.choicesPath,
      choices,
    },
    findings: [],
    humanLines: renderChoicesTable(manifest, choices).split('\n'),
  };
}

/**
 * Runs `cutwright picks [path] [--open|--read|--status]`: `--open`
 * starts (or reuses) the managed picks server and prints its URL,
 * `--status` reports the server and the gate, and `--read` validates
 * the saved choices against `takes.yaml` and prints them. Exactly
 * one mode is required.
 *
 * @param args - Target path and mode switch.
 * @param context - Run context.
 * @param deps - Duration probe and server starter seams (tests fake them).
 * @returns The outcome: findings, the result value, and human lines.
 */
export async function picksCommand(
  args: PicksCommandArgs,
  context: CommandContext,
  deps: PicksCommandDeps = {},
): Promise<CommandOutcome> {
  try {
    const targetPath = resolve(context.cwd, args.path ?? '.');
    const paths = resolvePicksPaths(targetPath);
    if (paths === undefined) {
      return {
        command: 'picks',
        findings: [
          finding(PATH_NOT_FOUND_CODE, {
            message: `No takes.yaml found in ${targetPath}.`,
            hint: 'Run the match-takes node first, or pass the edit folder, its edit subfolder, or the takes.yaml file.',
            location: { file: targetPath },
            data: { path: targetPath },
          }),
        ],
      };
    }
    const selected = [args.open, args.read, args.status].filter((flag) => flag === true).length;
    if (selected !== 1) {
      return {
        command: 'picks',
        findings: [
          finding(USAGE_CODE, {
            message: 'Pass exactly one of --open, --read or --status.',
            hint: 'Run cutwright picks --help for the exact arguments and flags.',
          }),
        ],
      };
    }
    if (args.status === true) {
      return await statusOutcome(paths, deps);
    }
    if (args.read === true) {
      return await readOutcome(paths, deps, context.signal);
    }
    return await openOutcome(paths, deps, context.signal);
  } catch (error) {
    if (error instanceof CutwrightError) {
      return { command: 'picks', findings: [error.finding] };
    }
    throw error;
  }
}
