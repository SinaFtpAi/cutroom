import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import { CutwrightError, FileLocks, finding } from '@cutwright/core';
import {
  assertSub4kProxy,
  buildPicksManifest,
  execPicksCommand,
  parseTakesYaml,
  probeProxyDurationSeconds,
  probeProxyMedia,
  prunePicksClips,
  readTranscriptWordsFile,
  renderPicksClips,
  renderPicksPage,
  startPicksServer,
} from '@cutwright/takes';
import type { PicksFeedbackTarget, PicksManifest, TakesDocument } from '@cutwright/takes';

import type { CommandContext, CommandOutcome } from '../render.js';
import type { PicksCommandDeps } from './picks.js';
import {
  PICKS_SERVER_INSTANCE_ENV,
  acquirePicksServerLock,
  hashTakesDocumentText,
  removePicksServerState,
  writePicksServerState,
} from './picks-server.js';
import type { PicksServerLock } from './picks-server.js';
import { findWorkspace } from './preset.js';

/**
 * The serve mode of `cutwright picks` (task P4.02, split from the
 * command file): fixture loading, atomic artifact writes, and the
 * detached server lifecycle behind `bin/cutwright-picks-serve`. The
 * command file keeps `--open`/`--status`/`--read`; this file owns
 * everything the child process runs.
 */

/** Finding code when no takes document exists at the target. */
const PATH_NOT_FOUND_CODE = 'CR-E8002';
/** Finding code for a file that cannot be read or written. */
const FILE_PROBLEM_CODE = 'CR-E8004';

/**
 * Resolved file locations of one picks target.
 */
export interface PicksPaths {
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
export function resolvePicksPaths(targetPath: string): PicksPaths | undefined {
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
 * @param onParsed - Called with the parsed document and its raw text
 *   right after parsing, before the probe or transcript work; the
 *   serve path records its starting state there so a concurrent
 *   `--open` sees a starting server, never an absent one.
 * @returns The document, its raw text, and the manifest.
 * @throws {CutwrightError} From the takes parser, the probe, or the transcript reader.
 */
export async function loadPicksFixture(
  paths: PicksPaths,
  deps: PicksCommandDeps,
  signal: AbortSignal | undefined,
  includeTranscript: boolean,
  onParsed?: (document: TakesDocument, takesText: string) => Promise<void>,
): Promise<{ document: TakesDocument; takesText: string; manifest: PicksManifest }> {
  let text: string;
  try {
    text = await readFile(paths.takesPath, 'utf8');
  } catch (error) {
    throw new CutwrightError(
      finding(FILE_PROBLEM_CODE, {
        message: `The takes file ${paths.takesPath} could not be read.`,
        hint: 'Check the file path and its permissions, then run cutwright picks again.',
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
  if (onParsed !== undefined) {
    await onParsed(document, text);
  }
  // The one shared probe (takes over @cutwright/media): a missing proxy
  // is CR-E3001 and an unreadable one CR-E3002 at every call site.
  const probed =
    deps.probeDurationSeconds ??
    ((proxyPath: string, abort: AbortSignal | undefined) =>
      probeProxyDurationSeconds(proxyPath, abort));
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
 * manifest or page behind (constitution C4). A failure removes the
 * temp file and surfaces as the registered file code with the path
 * named, never a bare `Error`.
 *
 * @param filePath - The final file path.
 * @param text - The file text.
 */
async function writeTextFileAtomic(filePath: string, text: string): Promise<void> {
  const directory = dirname(filePath);
  const tempPath = join(directory, `.${basename(filePath)}-${randomUUID()}.tmp`);
  try {
    await mkdir(directory, { recursive: true });
    const handle = await open(tempPath, 'w');
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw new CutwrightError(
      finding(FILE_PROBLEM_CODE, {
        message: `The file ${filePath} could not be written.`,
        hint: 'Check that the folder is writable and has enough free space, then run cutwright picks --open again.',
        location: { file: filePath },
        data: {
          path: filePath,
          detail: error instanceof Error ? error.message : 'unknown error',
        },
      }),
      { cause: error },
    );
  }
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
 * as soon as the takes text is parsed, before the probe, transcript
 * or any clip render (so a concurrent `--open` waits on a live child
 * instead of spawning a duplicate), builds the manifest, page and clips,
 * starts the loopback server, records its ready state, and serves
 * until aborted. Any failure after the starting state closes the
 * listening handle when one exists and removes the state file before
 * rethrowing, so a failed start never leaves a live-but-unreachable
 * server or a stale `starting` record behind.
 *
 * @param paths - Resolved target paths.
 * @param deps - Command seams.
 * @param signal - Cancellation signal.
 * @param feedback - Where saved line changes are recorded as picks
 *   feedback, or undefined when no workspace was found.
 * @returns The outcome (the entry point reports it to the log file).
 */
async function serveMode(
  paths: PicksPaths,
  deps: PicksCommandDeps,
  signal: AbortSignal | undefined,
  feedback: PicksFeedbackTarget | undefined,
): Promise<CommandOutcome> {
  const writeServerState = deps.writeServerState ?? writePicksServerState;
  // The callback below flips this holder; a plain boolean would be
  // narrowed to its initial false at the catch site.
  const startingState = { written: false };
  let handle: Awaited<ReturnType<typeof startPicksServer>> | undefined;
  // Exclusive reel ownership before ANY rendering: an `--open` parent
  // holds this lock and passes its instance id to this child through
  // the environment; a directly run serve takes the lock itself.
  // Either way exactly one startup renders clips for the reel, and
  // the instance id ties the state record and /health to this owner.
  const lockHolder: { value: PicksServerLock | undefined } = { value: undefined };
  const envInstanceId = process.env[PICKS_SERVER_INSTANCE_ENV];
  let instanceId = envInstanceId ?? '';
  if (instanceId === '') {
    const acquireLock =
      deps.acquireServerLock ??
      ((reelDir: string, lockSignal: AbortSignal | undefined) =>
        acquirePicksServerLock(reelDir, {
          ...(lockSignal === undefined ? {} : { signal: lockSignal }),
          ...(deps.isProcessAlive === undefined ? {} : { isProcessAlive: deps.isProcessAlive }),
        }));
    lockHolder.value = await acquireLock(paths.reelDir, signal);
    instanceId = lockHolder.value.instanceId;
  }
  try {
    // The starting state lands right after the takes text is parsed,
    // before the probe, transcript and clips: until it exists a
    // second `--open` reads the server as absent and would spawn a
    // duplicate rendering the same `.part` clips on the same port.
    const { document, manifest, takesText } = await loadPicksFixture(
      paths,
      deps,
      signal,
      true,
      async (parsedDocument, text) => {
        await writeServerState(paths.reelDir, {
          pid: process.pid,
          port: parsedDocument.port,
          url: `http://127.0.0.1:${String(parsedDocument.port)}`,
          takesPath: paths.takesPath,
          choicesPath: paths.choicesPath,
          takesHash: hashTakesDocumentText(text),
          starting: true,
          instanceId,
        });
        startingState.written = true;
      },
    );
    const takesHash = hashTakesDocumentText(takesText);
    const workDir = join(paths.reelDir, 'tmp', 'take-choice');
    const clipsDir = join(workDir, 'clips');
    try {
      await mkdir(workDir, { recursive: true });
    } catch (error) {
      throw new CutwrightError(
        finding(FILE_PROBLEM_CODE, {
          message: `The folder ${workDir} could not be created.`,
          hint: 'Check that the reel folder is writable and has enough free space, then run cutwright picks --open again.',
          location: { file: workDir },
          data: {
            path: workDir,
            detail: error instanceof Error ? error.message : 'unknown error',
          },
        }),
        { cause: error },
      );
    }
    await writeTextFileAtomic(
      join(workDir, 'manifest.json'),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
    await writeTextFileAtomic(join(paths.editDir, 'picks.html'), renderPicksPage(manifest));
    const proxyPath = join(paths.reelDir, document.proxy);
    // Machine guards for the render (constitution C9): the proxy
    // must be sub-4K (the picker budgets no 4K decoder), and the
    // shared heavy lock is held for the whole render+prune.
    const probeDimensions =
      deps.probeProxyDimensions ??
      (async (probePath: string, probeSignal: AbortSignal | undefined) => {
        const info = await probeProxyMedia(probePath, probeSignal);
        return { width: info.width, height: info.height };
      });
    assertSub4kProxy(await probeDimensions(proxyPath, signal), proxyPath);
    const acquireHeavy =
      deps.acquireHeavyLock ??
      ((lockSignal: AbortSignal | undefined) =>
        new FileLocks().acquireHeavy(lockSignal ?? new AbortController().signal));
    const heavyHandle = await acquireHeavy(signal);
    try {
      await renderPicksClips(manifest, proxyPath, clipsDir, execPicksCommand, signal);
      await prunePicksClips(clipsDir, manifest);
    } finally {
      await heavyHandle.release().catch(() => undefined);
    }
    handle = await startPicksServer({
      manifest,
      clipsDir,
      choicesPath: paths.choicesPath,
      port: document.port,
      takesHash,
      instanceId,
      ...(feedback === undefined ? {} : { feedback }),
    });
    await writeServerState(paths.reelDir, {
      pid: process.pid,
      port: handle.port,
      url: handle.url,
      takesPath: paths.takesPath,
      choicesPath: paths.choicesPath,
      takesHash,
      instanceId,
    });
    // Startup is complete and recorded: hand ownership back so a
    // concurrent --open can inspect and reuse this ready server
    // while it keeps serving.
    if (lockHolder.value !== undefined) {
      await lockHolder.value.release().catch(() => undefined);
      lockHolder.value = undefined;
    }
    await waitUntilAborted(signal);
    await handle.close();
    await removePicksServerState(paths.reelDir, process.pid, instanceId);
    return {
      command: 'picks',
      result: { running: false, url: handle.url },
      findings: [],
    };
  } catch (error) {
    // Close first: a listening handle left open would keep this
    // process alive past its reported failure and strand the parent
    // waiting on a child stuck in its starting state.
    if (handle !== undefined) {
      await handle.close().catch(() => undefined);
    }
    if (startingState.written) {
      await removePicksServerState(paths.reelDir, process.pid, instanceId).catch(() => undefined);
    }
    throw error;
  } finally {
    if (lockHolder.value !== undefined) {
      await lockHolder.value.release().catch(() => undefined);
      lockHolder.value = undefined;
    }
  }
}

/**
 * Runs the serve mode for one takes target: the whole of what the
 * detached `bin/cutwright-picks-serve` child does, exported so tests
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
  return serveMode(paths, deps, context.signal, picksFeedbackTarget(paths, context));
}

/**
 * Finds where the picks page records feedback: the `--workspace`
 * folder when given, otherwise the first workspace at or above the
 * reel folder. Without a workspace the page still saves choices; only
 * the feedback events (task P7.10) are skipped, so a picks run never
 * fails for lack of a workspace.
 *
 * @param paths - Resolved target paths.
 * @param context - Run context (cwd, workspace, environment).
 * @returns The feedback target, or undefined when no workspace is found.
 */
function picksFeedbackTarget(
  paths: PicksPaths,
  context: CommandContext,
): PicksFeedbackTarget | undefined {
  const explicitDir =
    context.workspaceDir === undefined ? undefined : resolve(context.cwd, context.workspaceDir);
  const workspaceLoad = findWorkspace(paths.reelDir, explicitDir, context.env);
  if (!workspaceLoad.ok) {
    return undefined;
  }
  return {
    workspaceDir: workspaceLoad.workspace.dir,
    edit: paths.editDir,
    // The detached serve child's stderr is its log file, so a failed
    // feedback append is visible there without failing the save.
    onError: (error: unknown) => {
      const reason = error instanceof CutwrightError ? error.finding.message : String(error);
      process.stderr.write(`cutwright picks: picks feedback not recorded: ${reason}\n`);
    },
  };
}
