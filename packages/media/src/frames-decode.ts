import { spawn } from 'node:child_process';

import { CutwrightError, finding, frameToSeconds, toFrame } from '@cutwright/core';
import type { Frame, Rate } from '@cutwright/core';

import { isFourKInput } from './encode.js';
import { select } from './filters/index.js';
import {
  DEFAULT_KILL_GRACE_MS,
  MEMORY_LIMIT_CODE,
  PROCESS_FAILED_CODE,
  STDERR_TAIL_LINES,
} from './spawn.js';
import type { MemoryCapKind, MemoryCapProbes } from './spawn.js';

/**
 * LRU frame server (task P2.05, constitution C3/C9): {@link FrameServer}
 * decodes individual frames from one media file by exact frame number.
 * A cache miss decodes the whole segment containing the requested frame
 * through one ffmpeg pipe with `-ss` before `-i` plus exact frame
 * selection (`select` over timestamps, capped by `-frames:v`), streams
 * raw RGBA frames out of the pipe, and inserts them into a small
 * count-limited LRU. A hit never spawns ffmpeg.
 *
 * The pipe is spawned directly instead of through {@link run} because
 * that runner captures stdout as a string capped at 16 MiB
 * (`spawn.ts`), which truncates and corrupts a single 4K RGBA frame
 * (3840x2160x4, about 33 MB). The memory cap still comes from the same
 * machinery: the segment command is wrapped with
 * {@link buildCappedCommand} under the once-detected cap kind
 * ({@link detectMemoryCapKind}), an OOM death maps to `CR-E9101` via
 * {@link isOutOfMemoryOutcome}, and other process failures map to
 * `CR-E2001`, exactly as `run` does. The file is first read with
 * {@link probeMedia}; 4K inputs (width at least 3840 or height at least
 * 2160, architecture section 9) decode with `-threads 2`.
 *
 * Two input assumptions are worth stating plainly. Constant frame rate
 * (CFR): {@link probeMedia} reports a single `avg_frame_rate`, and the
 * segment maths plus the `select` window map frame numbers to
 * timestamps at that one rate, so variable-frame-rate material can
 * drift from the requested frame. Coded dimensions: decodes pass
 * `-noautorotate` before `-i`, because `probeMedia` reports the coded
 * picture size while ffmpeg would otherwise autorotate from display
 * side data (for example a `-90` displaymatrix on a Blackmagic MOV)
 * and decode swapped dimensions; with `-noautorotate` the decoded
 * pixels stay in coded orientation and match the reported size.
 *
 * Exactness: the seek aims 1 ms before the segment start and the
 * `select` window starts at the seek-relative timestamp 0, so
 * microsecond rounding of the `-ss` value can neither skip the segment
 * start frame nor pull in the frame before it; `-frames:v` then caps
 * the segment length. Tests prove the result against a sequential
 * decode with no seeking at all.
 */

/** Finding code for a file that cannot be served frames (task P2.05). */
export const UNREADABLE_MEDIA_CODE = 'CR-E3002';

/**
 * Default LRU capacity in frames. Small on purpose (C9): at 4K one raw
 * frame is about 33 MB, so the default cache holds about 132 MB of 4K
 * frames; callers serving 4K stills usually want 1-3.
 */
export const DEFAULT_FRAME_CACHE_CAPACITY = 4;

/** Default segment length in frames decoded per ffmpeg pipe. */
export const DEFAULT_FRAME_SEGMENT_FRAMES = 6;

/**
 * Default ffmpeg memory cap in megabytes for non-4K inputs. Sized for
 * ffmpeg's address-space footprint under the `prlimit --as` fallback,
 * which reserves well over its resident memory.
 */
export const DEFAULT_FRAME_MEMORY_MB = 1024;

/**
 * Default ffmpeg memory cap in megabytes for 4K inputs. Measured on the
 * GPU PC: a 4K raw decode fails allocation under a 1024 MB `prlimit`
 * address-space cap and succeeds at 2048 MB (and at 512 MB under a
 * systemd-run scope, whose cap is resident memory instead).
 */
export const DEFAULT_FRAME_MEMORY_MB_4K = 2048;

/**
 * How far before a segment start the `-ss` seek aims, in seconds: far
 * above microsecond timestamp rounding (so the start frame is never
 * skipped) and far below one frame at any real frame rate (so the
 * previous frame is still excluded by the seek and by `select`).
 */
export const SEEK_EARLY_SECONDS = 0.001;

/** Decimal places of the `-ss` and `select` timestamps: microseconds. */
export const TIMESTAMP_DECIMALS = 6;

/**
 * Line prefix systemd-run prints before exec'ing the scope child; the
 * wrapper talking, not ffmpeg, so it stays out of the stderr tail.
 */
export const SYSTEMD_ANNOUNCEMENT_PREFIX = 'Running as unit:';

/**
 * One decoded frame: raw RGBA bytes in row-major order.
 */
export interface DecodedFrame {
  /** Frame number this image was decoded for. */
  frame: Frame;
  /** Coded picture width in pixels. */
  width: number;
  /** Coded picture height in pixels. */
  height: number;
  /** Raw RGBA bytes, exactly `width * height * 4` long. */
  data: Buffer;
}

/**
 * Options for {@link FrameServer}.
 */
export interface FrameServerOptions {
  /** LRU capacity in frames (at least 1); defaults to {@link DEFAULT_FRAME_CACHE_CAPACITY}. */
  cacheCapacity?: number | undefined;
  /** Frames decoded per segment pipe (at least 1); defaults to {@link DEFAULT_FRAME_SEGMENT_FRAMES}. */
  segmentFrames?: number | undefined;
  /**
   * Memory cap in megabytes for each ffmpeg segment decode, forwarded
   * to the capped-command builder. Defaults to
   * {@link DEFAULT_FRAME_MEMORY_MB_4K} for 4K inputs and
   * {@link DEFAULT_FRAME_MEMORY_MB} otherwise, once probed.
   */
  memoryMb?: number | undefined;
  /**
   * Cancellation signal for the opening probe. It is also the fallback
   * cancellation signal for {@link FrameServer.getFrame} decodes when
   * a call gives no signal of its own (see {@link GetFrameOptions}).
   */
  signal?: AbortSignal | undefined;
  /**
   * Cap availability probes, forwarded to {@link detectMemoryCapKind}
   * per segment decode. For tests and diagnosis.
   */
  memoryCapProbes?: MemoryCapProbes | undefined;
}

/**
 * Per-call options for {@link FrameServer.getFrame}.
 */
export interface GetFrameOptions {
  /**
   * Cancels the requested frame. Checked before a cached frame is
   * returned, so an already-aborted signal throws `CR-E2001` even on
   * a cache hit; otherwise it cancels a segment decode that has not
   * served the frame yet.
   */
  signal?: AbortSignal | undefined;
}

/**
 * Inputs for the pure {@link buildFrameDecodeArgs} builder.
 */
export interface BuildFrameDecodeArgsOptions {
  /** Source media file path, placed after `-i`. */
  inputPath: string;
  /** First frame of the segment to decode. */
  segmentStartFrame: Frame;
  /** Number of frames to decode from the segment start (at least 1). */
  segmentFrameCount: number;
  /** Frame rate the segment start and length are measured at. */
  frameRate: Rate;
  /** Coded picture width in pixels, or null when unknown or not 4K. */
  width: number | null;
  /** Coded picture height in pixels, or null when unknown or not 4K. */
  height: number | null;
}

/**
 * Builds the CR-E3002 error for media this server cannot serve frames
 * from, or for an invalid server/segment option.
 *
 * @param message - One sentence naming what is wrong.
 * @param hint - One sentence naming the exact fix.
 * @param filePath - Media file involved, for the finding location.
 * @param frame - Frame involved, when the error is about one frame.
 * @param data - Structured detail for the finding.
 * @returns The error to throw.
 */
export function unreadableError(
  message: string,
  hint: string,
  filePath: string,
  frame?: Frame,
  data?: Record<string, unknown>,
): CutwrightError {
  return new CutwrightError(
    finding(UNREADABLE_MEDIA_CODE, {
      message,
      hint,
      location: { file: filePath, ...(frame === undefined ? {} : { frame }) },
      ...(data === undefined ? {} : { data }),
    }),
  );
}

/**
 * Builds the CR-E2001 error for a failed or cancelled ffmpeg decode,
 * keeping the full argv, outcome and stderr tail in the finding data.
 *
 * @param message - One sentence naming the failure.
 * @param data - Structured detail (argv, exit code, signal, tail).
 * @param cause - Underlying failure (abort reason), when there is one.
 * @returns The error to throw.
 */
export function processFailedError(
  message: string,
  data: Record<string, unknown>,
  cause?: unknown,
): CutwrightError {
  const options = cause === undefined ? undefined : { cause };
  return new CutwrightError(finding(PROCESS_FAILED_CODE, { message, data }), options);
}

/**
 * Builds the CR-E9101 error for a segment decode killed by its memory
 * cap, with the cap in the message and hint.
 *
 * @param argv - Full capped argv that ran.
 * @param memoryMb - Memory cap in megabytes.
 * @param capKind - Cap mechanism that was applied.
 * @param outcome - Observed capped-run outcome.
 * @returns The error to throw.
 */
export function memoryLimitError(
  argv: readonly string[],
  memoryMb: number,
  capKind: MemoryCapKind,
  outcome: { exitCode: number | null; signal: string | null; stderrTail: readonly string[] },
): CutwrightError {
  return new CutwrightError(
    finding(MEMORY_LIMIT_CODE, {
      message: `Frame decode exceeded its ${String(memoryMb)} MB memory cap: ffmpeg.`,
      hint:
        `Raise the frame server memoryMb above ${String(memoryMb)} MB, ` +
        'or split the work into smaller steps.',
      data: {
        argv: [...argv],
        memoryMb,
        capKind,
        exitCode: outcome.exitCode,
        signal: outcome.signal,
        stderrTail: [...outcome.stderrTail],
      },
    }),
  );
}

/**
 * Tests whether a signal has aborted, through a helper so the narrowing
 * cannot go stale across the cap-detection await in the decode path.
 *
 * @param signal - Caller cancellation signal, when given.
 * @returns True when the signal is present and aborted.
 */
export function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Validates one positive whole-number server option.
 *
 * @param value - Option value as supplied, or undefined for the default.
 * @param fallback - Value used when the option is undefined.
 * @param label - Option name for messages, for example `cacheCapacity`.
 * @param filePath - Media path, for the finding location.
 * @returns The validated option value.
 * @throws {CutwrightError} CR-E3002 when the value is not a whole number at least 1.
 */
export function positiveFrameCountOption(
  value: number | undefined,
  fallback: number,
  label: string,
  filePath: string,
): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < 1) {
    throw unreadableError(
      `Invalid frame server option ${label}: ${String(resolved)} must be a whole number of at least 1.`,
      `Set ${label} to a whole number of at least 1.`,
      filePath,
      undefined,
      { option: label, value: resolved },
    );
  }
  return resolved;
}

/**
 * Validates the optional memory cap before anything is spawned.
 *
 * @param value - Cap in megabytes as supplied, or undefined for the default.
 * @param filePath - Media path, for the finding location.
 * @returns The validated cap, or null when unset (defaulted after probing).
 * @throws {CutwrightError} CR-E3002 when the value is not a positive finite number.
 */
export function memoryCapOption(value: number | undefined, filePath: string): number | null {
  if (value === undefined) {
    return null;
  }
  if (!Number.isFinite(value) || value <= 0) {
    throw unreadableError(
      `Invalid frame server memory cap: ${String(value)} MB must be a positive number.`,
      'Set memoryMb to a positive number of megabytes, for example 2048.',
      filePath,
      undefined,
      { option: 'memoryMb', value },
    );
  }
  return value;
}

/**
 * Builds the ffmpeg argument list that decodes one frame segment to raw
 * RGBA on stdout, without the `ffmpeg` executable. Pure: `-ss` sits
 * before `-i` aimed 1 ms before the segment start, the `select` window
 * covers exactly the segment's seek-relative timestamps, and
 * `-frames:v` caps the segment length; 4K inputs also get `-threads 2`
 * on the input side (decoding) and the output side.
 *
 * `-noautorotate` sits before `-i` so the pixels come out in coded
 * orientation: `probeMedia` (and therefore `DecodedFrame.width` /
 * `height`) reports coded dimensions, while ffmpeg would otherwise
 * honour display rotation side data and decode swapped dimensions for
 * a rotated clip (for example a `-90` displaymatrix).
 *
 * Constant frame rate (CFR) is assumed throughout: the segment start
 * and length are converted with the single `frameRate` this builder is
 * given (which `probeMedia` took from `avg_frame_rate`), and the
 * timestamp `select` window assumes frames land evenly at that rate,
 * so variable-frame-rate material can drift from the requested frame.
 *
 * @param options - Input path, segment bounds, rate and probed dimensions.
 * @returns ffmpeg arguments in spawn order, ending in `-` (the pipe).
 * @throws {CutwrightError} CR-E3002 when the segment length is below 1;
 *   CR-E1001 (from the time conversion) for an invalid frame or rate.
 */
export function buildFrameDecodeArgs(options: BuildFrameDecodeArgsOptions): string[] {
  if (!Number.isInteger(options.segmentFrameCount) || options.segmentFrameCount < 1) {
    throw unreadableError(
      `Invalid segment length: ${String(options.segmentFrameCount)} frames must be at least 1.`,
      'Pass a segmentFrameCount of at least 1.',
      options.inputPath,
      options.segmentStartFrame,
      { segmentFrameCount: options.segmentFrameCount },
    );
  }
  const segmentStartSeconds = frameToSeconds(options.segmentStartFrame, options.frameRate);
  const segmentDurationSeconds = frameToSeconds(
    toFrame(options.segmentFrameCount),
    options.frameRate,
  );
  const seekSeconds = Math.max(0, segmentStartSeconds - SEEK_EARLY_SECONDS);
  const isFourK = isFourKInput(options.width, options.height);

  const args: string[] = ['-hide_banner', '-loglevel', 'error', '-nostdin'];
  // Decode side of the 4K rule (C9): cap the decoder before the input.
  if (isFourK) {
    args.push('-threads', '2');
  }
  // Keep coded dimensions: `-noautorotate` before `-i` stops ffmpeg
  // honouring display rotation side data and swapping width/height.
  args.push(
    '-ss',
    seekSeconds.toFixed(TIMESTAMP_DECIMALS),
    '-noautorotate',
    '-i',
    options.inputPath,
  );
  // Encode side of the 4K rule (C9): cap the output threads too.
  if (isFourK) {
    args.push('-threads', '2');
  }
  args.push(
    '-vf',
    select(`between(t,0,${segmentDurationSeconds.toFixed(TIMESTAMP_DECIMALS)})`),
    '-frames:v',
    String(options.segmentFrameCount),
    '-f',
    'rawvideo',
    '-pix_fmt',
    'rgba',
    '-',
  );
  return args;
}

/**
 * Outcome of one streamed segment decode: process failures stay data
 * here so {@link FrameServer.decodeSegment} maps every outcome to its
 * finding in one place.
 */
export interface FramePipeOutcome {
  exitCode: number | null;
  signal: string | null;
  stderrTail: string[];
  aborted: boolean;
  spawnError: string | null;
  spawnErrorCause: unknown;
  receivedFrames: number;
}

/**
 * Streams one capped ffmpeg segment decode: spawns the capped command,
 * hands each complete raw frame to `onFrame` in order, and resolves
 * with the outcome once the pipe closes. This is the long function of
 * the file because frame slicing, the bounded stderr tail,
 * abort escalation (SIGTERM, then SIGKILL after the grace) and
 * settle-once all meet at the child events.
 *
 * @param executable - Executable to spawn (the capped wrapper or ffmpeg).
 * @param args - Arguments for the executable, without the executable.
 * @param frameBytes - Exact byte length of one raw RGBA frame.
 * @param onFrame - Called once per complete frame, in decode order.
 * @param signal - Caller cancellation signal, when given.
 * @returns The observed pipe outcome once the child has closed.
 */
export function runFramePipe(
  executable: string,
  args: readonly string[],
  frameBytes: number,
  onFrame: (data: Buffer, frameIndex: number) => void,
  signal: AbortSignal | undefined,
): Promise<FramePipeOutcome> {
  const child = spawn(executable, [...args], { stdio: ['ignore', 'pipe', 'pipe'] });

  return new Promise<FramePipeOutcome>((resolveOutcome) => {
    const pendingChunks: Buffer[] = [];
    let pendingBytes = 0;
    let receivedFrames = 0;
    let stderrBuffer = '';
    const stderrTail: string[] = [];
    let aborted = false;
    let spawnError: string | null = null;
    let spawnErrorCause: unknown;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;

    /**
     * Records one stderr line in the bounded tail, dropping the
     * systemd-run announcement (see the prefix comment).
     *
     * @param rawLine - One complete stderr line without its newline.
     */
    const recordStderrLine = (rawLine: string): void => {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line.startsWith(SYSTEMD_ANNOUNCEMENT_PREFIX)) {
        return;
      }
      stderrTail.push(line);
      if (stderrTail.length > STDERR_TAIL_LINES) {
        stderrTail.shift();
      }
    };

    /**
     * Starts the SIGTERM grace window, then escalates to SIGKILL.
     * Only the direct child is signalled, matching the capped runner.
     */
    const terminate = (): void => {
      child.kill('SIGTERM');
      killTimer = setTimeout(() => {
        child.kill('SIGKILL');
      }, DEFAULT_KILL_GRACE_MS);
    };

    /**
     * Abort handler: mark the decode aborted and start termination.
     */
    const onAbort = (): void => {
      aborted = true;
      terminate();
    };

    /**
     * Settles the decode once: timers off, abort listener off, any
     * partial last stderr line flushed into the tail. Spawn `error`
     * and `close` can both fire for a failed spawn, hence the guard.
     *
     * @param exitCode - Child exit code, or null when signalled.
     * @param signalName - Killing signal, or null for a normal exit.
     */
    const settle = (exitCode: number | null, signalName: string | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
      }
      signal?.removeEventListener('abort', onAbort);
      if (stderrBuffer.length > 0) {
        recordStderrLine(stderrBuffer);
        stderrBuffer = '';
      }
      resolveOutcome({
        exitCode,
        signal: signalName,
        stderrTail: [...stderrTail],
        aborted,
        spawnError,
        spawnErrorCause,
        receivedFrames,
      });
    };

    if (signal !== undefined && !signal.aborted) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    // stdio is piped above, so the three streams are never null here.
    child.stdout.on('data', (chunk: Buffer) => {
      pendingChunks.push(chunk);
      pendingBytes += chunk.length;
      while (pendingBytes >= frameBytes) {
        const joined = Buffer.concat(pendingChunks);
        const frameData = Buffer.from(joined.subarray(0, frameBytes));
        const remainder = joined.subarray(frameBytes);
        pendingChunks.length = 0;
        if (remainder.length > 0) {
          pendingChunks.push(Buffer.from(remainder));
        }
        pendingBytes = remainder.length;
        onFrame(frameData, receivedFrames);
        receivedFrames += 1;
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBuffer += chunk.toString('utf8');
      let newlineIndex = stderrBuffer.indexOf('\n');
      while (newlineIndex !== -1) {
        recordStderrLine(stderrBuffer.slice(0, newlineIndex));
        stderrBuffer = stderrBuffer.slice(newlineIndex + 1);
        newlineIndex = stderrBuffer.indexOf('\n');
      }
    });

    child.on('error', (error: Error) => {
      spawnError = error.message;
      spawnErrorCause = error;
      settle(null, null);
    });
    child.on('close', (exitCode: number | null, signalName: string | null) => {
      settle(exitCode, signalName);
    });
  });
}
