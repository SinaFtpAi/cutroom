import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { mkdir, open, readFile, rename } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import { probeMedia } from '@cutroom/media';
import { CutroomError, finding } from '@cutroom/core';
import {
  buildPicksManifest,
  execPicksCommand,
  parseTakesYaml,
  prunePicksClips,
  readTranscriptWordsFile,
  renderChoicesTable,
  renderPicksClips,
  renderPicksPage,
  startPicksServer,
  validateChoices,
} from '@cutroom/takes';
import type { PicksManifest, TakesDocument } from '@cutroom/takes';

import type { CommandContext, CommandOutcome } from '../render.js';
import {
  defaultIsProcessAlive,
  hashTakesDocumentFile,
  hashTakesDocumentText,
  probePicksServerHealth,
  readPicksServerState,
  removePicksServerState,
  spawnManagedPicksServer,
  writePicksServerState,
} from './picks-server.js';
import type {
  PicksDurationProbe,
  PicksServerHealthProbe,
  PicksServerRequest,
  PicksServerState,
} from './picks-server.js';

export {
  PICKS_SERVER_STATE_FILE,
  hashTakesDocumentText,
  readPicksServerState,
  removePicksServerState,
  waitForManagedPicksServer,
  writePicksServerState,
} from './picks-server.js';
export type {
  PicksDurationProbe,
  PicksServerHealthProbe,
  PicksServerRequest,
  PicksServerState,
} from './picks-server.js';

/**
 * `cutroom picks` (task P4.02): the human gate command.
 *
 * `--open` starts the managed picks server (a detached child serving
 * the page on loopback, spawned through the non-CLI
 * `bin/cutroom-picks-serve` entry, never a hidden CLI flag), records
 * it in `.cutroom/picks-server.json`, and prints its URL; `--status`
 * reads that state back; `--read` validates the saved
 * `edit/choices.json` against `takes.yaml` and prints the choices
 * table. Exactly one mode is required.
 *
 * The target path may name the reel folder (holding `edit/`), the
 * `edit` folder itself, or the `takes.yaml` file. File layout mirrors
 * the Studio takepick tool: manifest and clips under
 * `tmp/take-choice/`, the page and choices under `edit/`.
 */

/**
 * Injectable seams of the picks command, faked in tests.
 */
export interface PicksCommandDeps {
  /** Proxy duration probe; defaults to ffprobe through `@cutroom/media`. */
  probeDurationSeconds?: PicksDurationProbe;
  /** Starts the detached managed server; defaults to spawning the serve entry. */
  startManagedServer?: (request: PicksServerRequest) => Promise<PicksServerState>;
  /** Whether a pid is still running; defaults to signal 0. */
  isProcessAlive?: (pid: number) => boolean;
  /** Asks a recorded server which takes document it serves; defaults to its health route. */
  probeServerHealth?: PicksServerHealthProbe;
  /** Stops a stale recorded server (only ever called for a server that answered as ours). */
  stopProcess?: (pid: number) => void;
}

/**
 * Arguments of `cutroom picks`.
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
/** Finding code when ffprobe cannot read the proxy duration. */
const PROXY_UNREADABLE_CODE = 'CR-E3002';
/** Finding code for a file that cannot be read or written. */
const FILE_PROBLEM_CODE = 'CR-E8004';

/** Poll interval while a stale server is asked to exit. */
const STALE_EXIT_POLL_MS = 50;
/** How long a stale server is given to exit before the new child tries the port. */
const STALE_EXIT_TIMEOUT_MS = 2_000;

/**
 * Resolved file locations of one picks target.
 */
interface PicksPaths {
  /** Absolute path of the takes document. */
  takesPath: string;
  /** Folder holding takes.yaml and choices.json. */
  editDir: string;
  /** Reel folder, the parent of the edit folder. */
  reelDir: string;
  /** Absolute path of the saved choices file. */
  choicesPath: string;
}

/**
 * Locates the takes document a picks target names: the file itself,
 * `takes.yaml` in the folder, or `edit/takes.yaml` under a reel root.
 *
 * @param targetPath - Absolute target path.
 * @returns The resolved paths, or undefined when no takes document exists there.
 */
function resolvePicksPaths(targetPath: string): PicksPaths | undefined {
  let takesPath: string | undefined;
  try {
    if (statSync(targetPath).isFile() && targetPath.endsWith('takes.yaml')) {
      takesPath = targetPath;
    }
  } catch {
    return undefined;
  }
  if (takesPath === undefined && existsSync(join(targetPath, 'takes.yaml'))) {
    takesPath = join(targetPath, 'takes.yaml');
  }
  if (takesPath === undefined && existsSync(join(targetPath, 'edit', 'takes.yaml'))) {
    takesPath = join(targetPath, 'edit', 'takes.yaml');
  }
  if (takesPath === undefined) {
    return undefined;
  }
  const editDir = dirname(takesPath);
  return {
    takesPath,
    editDir,
    reelDir: dirname(editDir),
    choicesPath: join(editDir, 'choices.json'),
  };
}

/**
 * The default duration probe: ffprobe through the media package.
 *
 * @param proxyPath - Absolute proxy video path.
 * @param signal - Cancellation signal for the probe.
 * @returns The probed duration in seconds.
 * @throws {CutroomError} When the proxy has no readable duration.
 */
async function probeDurationWithMedia(
  proxyPath: string,
  signal: AbortSignal | undefined,
): Promise<number> {
  const probe = await probeMedia(proxyPath, signal === undefined ? {} : { signal });
  if (probe.durationSeconds === null) {
    throw new CutroomError(
      finding(PROXY_UNREADABLE_CODE, {
        message: `Could not probe the proxy ${proxyPath}.`,
        hint: 'Rebuild the proxy video, then run cutroom picks --read again.',
        location: { file: proxyPath },
        data: { path: proxyPath },
      }),
    );
  }
  return probe.durationSeconds;
}

/**
 * Loads one picks fixture: the parsed takes document and its
 * manifest. The serve path reads the transcript strictly (a broken
 * transcript fails with a finding); validation-only paths skip the
 * transcript entirely, because excerpts are the page's concern and a
 * missing transcript must never block a saved choice (finding 4).
 *
 * @param paths - Resolved target paths.
 * @param deps - Command seams.
 * @param signal - Cancellation signal.
 * @param includeTranscript - True on the serve path, false when validating choices.
 * @returns The document, its raw text, and the manifest.
 * @throws {CutroomError} From the takes parser, the probe, or the transcript reader.
 */
async function loadPicksFixture(
  paths: PicksPaths,
  deps: PicksCommandDeps,
  signal: AbortSignal | undefined,
  includeTranscript: boolean,
): Promise<{ document: TakesDocument; takesText: string; manifest: PicksManifest }> {
  let text: string;
  try {
    text = await readFile(paths.takesPath, 'utf8');
  } catch (error) {
    throw new CutroomError(
      finding(FILE_PROBLEM_CODE, {
        message: `The takes file ${paths.takesPath} could not be read.`,
        hint: 'Check the file path and its permissions, then run cutroom picks again.',
        location: { file: paths.takesPath },
        data: {
          path: paths.takesPath,
          detail: error instanceof Error ? error.message : 'unknown error',
        },
      }),
      { cause: error },
    );
  }
  const document = parseTakesYaml(text);
  const probed =
    deps.probeDurationSeconds ??
    ((proxyPath: string, abort: AbortSignal | undefined) =>
      probeDurationWithMedia(proxyPath, abort));
  const durationSeconds = await probed(join(paths.reelDir, document.proxy), signal);
  const words = includeTranscript
    ? await readTranscriptWordsFile(join(paths.reelDir, document.transcript))
    : [];
  return {
    document,
    takesText: text,
    manifest: buildPicksManifest(document, words, durationSeconds),
  };
}

/**
 * Writes one text file atomically: a synced temp sibling renamed over
 * the final path, so an interrupted serve never leaves a half-written
 * manifest or page behind (constitution C4).
 *
 * @param filePath - The final file path.
 * @param text - The file text.
 */
async function writeTextFileAtomic(filePath: string, text: string): Promise<void> {
  const directory = dirname(filePath);
  const tempPath = join(directory, `.${basename(filePath)}-${randomUUID()}.tmp`);
  await mkdir(directory, { recursive: true });
  const handle = await open(tempPath, 'w');
  try {
    await handle.writeFile(text, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(tempPath, filePath);
}

/** How a recorded server state relates to the takes document asked for. */
type PicksServerInspection =
  | { verdict: 'absent' }
  | { verdict: 'dead' | 'unreachable'; state: PicksServerState }
  | { verdict: 'stale' | 'reusable'; state: PicksServerState };

/**
 * Inspects a recorded server before trusting it: pid liveness, the
 * paths it was started for, and its health answer (which takes
 * document it actually serves). A pid alone never proves reuse, so a
 * recycled pid or an edited takes.yaml cannot read as running.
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
  const choicesSaved = existsSync(paths.choicesPath);
  const choicesLine = choicesSaved
    ? 'Choices are saved; run cutroom picks --read to validate them.'
    : 'No choices saved yet.';
  let firstLine = 'Picks server is not running.';
  if (running) {
    firstLine = `Picks server is running at ${inspection.state.url} (pid ${String(inspection.state.pid)}).`;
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
      ...(running
        ? { pid: inspection.state.pid, port: inspection.state.port, url: inspection.state.url }
        : {}),
      choicesPath: paths.choicesPath,
      choicesSaved,
    },
    findings: [],
    humanLines: [firstLine, choicesLine],
  };
}

/**
 * Waits until the run is aborted (or, for the detached child started
 * outside `main`, until SIGINT or SIGTERM arrives).
 *
 * @param signal - Run abort signal, when wired.
 * @returns A promise settling on abort.
 */
function waitUntilAborted(signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolvePromise) => {
    if (signal?.aborted === true) {
      resolvePromise();
      return;
    }
    signal?.addEventListener(
      'abort',
      () => {
        resolvePromise();
      },
      { once: true },
    );
    process.once('SIGINT', () => {
      resolvePromise();
    });
    process.once('SIGTERM', () => {
      resolvePromise();
    });
  });
}

/**
 * The serve mode behind the non-CLI entry: records a starting state
 * before rendering any clip (so `--open` can wait on a live child
 * instead of a fixed timeout), builds the manifest, page and clips,
 * starts the loopback server, records its ready state, and serves
 * until aborted.
 *
 * @param paths - Resolved target paths.
 * @param deps - Command seams.
 * @param signal - Cancellation signal.
 * @returns The outcome (the entry point reports it to the log file).
 */
async function serveMode(
  paths: PicksPaths,
  deps: PicksCommandDeps,
  signal: AbortSignal | undefined,
): Promise<CommandOutcome> {
  const { document, manifest, takesText } = await loadPicksFixture(paths, deps, signal, true);
  const takesHash = hashTakesDocumentText(takesText);
  await writePicksServerState(paths.reelDir, {
    pid: process.pid,
    port: document.port,
    url: `http://127.0.0.1:${String(document.port)}`,
    takesPath: paths.takesPath,
    choicesPath: paths.choicesPath,
    takesHash,
    starting: true,
  });
  const workDir = join(paths.reelDir, 'tmp', 'take-choice');
  const clipsDir = join(workDir, 'clips');
  await mkdir(workDir, { recursive: true });
  await writeTextFileAtomic(
    join(workDir, 'manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  await writeTextFileAtomic(join(paths.editDir, 'picks.html'), renderPicksPage(manifest));
  const proxyPath = join(paths.reelDir, document.proxy);
  await renderPicksClips(manifest, proxyPath, clipsDir, execPicksCommand, signal);
  await prunePicksClips(clipsDir, manifest);
  const handle = await startPicksServer({
    manifest,
    clipsDir,
    choicesPath: paths.choicesPath,
    port: document.port,
    takesHash,
  });
  await writePicksServerState(paths.reelDir, {
    pid: process.pid,
    port: handle.port,
    url: handle.url,
    takesPath: paths.takesPath,
    choicesPath: paths.choicesPath,
    takesHash,
  });
  await waitUntilAborted(signal);
  await handle.close();
  await removePicksServerState(paths.reelDir, process.pid);
  return {
    command: 'picks',
    result: { running: false, url: handle.url },
    findings: [],
  };
}

/**
 * Runs the serve mode for one takes target: the whole of what the
 * detached `bin/cutroom-picks-serve` child does, exported so tests
 * drive it without a spawn and the bin stays a thin entry.
 *
 * @param args - Target path.
 * @param context - Run context.
 * @param deps - Duration probe seam (tests fake it).
 * @returns The outcome, or the path finding when no takes document exists.
 */
export async function servePicksCommand(
  args: { path?: string },
  context: CommandContext,
  deps: PicksCommandDeps = {},
): Promise<CommandOutcome> {
  const paths = resolvePicksPaths(resolve(context.cwd, args.path ?? '.'));
  if (paths === undefined) {
    return {
      command: 'picks',
      findings: [
        finding(PATH_NOT_FOUND_CODE, {
          message: `No takes.yaml found in ${resolve(context.cwd, args.path ?? '.')}.`,
          hint: 'Run the match-takes node first, or pass the edit folder, its edit subfolder, or the takes.yaml file.',
        }),
      ],
    };
  }
  return serveMode(paths, deps, context.signal);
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
 * server, stop a stale one of ours, or start one through the starter
 * seam and report its URL.
 *
 * @param paths - Resolved target paths.
 * @param deps - Command seams.
 * @returns The outcome.
 */
async function openOutcome(paths: PicksPaths, deps: PicksCommandDeps): Promise<CommandOutcome> {
  const inspection = await inspectPicksServer(paths, await currentTakesHash(paths.takesPath), deps);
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
    await waitForProcessExit(inspection.state.pid, deps.isProcessAlive ?? defaultIsProcessAlive);
  }
  const start = deps.startManagedServer ?? spawnManagedPicksServer;
  const started = await start({ takesPath: paths.takesPath, reelDir: paths.reelDir });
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
          hint: 'Run cutroom picks --open, pick one take per line and save, then run cutroom picks --read.',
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
    throw new CutroomError(
      finding(CHOICES_INPUT_CODE, {
        message: `The saved choices in ${paths.choicesPath} are not valid JSON.`,
        hint: 'Save the choices again on the picks page, or fix the JSON, then run cutroom picks --read.',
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
 * Runs `cutroom picks [path] [--open|--read|--status]`: `--open`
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
            hint: 'Run cutroom picks --help for the exact arguments and flags.',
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
    return await openOutcome(paths, deps);
  } catch (error) {
    if (error instanceof CutroomError) {
      return { command: 'picks', findings: [error.finding] };
    }
    throw error;
  }
}
