import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { CutwrightError, finding } from '@cutwright/core';
import { buildCappedCommand, isOutOfMemoryOutcome } from '@cutwright/media';
import type { MemoryCapKind } from '@cutwright/media';
import type { Readable } from 'node:stream';
import { processFailure } from './internal/bridge-helpers.js';

import { baseFailure } from './base-params.js';

/**
 * Pull reader over one raw-frame pipe: yields exact-size frames in
 * decode order and pauses the pipe when more than two frames are
 * buffered, so a warp slower than the decoder cannot grow memory
 * without bound (constitution C9). Ending (EOF, stream error,
 * close, or `end()` from the abort path) makes `next()` resolve
 * null once the buffered frames are drained.
 */
export class FramePipeReader {
  /** Buffered chunks not yet consumed, oldest first. */
  readonly #chunks: Buffer[] = [];
  /** Total buffered bytes across `#chunks`. */
  #buffered = 0;
  /** True when no more bytes will arrive. */
  #ended = false;
  /** Resolver of the one pending `next()` wait, if any. */
  #waiter: (() => void) | null = null;
  /** Exact frame size in bytes. */
  readonly #frameBytes: number;
  /** The pipe stream, paused when the buffer is full. */
  readonly #stream: Readable;

  /**
   * @param stream - Decoder stdout pipe.
   * @param frameBytes - Exact raw frame size in bytes.
   */
  constructor(stream: Readable, frameBytes: number) {
    this.#stream = stream;
    this.#frameBytes = frameBytes;
    stream.on('data', (chunk: Buffer) => {
      this.#chunks.push(chunk);
      this.#buffered += chunk.length;
      if (this.#buffered >= frameBytes * 2) {
        stream.pause();
      }
      this.#wake();
    });
    const finish = (): void => {
      this.#ended = true;
      this.#wake();
    };
    stream.on('end', finish);
    stream.on('close', finish);
    stream.on('error', finish);
  }

  /**
   * Wakes the pending `next()` wait, if any.
   */
  #wake(): void {
    const waiter = this.#waiter;
    this.#waiter = null;
    waiter?.();
  }

  /**
   * Ends the reader: `next()` resolves null after buffered frames
   * drain. Called on abort so a pending wait cannot hang.
   */
  end(): void {
    this.#ended = true;
    this.#wake();
  }

  /**
   * Takes the next exact-size frame, waiting for the pipe when no
   * complete frame is buffered yet.
   *
   * @returns The frame bytes, or null when the pipe ended short.
   */
  async next(): Promise<Uint8Array | null> {
    while (this.#buffered < this.#frameBytes && !this.#ended) {
      // A paused pipe withholds its EOF, so resume before waiting:
      // the data handler (or the end handler) wakes us either way.
      this.#stream.resume();
      await new Promise<void>((resolve) => {
        this.#waiter = resolve;
      });
    }
    if (this.#buffered < this.#frameBytes) {
      return null;
    }
    const frame = new Uint8Array(this.#frameBytes);
    let filled = 0;
    while (filled < this.#frameBytes) {
      const chunk = this.#chunks[0];
      if (chunk === undefined) {
        break;
      }
      const needed = this.#frameBytes - filled;
      if (chunk.length <= needed) {
        frame.set(chunk, filled);
        filled += chunk.length;
        this.#chunks.shift();
      } else {
        frame.set(chunk.subarray(0, needed), filled);
        filled += needed;
        this.#chunks[0] = chunk.subarray(needed);
      }
    }
    this.#buffered -= this.#frameBytes;
    this.#stream.resume();
    return frame;
  }
}

/**
 * One finished child outcome, kept as data so `execute` maps every
 * failure to its finding in one place.
 */
export interface BaseChildOutcome {
  /** Exit code, or null when signalled. */
  code: number | null;
  /** Killing signal name, or null on a normal exit. */
  signal: string | null;
  /** Bounded stderr tail lines, oldest first. */
  stderrTail: string[];
  /** Spawn failure message (for example `spawn ffmpeg ENOENT`), or null when the child started. */
  spawnError: string | null;
  /** The underlying spawn error, kept as the failure cause. */
  spawnErrorCause?: unknown;
}

/**
 * Options for {@link baseChildFailure}.
 */
export interface BaseChildFailureOptions {
  /** Child role in the failure message, such as `decode`. */
  label: string;
  /** Memory cap the child ran under, in megabytes. */
  capMb: number;
  /** Machine-readable failure reason for the generic branch. */
  reason: string;
  /** One sentence saying what to do instead, for the generic branch. */
  hint: string;
}

/**
 * Maps one finished child outcome to its failure finding, mirroring
 * the media runner (`packages/media/src/spawn.ts`): a spawn failure
 * keeps its message in the data and its error as the cause
 * (CR-E2001), a death by the child's own memory cap maps to
 * CR-E9101 with the cap in the message and hint, and every other
 * non-zero or signalled exit is the caller's generic process
 * failure. A clean exit maps to null.
 *
 * @param outcome - The finished child outcome.
 * @param options - Child label, cap, generic reason and hint.
 * @returns The failure to throw, or null on a clean exit.
 */
export function baseChildFailure(
  outcome: BaseChildOutcome,
  options: BaseChildFailureOptions,
): CutwrightError | null {
  const tail = outcome.stderrTail.slice(-5);
  if (outcome.spawnError !== null) {
    return processFailure(
      `Base ${options.label} could not start: ${outcome.spawnError}.`,
      options.hint,
      {
        reason: options.reason,
        process: options.label,
        spawnError: outcome.spawnError,
        exitCode: outcome.code,
        signal: outcome.signal,
        stderrTail: tail,
      },
      outcome.spawnErrorCause,
    );
  }
  if (outcome.code === 0 && outcome.signal === null) {
    return null;
  }
  // A cap kill (SIGKILL/OOM under the wrapper, exit 137, or an
  // allocation failure on stderr) is its own typed finding; the
  // capped children here have no other expected SIGKILL source.
  if (
    isOutOfMemoryOutcome({
      exitCode: outcome.code,
      signal: outcome.signal,
      stderrTail: outcome.stderrTail,
    })
  ) {
    const capText = `${String(options.capMb)} MB`;
    return new CutwrightError(
      finding('CR-E9101', {
        message: `Base ${options.label} exceeded its ${capText} memory cap.`,
        hint:
          `Raise the memory limit for this process above ${capText}, ` +
          'or split the work into smaller steps.',
        data: {
          reason: 'memory-cap-exceeded',
          process: options.label,
          memoryMb: options.capMb,
          exitCode: outcome.code,
          signal: outcome.signal,
          stderrTail: [...outcome.stderrTail],
        },
      }),
    );
  }
  return processFailure(
    `Base ${options.label} failed (exit ${String(outcome.code)}): ${outcome.stderrTail.slice(-3).join(' | ')}.`,
    options.hint,
    {
      reason: options.reason,
      process: options.label,
      exitCode: outcome.code,
      signal: outcome.signal,
      stderrTail: tail,
    },
  );
}

/**
 * Reads the stdout pipe of one spawned ffmpeg child.
 *
 * @param child - Spawned child with piped stdio.
 * @param label - Child role for the failure message, such as `decoder`.
 * @returns The stdout readable stream.
 * @throws {CutwrightError} CR-E2001 when the child has no stdout pipe.
 */
export function pipeStdout(child: ChildProcess, label: string): Readable {
  const stdout = child.stdout;
  if (stdout === null) {
    throw processFailure(
      `The base ${label} process has no stdout pipe.`,
      'Re-run the base node; if it repeats, check the ffmpeg installation with cutwright doctor.',
      { reason: 'stdout-missing', process: label },
    );
  }
  return stdout;
}

/**
 * Spawns one capped ffmpeg child with piped stdio and collects its
 * stderr tail (bounded, last 200 lines like the media runner).
 * A caller who asked for a cap must get one: when no cap mechanism
 * works (`kind === 'none'`) the spawn refuses before anything runs,
 * mirroring the media runner, instead of running ffmpeg uncapped.
 *
 * @param executable - Executable to cap, such as `ffmpeg`.
 * @param args - Arguments for the executable.
 * @param capMb - Memory cap forwarded to the capped command.
 * @param kind - Cap mechanism from `detectMemoryCapKind`.
 * @returns The child process and a promise of its outcome.
 * @throws {CutwrightError} CR-E2001 when no cap mechanism is available.
 */
export function spawnCapped(
  executable: string,
  args: readonly string[],
  capMb: number,
  kind: MemoryCapKind,
): { child: ChildProcess; outcome: Promise<BaseChildOutcome> } {
  if (kind === 'none') {
    throw processFailure(
      `No memory cap mechanism is available for the requested ${String(capMb)} MB cap: ${executable}.`,
      'Install systemd-run or prlimit so ffmpeg can run under a memory cap, then run again.',
      {
        reason: 'memory-cap-unavailable',
        process: executable,
        capKind: kind,
        memoryMb: capMb,
        exitCode: null,
        signal: null,
        stderrTail: [],
      },
    );
  }
  const capped = buildCappedCommand(executable, [...args], capMb, kind);
  const child = spawn(capped.executable, capped.args, { stdio: ['pipe', 'pipe', 'pipe'] });
  const stderrTail: string[] = [];
  let buffer = '';
  child.stderr.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      stderrTail.push(buffer.slice(0, newline));
      if (stderrTail.length > 200) {
        stderrTail.shift();
      }
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf('\n');
    }
  });
  let spawnError: string | null = null;
  let spawnErrorCause: unknown;
  const outcome = new Promise<BaseChildOutcome>((resolve) => {
    child.on('error', (error: Error) => {
      // Keep the spawn failure as data (and as the cause mapped by
      // `baseChildFailure`) instead of discarding it behind a bare
      // null exit code.
      spawnError = error.message;
      spawnErrorCause = error;
      if (buffer.length > 0) {
        stderrTail.push(buffer);
        buffer = '';
      }
      resolve({
        code: null,
        signal: null,
        stderrTail: [...stderrTail],
        spawnError,
        spawnErrorCause,
      });
    });
    child.on('close', (code, signal) => {
      if (buffer.length > 0) {
        stderrTail.push(buffer);
      }
      resolve({
        code,
        signal,
        stderrTail: [...stderrTail],
        spawnError,
        ...(spawnErrorCause === undefined ? {} : { spawnErrorCause }),
      });
    });
  });
  return { child, outcome };
}

/**
 * Reads one JSON input document at the node boundary.
 *
 * @param path - Input asset path.
 * @param label - Document name for messages, such as `camera`.
 * @returns The parsed JSON value.
 * @throws {CutwrightError} CR-E4303 when the file cannot be read;
 *   CR-E3503 when it is not valid JSON.
 */
export async function readJsonDocument(path: string, label: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    throw new CutwrightError(
      finding('CR-E4303', {
        message: `Could not read the ${label} file: ${path}.`,
        hint: `Check that the ${label} asset exists and is readable, then run again.`,
        location: { file: path },
        data: { path, label, reason: `${label}-unreadable` },
      }),
      { cause: error },
    );
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw baseFailure(
      `The ${label} file is not valid JSON: ${path}.`,
      `Wire the ${label} asset this node reads, then run again.`,
      { path, label, reason: `${label}-invalid-json` },
    );
  }
}
