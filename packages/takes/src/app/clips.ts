import { execFile } from 'node:child_process';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { CutroomError } from '@cutroom/core';
import { probeMediaDurationSeconds } from '@cutroom/media';

import { fileOperationError, runnerFailureError } from '../finding.js';
import { CLIP_NAME_PATTERN, manifestClipFiles } from './manifest.js';
import type { PicksManifest } from './manifest.js';

/**
 * Preview clip rendering (task P4.02): one clip per take from the
 * proxy video plus its poster still, the whole-line clips, and the
 * pruning of clips no manifest uses. Every external program runs
 * through a {@link PicksCommandRunner}, so tests replace ffmpeg with
 * a fake that records commands and writes the output files.
 *
 * Encodes follow the Studio takepick rules: two threads so a render
 * never starves the machine, veryfast CRF 22 video, 160k AAC audio,
 * a `.part` file renamed into place, and existing non-empty files
 * skipped so a second build renders nothing new. This file runs past
 * the 300-line guide on purpose: the runner's failure mapping, the
 * clip and poster argument builders, and the prune share one render
 * pipeline, and splitting them would scatter the `.part` rename
 * contract across modules for no reader gain.
 */

/** ffmpeg program name. */
const FFMPEG_PROGRAM = 'ffmpeg';
/** Threads for clip encodes: enough to be quick, few enough to share the machine. */
const ENCODE_THREADS = '2';
/** Decimals in the `-ss` clip start argument. */
const CLIP_START_DECIMALS = 3;
/** Decimals in the `-t` clip length argument. */
const CLIP_LENGTH_DECIMALS = 6;
/** x264 constant-rate factor for preview clips (the takepick value). */
const CLIP_CRF = '22';
/** AAC bitrate for preview clips (the takepick value). */
const CLIP_AUDIO_BITRATE = '160k';
/** Seconds into a clip where its poster still is taken. */
const POSTER_SECONDS = '0.6';
/** JPEG quality of poster stills (the takepick value). */
const POSTER_QUALITY = '3';

/** Default timeout of one external program run, in milliseconds. */
const RUNNER_TIMEOUT_MS = 600_000;
/** Lines of stderr kept in a runner failure detail. */
const STDERR_TAIL_LINES = 4;
/** Characters of stderr tail kept in a runner failure detail. */
const STDERR_TAIL_CHARS = 500;

/**
 * Runs one external program and resolves with its standard output.
 *
 * @param command - Program and arguments, program first.
 * @param signal - Cancellation signal for the run, when wired.
 * @returns The standard output as text.
 */
export type PicksCommandRunner = (
  command: readonly string[],
  signal?: AbortSignal,
) => Promise<string>;

/**
 * Sanitizes one program's stderr into a short tail for a finding: the
 * last lines only, capped, so a failure stays readable without dumping
 * ffmpeg's whole log (or anything secret-shaped) into user output.
 *
 * @param stderr - Captured standard error text.
 * @returns The sanitized tail, empty when nothing usable arrived.
 */
function sanitizeStderrTail(stderr: string): string {
  const lines = stderr
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-STDERR_TAIL_LINES);
  return lines.join(' ').slice(-STDERR_TAIL_CHARS);
}

/**
 * Runs a runner, wrapping a plain rejection once: `CR-E4306` when the
 * caller's signal interrupted the run, `CR-E2001` for every other
 * plain failure. A rejection that is already a CutroomError (the real
 * runner wraps at the source, including its timeout `CR-E2002`)
 * passes through unchanged so failures are wrapped once.
 *
 * @param runner - Program runner.
 * @param command - Program and arguments, program first.
 * @param signal - Cancellation signal for the run, when wired.
 * @returns The standard output as text.
 * @throws {CutroomError} `CR-E4306` when interrupted; otherwise the
 *   runner's own wrapped code (`CR-E2001` or `CR-E2002`) or, for a
 *   plain rejection, `CR-E2001`.
 */
async function runOnce(
  runner: PicksCommandRunner,
  command: readonly string[],
  signal?: AbortSignal,
): Promise<string> {
  try {
    return await runner(command, signal);
  } catch (error) {
    if (error instanceof CutroomError) {
      throw error;
    }
    // An aborted run is an interruption, not a program crash: the
    // signal state (or the runner's AbortError) names it directly.
    const interrupted =
      signal?.aborted === true || (error instanceof Error && error.name === 'AbortError');
    const detail = error instanceof Error ? sanitizeStderrTail(error.message) : '';
    throw runnerFailureError(
      command[0] ?? 'ffmpeg',
      detail,
      error,
      interrupted ? 'interrupted' : 'failed',
    );
  }
}

/**
 * Creates the real command runner with one timeout budget: it spawns
 * the program with `execFile` (no shell), capturing stdout and
 * stderr. The factory exists so tests can inject a short timeout and
 * pin the timeout branch instead of waiting out the 600 s production
 * budget.
 *
 * @param timeoutMs - Milliseconds one program run may take before it
 *   is killed as timed out; defaults to {@link RUNNER_TIMEOUT_MS}
 *   through {@link execPicksCommand}.
 * @returns A runner with that timeout.
 */
export function createPicksCommandRunner(
  timeoutMs: number = RUNNER_TIMEOUT_MS,
): PicksCommandRunner {
  return (command: readonly string[], signal?: AbortSignal): Promise<string> => {
    const program = command[0] ?? '';
    const args = command.slice(1);
    return new Promise<string>((resolvePromise, rejectPromise) => {
      execFile(
        program,
        args,
        {
          encoding: 'utf8',
          timeout: timeoutMs,
          maxBuffer: 10 * 1024 * 1024,
          ...(signal === undefined ? {} : { signal }),
        },
        (error, stdout, stderr) => {
          if (error !== null) {
            // execFile kills the program on timeout and on abort alike;
            // the caller's signal separates the two so a timeout is
            // CR-E2002 and an interruption CR-E4306, not a crash.
            const execError = error as Error & { killed?: boolean };
            const kind =
              signal?.aborted === true
                ? 'interrupted'
                : execError.killed === true
                  ? 'timeout'
                  : 'failed';
            rejectPromise(runnerFailureError(program, sanitizeStderrTail(stderr), error, kind));
            return;
          }
          resolvePromise(stdout);
        },
      );
    });
  };
}

/**
 * The real command runner at the production timeout: spawns the
 * program with `execFile` (no shell), capturing stdout and stderr. A
 * failure is wrapped once with a sanitized stderr tail and the
 * ffmpeg install hint, under the code that names the failure kind.
 *
 * @param command - Program and arguments, program first.
 * @param signal - Cancellation signal; an aborted run kills the program.
 * @returns The standard output as text.
 * @throws {CutroomError} `CR-E2001` when the program fails or is
 *   missing; `CR-E2002` when it runs past the timeout; `CR-E4306`
 *   when the caller's signal interrupts it.
 */
export function execPicksCommand(
  command: readonly string[],
  signal?: AbortSignal,
): Promise<string> {
  return createPicksCommandRunner()(command, signal);
}

/**
 * Reads the proxy duration in seconds through the one shared media
 * probe (`@cutroom/media`), so the CLI, the picks node and this
 * package all report a missing proxy as `CR-E3001` and an unreadable
 * one as `CR-E3002` from the same code path (with its output cap)
 * instead of re-implementing ffprobe here.
 *
 * @param proxyPath - The proxy video file.
 * @param signal - Cancellation signal for the probe, when wired.
 * @returns The duration in seconds.
 * @throws {CutroomError} `CR-E3001` when the proxy does not exist;
 *   `CR-E3002` when it has no readable duration.
 */
export async function probeProxyDurationSeconds(
  proxyPath: string,
  signal?: AbortSignal,
): Promise<number> {
  return probeMediaDurationSeconds(proxyPath, signal === undefined ? {} : { signal });
}

/**
 * Renames one rendered part file into place, wrapping a filesystem
 * failure in `CR-E4303` with the target path and removing the part
 * file so no half-rendered leftover reads as a finished clip.
 *
 * @param partPath - The rendered part file (`.part` name).
 * @param targetPath - The final clip or poster path.
 */
async function renameClipPart(partPath: string, targetPath: string): Promise<void> {
  try {
    await rename(partPath, targetPath);
  } catch (error) {
    await rm(partPath, { force: true, recursive: true }).catch(() => undefined);
    throw fileOperationError(
      `The rendered clip ${targetPath} could not be moved into place.`,
      targetPath,
      error,
    );
  }
}

/**
 * Returns whether a clip file exists and is not empty, so it need not
 * be rendered again.
 *
 * @param path - The file to check.
 * @returns True when the file is ready.
 */
async function isReady(path: string): Promise<boolean> {
  try {
    return (await stat(path)).size > 0;
  } catch {
    return false;
  }
}

/**
 * Renders one preview clip and its poster, each under a part name
 * renamed into place (clips) or skipped when already rendered.
 *
 * @param runner - Program runner.
 * @param proxyPath - The proxy video.
 * @param startSeconds - Clip start in proxy seconds.
 * @param endSeconds - Clip end in proxy seconds.
 * @param targetPath - The clip file to write.
 */
async function renderClip(
  runner: PicksCommandRunner,
  proxyPath: string,
  startSeconds: number,
  endSeconds: number,
  targetPath: string,
  signal?: AbortSignal,
): Promise<void> {
  if (!(await isReady(targetPath))) {
    const partPath = targetPath.replace(/\.mp4$/, '.part.mp4');
    await runOnce(
      runner,
      [
        FFMPEG_PROGRAM,
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-threads',
        ENCODE_THREADS,
        '-ss',
        startSeconds.toFixed(CLIP_START_DECIMALS),
        '-i',
        proxyPath,
        '-t',
        (endSeconds - startSeconds).toFixed(CLIP_LENGTH_DECIMALS),
        '-map',
        '0:v:0',
        '-map',
        '0:a:0',
        '-c:v',
        'libx264',
        '-threads',
        ENCODE_THREADS,
        '-preset',
        'veryfast',
        '-crf',
        CLIP_CRF,
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        CLIP_AUDIO_BITRATE,
        '-map_metadata',
        '-1',
        '-movflags',
        '+faststart',
        partPath,
      ],
      signal,
    );
    await renameClipPart(partPath, targetPath);
  }
  const posterPath = targetPath.replace(/\.mp4$/, '.jpg');
  if (!(await isReady(posterPath))) {
    // The poster goes through a part name too: an interrupted render
    // must never leave a corrupt still under its final name, where the
    // ready check above would skip it forever.
    const posterPartPath = targetPath.replace(/\.mp4$/, '.part.jpg');
    await runOnce(
      runner,
      [
        FFMPEG_PROGRAM,
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-threads',
        ENCODE_THREADS,
        '-ss',
        POSTER_SECONDS,
        '-i',
        targetPath,
        '-frames:v',
        '1',
        '-q:v',
        POSTER_QUALITY,
        '-update',
        '1',
        posterPartPath,
      ],
      signal,
    );
    await renameClipPart(posterPartPath, posterPath);
  }
}

/**
 * Renders every take clip, whole-line clip and poster of a manifest,
 * skipping files that already exist.
 *
 * @param manifest - The manifest to render clips for.
 * @param proxyPath - The proxy video file.
 * @param clipsDir - Folder holding every preview clip and poster.
 * @param runner - Program runner; defaults to the real one.
 * @returns The clip file names rendered in this pass, in render order.
 */
export async function renderPicksClips(
  manifest: PicksManifest,
  proxyPath: string,
  clipsDir: string,
  runner: PicksCommandRunner = execPicksCommand,
  signal?: AbortSignal,
): Promise<string[]> {
  try {
    await mkdir(clipsDir, { recursive: true });
  } catch (error) {
    throw fileOperationError(`The clips folder ${clipsDir} could not be created.`, clipsDir, error);
  }
  const rendered: string[] = [];
  for (const line of manifest.lines) {
    for (const take of line.takes) {
      const targetPath = join(clipsDir, take.clip_name);
      if (!(await isReady(targetPath))) {
        rendered.push(take.clip_name);
      }
      await renderClip(runner, proxyPath, take.clip_start, take.clip_end, targetPath, signal);
    }
    if (line.region !== null) {
      const targetPath = join(clipsDir, line.region.clip_name);
      if (!(await isReady(targetPath))) {
        rendered.push(line.region.clip_name);
      }
      await renderClip(runner, proxyPath, line.region.start, line.region.end, targetPath, signal);
    }
  }
  return rendered;
}

/**
 * Deletes clip files that match the clip name pattern but that the
 * manifest does not use. Files that do not match the pattern (notes,
 * `.part` leftovers) are never touched.
 *
 * @param clipsDir - Folder holding the preview clips.
 * @param manifest - The manifest whose clips must be kept.
 * @returns The names of the deleted files, sorted.
 * @throws {CutroomError} `CR-E4303` when the clips folder cannot be
 *   listed or a stale clip cannot be removed.
 */
export async function prunePicksClips(
  clipsDir: string,
  manifest: PicksManifest,
): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(clipsDir);
  } catch (error) {
    // A folder that cannot be listed is a real problem, never "no
    // clips to prune": reading it as empty would hide a broken render.
    throw fileOperationError(`The clips folder ${clipsDir} could not be listed.`, clipsDir, error);
  }
  const keep = new Set(manifestClipFiles(manifest));
  const deleted: string[] = [];
  for (const name of [...entries].sort()) {
    if (CLIP_NAME_PATTERN.test(name) && !keep.has(name)) {
      const stalePath = join(clipsDir, name);
      try {
        await rm(stalePath, { force: true });
      } catch (error) {
        throw fileOperationError(
          `The unused clip ${stalePath} could not be removed.`,
          stalePath,
          error,
        );
      }
      deleted.push(name);
    }
  }
  return deleted;
}
