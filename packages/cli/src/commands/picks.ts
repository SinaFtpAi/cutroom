import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { probeMedia } from '@cutroom/media';
import { CutroomError, finding } from '@cutroom/core';
import {
  buildPicksManifest,
  parseAlignedWords,
  parseTakesYaml,
  prunePicksClips,
  renderChoicesTable,
  renderPicksClips,
  renderPicksPage,
  startPicksServer,
  validateChoices,
} from '@cutroom/takes';
import type { PicksManifest, TakesDocument, TimedWord } from '@cutroom/takes';

import type { CommandContext, CommandOutcome } from '../render.js';

/**
 * `cutroom picks` (task P4.02): the human gate command.
 *
 * `--open` starts the managed picks server (a detached child serving
 * the page on loopback), records it in `.cutroom/picks-server.json`,
 * and prints its URL; `--status` reads that state back; `--read`
 * validates the saved `edit/choices.json` against `takes.yaml` and
 * prints the choices table. The hidden `--serve` mode is the child
 * process `--open` spawns: it is internal wiring, not a frozen flag.
 *
 * The target path may name the reel folder (holding `edit/`), the
 * `edit` folder itself, or the `takes.yaml` file. File layout mirrors
 * the Studio takepick tool: manifest and clips under
 * `tmp/take-choice/`, the page and choices under `edit/`.
 */

/** State file of the managed picks server, under the reel's `.cutroom/` folder. */
export const PICKS_SERVER_STATE_FILE = 'picks-server.json';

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
}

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
 * Injectable seams of the picks command, faked in tests.
 */
export interface PicksCommandDeps {
  /** Proxy duration probe; defaults to ffprobe through `@cutroom/media`. */
  probeDurationSeconds?: PicksDurationProbe;
  /** Starts the detached managed server; defaults to spawning this CLI with `--serve`. */
  startManagedServer?: (request: PicksServerRequest) => Promise<PicksServerState>;
  /** Whether a pid is still running; defaults to signal 0. */
  isProcessAlive?: (pid: number) => boolean;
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
  /** Internal: serve the page (the detached child `--open` spawns). */
  serve?: boolean;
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

/** How long `--open` waits for the managed child to record its state. */
const SERVER_START_TIMEOUT_MS = 10_000;
/** Poll interval while waiting for the managed child's state file. */
const SERVER_POLL_INTERVAL_MS = 50;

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
  /** Absolute path of the managed server state file. */
  statePath: string;
}

/**
 * Checks whether a process id is still running (signal 0).
 *
 * @param pid - Process id to check.
 * @returns True when the process exists.
 */
function defaultIsProcessAlive(pid: number): boolean {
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
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const record = parsed as Record<string, unknown>;
  const { pid, port, url, takesPath, choicesPath } = record;
  if (
    typeof pid !== 'number' ||
    !Number.isInteger(pid) ||
    typeof port !== 'number' ||
    !Number.isInteger(port) ||
    typeof url !== 'string' ||
    typeof takesPath !== 'string' ||
    typeof choicesPath !== 'string'
  ) {
    return undefined;
  }
  return { pid, port, url, takesPath, choicesPath };
}

/**
 * Writes the managed server state file atomically (temp sibling,
 * then rename), creating the `.cutroom` folder when needed.
 *
 * @param reelDir - Reel folder.
 * @param state - The state to record.
 */
export async function writePicksServerState(
  reelDir: string,
  state: PicksServerState,
): Promise<void> {
  const statePath = join(reelDir, '.cutroom', PICKS_SERVER_STATE_FILE);
  const tempPath = join(dirname(statePath), `.picks-server-${randomUUID()}.tmp`);
  await mkdir(dirname(statePath), { recursive: true });
  await writeFile(tempPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  await rename(tempPath, statePath);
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
    await rm(join(reelDir, '.cutroom', PICKS_SERVER_STATE_FILE), { force: true });
  }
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
  const reelDir = dirname(editDir);
  return {
    takesPath,
    editDir,
    reelDir,
    choicesPath: join(editDir, 'choices.json'),
    statePath: join(reelDir, '.cutroom', PICKS_SERVER_STATE_FILE),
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
 * Reads the transcript words a takes document names. A missing or
 * unreadable transcript yields no words: excerpt text is the only
 * consumer, and it must not block validation of saved choices.
 *
 * @param transcriptPath - Absolute transcript path.
 * @returns The timed words.
 */
async function readTranscriptWords(transcriptPath: string): Promise<TimedWord[]> {
  if (!existsSync(transcriptPath)) {
    return [];
  }
  try {
    return parseAlignedWords(JSON.parse(await readFile(transcriptPath, 'utf8')) as unknown);
  } catch {
    return [];
  }
}

/**
 * Loads one picks fixture: the parsed takes document and its
 * manifest (transcript excerpts, proxy duration).
 *
 * @param paths - Resolved target paths.
 * @param deps - Command seams.
 * @param signal - Cancellation signal.
 * @returns The document and manifest.
 * @throws {CutroomError} From the takes parser, the probe, or the manifest builder.
 */
async function loadPicksFixture(
  paths: PicksPaths,
  deps: PicksCommandDeps,
  signal: AbortSignal | undefined,
): Promise<{ document: TakesDocument; manifest: PicksManifest }> {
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
  const words = await readTranscriptWords(join(paths.reelDir, document.transcript));
  return { document, manifest: buildPicksManifest(document, words, durationSeconds) };
}

/**
 * Builds the `--status` outcome: whether the managed server runs,
 * where, and whether choices are saved yet.
 *
 * @param paths - Resolved target paths.
 * @param isProcessAlive - Pid liveness check.
 * @returns The outcome.
 */
function statusOutcome(
  paths: PicksPaths,
  isProcessAlive: (pid: number) => boolean,
): CommandOutcome {
  const state = readPicksServerState(paths.reelDir);
  const running = state !== undefined && isProcessAlive(state.pid);
  const choicesSaved = existsSync(paths.choicesPath);
  const humanLines =
    state !== undefined && running
      ? [
          `Picks server is running at ${state.url} (pid ${String(state.pid)}).`,
          ...(choicesSaved
            ? ['Choices are saved; run cutroom picks --read to validate them.']
            : ['No choices saved yet.']),
        ]
      : ['Picks server is not running.'];
  return {
    command: 'picks',
    result: {
      running,
      ...(state !== undefined && running
        ? { pid: state.pid, port: state.port, url: state.url }
        : {}),
      choicesPath: paths.choicesPath,
      choicesSaved,
    },
    findings: [],
    humanLines,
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
 * The internal `--serve` mode: builds the manifest, page and clips,
 * starts the loopback server, records its state, and serves until
 * aborted. Stdout goes to the server log file the parent opened.
 *
 * @param paths - Resolved target paths.
 * @param deps - Command seams.
 * @param signal - Cancellation signal.
 * @returns The outcome (rendered into the log file by the parent CLI).
 */
async function serveMode(
  paths: PicksPaths,
  deps: PicksCommandDeps,
  signal: AbortSignal | undefined,
): Promise<CommandOutcome> {
  const { document, manifest } = await loadPicksFixture(paths, deps, signal);
  const workDir = join(paths.reelDir, 'tmp', 'take-choice');
  const clipsDir = join(workDir, 'clips');
  await mkdir(workDir, { recursive: true });
  await writeFile(join(workDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  await writeFile(join(paths.editDir, 'picks.html'), renderPicksPage(manifest), 'utf8');
  const proxyPath = join(paths.reelDir, document.proxy);
  await renderPicksClips(manifest, proxyPath, clipsDir);
  await prunePicksClips(clipsDir, manifest);
  const handle = await startPicksServer({
    manifest,
    clipsDir,
    choicesPath: paths.choicesPath,
    port: document.port,
  });
  await writePicksServerState(paths.reelDir, {
    pid: process.pid,
    port: handle.port,
    url: handle.url,
    takesPath: paths.takesPath,
    choicesPath: paths.choicesPath,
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
 * The default managed-server starter: spawns this CLI detached with
 * the internal `--serve` mode, its output going to
 * `.cutroom/picks-server.log`, then waits for the child to record
 * its state file.
 *
 * @param request - Takes document and reel folder to serve.
 * @returns The recorded server state.
 * @throws {CutroomError} When the child exits before recording state.
 */
async function spawnManagedPicksServer(request: PicksServerRequest): Promise<PicksServerState> {
  const binPath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'cutroom');
  const logDir = join(request.reelDir, '.cutroom');
  const logPath = join(logDir, 'picks-server.log');
  mkdirSync(logDir, { recursive: true });
  const logFd = openSync(logPath, 'a');
  const child = spawn(binPath, ['picks', request.takesPath, '--serve'], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
  });
  closeSync(logFd);
  child.unref();
  const deadlineMs = Date.now() + SERVER_START_TIMEOUT_MS;
  while (Date.now() < deadlineMs) {
    const state = readPicksServerState(request.reelDir);
    if (state !== undefined && child.pid !== undefined && state.pid === child.pid) {
      return state;
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      break;
    }
    await new Promise<void>((resolvePromise) => {
      setTimeout(resolvePromise, SERVER_POLL_INTERVAL_MS);
    });
  }
  throw new CutroomError(
    finding(FILE_PROBLEM_CODE, {
      message: 'The picks server could not start.',
      hint: `Read ${logPath} for the server error, fix it, then run cutroom picks --open again.`,
      data: { logPath, takesPath: request.takesPath },
    }),
  );
}

/**
 * Builds the `--open` outcome: reuse a running managed server, or
 * start one through the starter seam and report its URL.
 *
 * @param paths - Resolved target paths.
 * @param deps - Command seams.
 * @returns The outcome.
 */
async function openOutcome(paths: PicksPaths, deps: PicksCommandDeps): Promise<CommandOutcome> {
  const isAlive = deps.isProcessAlive ?? defaultIsProcessAlive;
  const existing = readPicksServerState(paths.reelDir);
  if (existing !== undefined && isAlive(existing.pid)) {
    return {
      command: 'picks',
      result: {
        running: true,
        pid: existing.pid,
        port: existing.port,
        url: existing.url,
        reused: true,
      },
      findings: [],
      humanLines: [`Picks server already running at ${existing.url}.`],
    };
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
  const { manifest } = await loadPicksFixture(paths, deps, signal);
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
 * one mode is required; the internal `--serve` mode runs the
 * detached server child `--open` spawns.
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
    if (args.serve === true) {
      return await serveMode(paths, deps, context.signal);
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
      return statusOutcome(paths, deps.isProcessAlive ?? defaultIsProcessAlive);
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
