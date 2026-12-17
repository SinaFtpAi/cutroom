import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { CutroomError, finding } from '@cutroom/core';
import type { Frame, Rate } from '@cutroom/core';
import {
  buildCappedCommand,
  detectMemoryCapKind,
  hyperframesTelemetryEnv,
  isOutOfMemoryOutcome,
  probeMedia,
  run as runMediaProcess,
} from '@cutroom/media';
import type { Layer } from '@cutroom/schema';
import { computeWorkerSizing } from 'hyperframes/api';
import { z } from 'zod';

import {
  BoundedSpool,
  SPOOL_MAX_BYTES,
  cleanupDirectories,
  measureDirectoryBytes,
  renderCacheDirs,
} from './cleanup.js';
import type { CleanupReport } from './cleanup.js';
import { holdRunsForKeyframes } from './keyframes.js';

/**
 * Layer render (task P5.09): one generated layer composition is
 * checked with `hyperframes check`, then rendered headless on
 * the CPU by the pinned HyperFrames CLI with `--strict` always
 * on and telemetry off (constitution C15), across the worker
 * count `hyperframes/api` sizes for the frame count. Output is
 * a transparent layer movie (ProRes 4444, WebM alpha, or a PNG
 * sequence inside the spool). The `front` layer may render only
 * its unique caption keyframes (see `keyframes.ts`) and hold
 * them. Per-layer HyperFrames caches are cleaned afterwards
 * (see `cleanup.ts`). The process runner is an injection seam:
 * tests fake it, production spawns the pinned CLI capped.
 */

/**
 * Finding code for a failed HyperFrames render invocation.
 */
const RENDER_FAILED_CODE = 'CR-E6201';
/**
 * Finding code for a failed pre-render `hyperframes check`.
 */
const CHECK_FAILED_CODE = 'CR-E6202';
/**
 * Finding code for a render spool past its byte cap.
 */
const SPOOL_LIMIT_CODE = 'CR-E6203';
/**
 * Finding code for an invalid render argument.
 */
const INVALID_ARGUMENT_CODE = 'CR-E6204';
/**
 * Finding code reused for a rendered frame-count mismatch.
 */
const FRAME_COUNT_CODE = 'CR-E3101';
/**
 * Stderr lines kept in failure details (the media tail bound).
 */
const STDERR_TAIL_LINES = 200;
/**
 * Stdout bytes kept from a HyperFrames child; its progress text
 * is long, but the `@hf-` machine lines sit at the end.
 */
const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
/**
 * Keyframes captured per `snapshot` invocation; chunking keeps
 * the `--at` argument list portable.
 */
const SNAPSHOT_TIMES_PER_CALL = 100;
/** Milliseconds one snapshot wrapper run may take before it is aborted. */
const SNAPSHOT_WRAPPER_TIMEOUT_MS = 300_000;
/** Memory cap in megabytes for the snapshot wrapper when the caller states none. */
const SNAPSHOT_WRAPPER_MEMORY_MB = 4096;

/**
 * Transparent layer output kinds: ProRes 4444 MOV, VP9 WebM with
 * alpha, or an RGBA PNG sequence in the spool.
 */
export type LayerRenderFormat = 'prores4444' | 'webm-alpha' | 'png-sequence';

/**
 * The captured outcome of one HyperFrames child run. Failures
 * are data, never throws, so the caller maps each onto its own
 * finding code with the `@hf-diagnostic` line attached.
 */
export interface HyperframesRunOutcome {
  /** Exit code, or null when the child died by signal. */
  exitCode: number | null;
  /** Captured stdout (progress plus `@hf-` machine lines). */
  stdout: string;
  /** Last stderr lines, oldest first. */
  stderrTail: readonly string[];
  /** True when the wall-clock timeout killed the child. */
  timedOut: boolean;
  /** True when the memory cap killed the child. */
  memoryExceeded: boolean;
  /** Killing signal, when the child died by one. */
  signal: string | null;
}

/**
 * Runs one HyperFrames CLI invocation to completion. The seam
 * tests fake; {@link createSystemHyperframesRunner} is the real
 * capped spawn.
 */
export type HyperframesRunner = (
  executable: string,
  args: readonly string[],
  options: {
    cwd: string;
    env: Record<string, string>;
    signal?: AbortSignal;
    timeoutMs: number;
    memoryMb: number;
  },
) => Promise<HyperframesRunOutcome>;

/**
 * One `@hf-result` machine line from a render, validated at the
 * stdout boundary. Extra upstream fields ride along `passthrough`
 * so a newer pinned CLI cannot break the parse.
 */
export const HfResultLineSchema = z.looseObject({
  version: z.literal(1),
  operation: z.literal('render'),
  motion_blur: z.unknown().optional(),
});
export type HfResultLine = z.infer<typeof HfResultLineSchema>;

/**
 * One `@hf-diagnostic` machine line from a failed render.
 */
export const HfDiagnosticLineSchema = z.looseObject({
  version: z.literal(1),
  operation: z.literal('render'),
  code: z.string().optional(),
  audioFailures: z.array(z.unknown()).optional(),
});
export type HfDiagnosticLine = z.infer<typeof HfDiagnosticLineSchema>;

/**
 * The `@hf-` machine lines parsed from one child's stdout.
 */
export interface HfLines {
  /** `@hf-result` records, in output order. */
  results: HfResultLine[];
  /** `@hf-diagnostic` records, in output order. */
  diagnostics: HfDiagnosticLine[];
}

/**
 * Builds one registered render error.
 *
 * @param code - Registered finding code.
 * @param message - One sentence naming what is wrong.
 * @param data - Machine-readable detail for the finding.
 * @returns The error to throw.
 */
function renderFailure(code: string, message: string, data: Record<string, unknown>): CutroomError {
  return new CutroomError(finding(code, { message, data }));
}

/**
 * Builds the `CR-E6203` error for a spool measured past its cap:
 * the back-pressure signal that stops a render before its frame
 * pile grows past the bound.
 *
 * @param layer - Graphics layer being rendered.
 * @param spoolDir - Bounded spool folder.
 * @param bytes - Measured spool bytes over the cap.
 * @param maxBytes - Byte cap that was passed.
 * @param stage - Render stage that measured the overflow.
 * @returns The error to throw.
 */
function spoolExceededFailure(
  layer: string,
  spoolDir: string,
  bytes: number,
  maxBytes: number,
  stage: string,
): CutroomError {
  return renderFailure(
    SPOOL_LIMIT_CODE,
    `Render spool limit exceeded: holding ${String(bytes)} bytes over the ${String(maxBytes)} byte cap.`,
    { layer, spoolDir, spoolBytes: bytes, maxBytes, stage },
  );
}

/**
 * Throws `CR-E6204` unless `value` is a whole number in range.
 *
 * @param value - Value to check.
 * @param label - Argument name for error messages.
 * @param minimum - Smallest allowed value.
 */
function requireWhole(value: number, label: string, minimum: number): void {
  if (!Number.isInteger(value) || value < minimum) {
    throw renderFailure(
      INVALID_ARGUMENT_CODE,
      `${label} must be a whole number of ${String(minimum)} or more; got ${String(value)}.`,
      { label, value },
    );
  }
}

/**
 * Formats one frame's start time in seconds for HyperFrames
 * `--start`/`--end`/`--at` flags: exact frame boundaries at a
 * rational rate, printed to microsecond precision (a frame is
 * milliseconds long, so no boundary can round across one).
 *
 * @param frame - Frame number.
 * @param rate - Timeline rate.
 * @returns Seconds text such as `3.003`.
 */
function frameSecondsText(frame: number, rate: Rate): string {
  return ((frame * rate.den) / rate.num).toFixed(6).replace(/\.?0+$/u, '') || '0';
}

/**
 * Environment for a HyperFrames child: telemetry always off
 * (constitution C15), whatever the inherited environment says,
 * and the browser pinned to the CPU software path.
 *
 * @param baseEnv - Inherited environment to merge over.
 * @returns Child environment with telemetry and update checks off.
 */
export function hyperframesChildEnv(
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  return {
    ...hyperframesTelemetryEnv(baseEnv),
    // The pinned CLI schedules background update/skills checks on any
    // invocation without `--json` (the render here has none); that can
    // install over the pinned package and break pinned determinism.
    HYPERFRAMES_NO_UPDATE_CHECK: '1',
    PRODUCER_DISABLE_GPU: '1',
  };
}

/**
 * Resolves the pinned HyperFrames CLI entry point from the
 * `hyperframes` package this package depends on, so a render
 * always runs the exact pin (0.10.42, task P5.00), never a
 * PATH copy.
 *
 * @returns Absolute path of `bin/hyperframes.mjs`.
 */
export function hyperframesBinPath(): string {
  const requireFromHere = createRequire(import.meta.url);
  const packageJsonPath = requireFromHere.resolve('hyperframes/package.json');
  return join(dirname(packageJsonPath), 'bin', 'hyperframes.mjs');
}

/**
 * Outcome for a run whose signal was already aborted before any
 * child spawned: no process ran, so the abort reason is the whole
 * record and the caller never waits on a child that does not exist.
 *
 * @param signal - The already-aborted signal.
 * @returns The settled outcome carrying the abort reason.
 */
function abortedRunOutcome(signal: AbortSignal): HyperframesRunOutcome {
  const reason: unknown = signal.reason;
  return {
    exitCode: null,
    stdout: '',
    stderrTail: [reason instanceof Error ? reason.message : String(reason)],
    timedOut: false,
    memoryExceeded: false,
    signal: null,
  };
}

/**
 * Creates the real runner: spawns `node <pinned CLI>` under the
 * media memory cap (systemd scope or prlimit, detected once),
 * capturing stdout for the `@hf-` machine lines and the stderr
 * tail, with a wall-clock timeout and abort escalation to
 * SIGTERM then SIGKILL on the child's whole process group (the
 * CLI spawns browsers and encoders of its own).
 *
 * @returns The system HyperFrames runner.
 */
export function createSystemHyperframesRunner(): HyperframesRunner {
  return async (executable, args, options) => {
    // A pre-aborted signal must not spawn anyway: the child would
    // run to completion (or fill its caches) for a caller that has
    // already cancelled. Checking both before and after the cap
    // probe also catches an abort that lands during the probe.
    const signal = options.signal;
    /**
     * The aborted outcome when the signal has aborted by now.
     *
     * @returns The outcome, or undefined while not aborted.
     */
    const abortedOutcome = (): HyperframesRunOutcome | undefined =>
      signal?.aborted === true ? abortedRunOutcome(signal) : undefined;
    const preAborted = abortedOutcome();
    if (preAborted !== undefined) {
      return preAborted;
    }
    const capKind = await detectMemoryCapKind();
    const abortedDuringProbe = abortedOutcome();
    if (abortedDuringProbe !== undefined) {
      return abortedDuringProbe;
    }
    if (capKind === 'none') {
      return {
        exitCode: null,
        stdout: '',
        stderrTail: [
          `no memory cap mechanism is available for the requested ${String(options.memoryMb)} MB cap: ${executable}`,
        ],
        timedOut: false,
        memoryExceeded: false,
        signal: null,
      };
    }
    const capped = buildCappedCommand(
      process.execPath,
      [executable, ...args],
      options.memoryMb,
      capKind,
    );
    return new Promise<HyperframesRunOutcome>((resolveOutcome) => {
      const child = spawn(capped.executable, capped.args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      });
      let settled = false;
      let timedOut = false;
      let stdoutBytes = 0;
      const stdoutChunks: Buffer[] = [];
      let stderrBuffer = '';
      const stderrTail: string[] = [];
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      // Assigned once below, after `settle` can reference it.
      // eslint-disable-next-line prefer-const -- the timer starts after settle is defined
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
      /**
       * Signals the child's whole group (negative pid), falling
       * back to the child alone when the group is already gone.
       *
       * @param signal - Signal to send.
       */
      const signalGroup = (signal: NodeJS.Signals): void => {
        if (child.pid === undefined) {
          child.kill(signal);
          return;
        }
        try {
          process.kill(-child.pid, signal);
        } catch {
          child.kill(signal);
        }
      };
      /**
       * Starts the SIGTERM grace window, then SIGKILL.
       */
      const terminate = (): void => {
        signalGroup('SIGTERM');
        killTimer = setTimeout(() => {
          signalGroup('SIGKILL');
        }, 10_000);
      };
      /**
       * Settles the run once with the captured outcome.
       *
       * @param exitCode - Child exit code or null.
       * @param signal - Killing signal or null.
       * @param memoryExceeded - True when the cap killed the child.
       */
      const settle = (
        exitCode: number | null,
        signal: string | null,
        memoryExceeded: boolean,
      ): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (timeoutTimer !== undefined) {
          clearTimeout(timeoutTimer);
        }
        if (killTimer !== undefined) {
          clearTimeout(killTimer);
        }
        options.signal?.removeEventListener('abort', onAbort);
        if (stderrBuffer.length > 0) {
          stderrTail.push(stderrBuffer);
        }
        resolveOutcome({
          exitCode,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderrTail: stderrTail.slice(-STDERR_TAIL_LINES),
          timedOut,
          memoryExceeded,
          signal,
        });
      };
      /**
       * Abort handler: terminate the child tree.
       */
      const onAbort = (): void => {
        terminate();
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, options.timeoutMs);
      // Keep a tail, not a head: the `@hf-` machine lines sit at
      // the end of a long render's stdout, so dropping the oldest
      // chunks once the bound passes preserves the run record.
      child.stdout.on('data', (chunk: Buffer) => {
        if (chunk.length >= MAX_STDOUT_BYTES) {
          stdoutChunks.length = 0;
          stdoutChunks.push(chunk.subarray(chunk.length - MAX_STDOUT_BYTES));
          stdoutBytes = MAX_STDOUT_BYTES;
          return;
        }
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
        while (stdoutBytes > MAX_STDOUT_BYTES && stdoutChunks.length > 0) {
          const first = stdoutChunks[0];
          if (first === undefined) {
            break;
          }
          const excess = stdoutBytes - MAX_STDOUT_BYTES;
          if (first.length <= excess) {
            stdoutChunks.shift();
            stdoutBytes -= first.length;
          } else {
            stdoutChunks[0] = first.subarray(excess);
            stdoutBytes = MAX_STDOUT_BYTES;
          }
        }
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderrBuffer += chunk.toString('utf8');
        let newlineIndex = stderrBuffer.indexOf('\n');
        while (newlineIndex !== -1) {
          const line = stderrBuffer.slice(0, newlineIndex);
          stderrBuffer = stderrBuffer.slice(newlineIndex + 1);
          stderrTail.push(line.endsWith('\r') ? line.slice(0, -1) : line);
          if (stderrTail.length > STDERR_TAIL_LINES) {
            stderrTail.shift();
          }
          newlineIndex = stderrBuffer.indexOf('\n');
        }
      });
      child.on('error', (error: Error) => {
        // Record the spawn failure before settling: `settle`
        // slices the tail into the outcome, so a push after it
        // would be silently lost.
        stderrTail.push(error.message);
        settle(null, null, false);
      });
      child.on('close', (exitCode: number | null, signal: string | null) => {
        const memoryExceeded =
          options.memoryMb > 0 && isOutOfMemoryOutcome({ exitCode, signal, stderrTail });
        settle(exitCode, signal, memoryExceeded);
      });
    });
  };
}

/**
 * Parses the `@hf-result` and `@hf-diagnostic` machine lines a
 * HyperFrames render writes to stdout (non-TTY, never `--quiet`
 * here because the lines are the run record). Prose and broken
 * lines are ignored: the human progress text is logged by the
 * caller, the machine lines are the record. Each line's JSON is
 * validated with its zod schema at this boundary.
 *
 * @param stdout - Captured child stdout.
 * @returns Parsed result and diagnostic records.
 */
export function parseHfLines(stdout: string): HfLines {
  const results: HfResultLine[] = [];
  const diagnostics: HfDiagnosticLine[] = [];
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    const isResult = line.startsWith('@hf-result ');
    const isDiagnostic = line.startsWith('@hf-diagnostic ');
    if (!isResult && !isDiagnostic) {
      continue;
    }
    let document: unknown;
    try {
      document = JSON.parse(
        line.slice(isResult ? '@hf-result '.length : '@hf-diagnostic '.length),
      ) as unknown;
    } catch {
      continue;
    }
    if (isResult) {
      const parsed = HfResultLineSchema.safeParse(document);
      if (parsed.success) {
        results.push(parsed.data);
      }
    } else {
      const parsed = HfDiagnosticLineSchema.safeParse(document);
      if (parsed.success) {
        diagnostics.push(parsed.data);
      }
    }
  }
  return { results, diagnostics };
}

/**
 * Resolves the render worker count through `hyperframes/api`
 * worker sizing: an explicit request wins (clamped by the
 * sizing), otherwise the sizing picks from cores, memory, heap,
 * and frame count — the task's "8 workers on 12 cores" preset
 * is what the sizing lands near on that machine.
 *
 * @param totalFrames - Frames being rendered.
 * @param requested - Explicit worker count, when the preset sets one.
 * @returns Worker count to pass as `--workers`.
 * @throws {CutroomError} `CR-E6204` for invalid inputs.
 */
export function resolveLayerWorkers(totalFrames: number, requested?: number): number {
  requireWhole(totalFrames, 'Layer render frame count', 1);
  if (requested !== undefined) {
    requireWhole(requested, 'Layer render worker count', 1);
  }
  // `hyperframes/api` re-exports the sizing types from an
  // `@hyperframes/engine` subpath the ESLint program cannot
  // resolve (tsc can); the returned shape is pinned by tests.
  /* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return -- hyperframes/api sizing types unresolvable by ESLint */
  const sizing = computeWorkerSizing(totalFrames, requested);
  return sizing.workers ?? sizing.effectiveMaxWorkers;
  /* eslint-enable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return */
}

/**
 * One frame range for a worker.
 */
export interface FrameRangePlan {
  /** First frame of the range, inclusive. */
  startFrame: Frame;
  /** First frame after the range, exclusive. */
  endFrame: Frame;
}

/**
 * Splits `[startFrame, endFrame)` into at most `workers`
 * balanced contiguous ranges covering every frame exactly
 * once: the ranges the render's workers (or a caller splitting
 * a long render across invocations) each take. Earlier ranges
 * take the remainder frame, so sizes differ by at most one.
 *
 * @param startFrame - First frame, inclusive.
 * @param endFrame - First frame after the range, exclusive.
 * @param workers - Maximum number of ranges.
 * @returns Balanced ranges in order; empty ranges dropped.
 * @throws {CutroomError} `CR-E6204` for an empty or reversed range.
 */
export function planFrameRanges(
  startFrame: number,
  endFrame: number,
  workers: number,
): FrameRangePlan[] {
  requireWhole(startFrame, 'Frame range start', 0);
  requireWhole(endFrame, 'Frame range end', 0);
  requireWhole(workers, 'Frame range worker count', 1);
  if (endFrame <= startFrame) {
    throw renderFailure(
      INVALID_ARGUMENT_CODE,
      `Frame range must end after it starts; got ${String(startFrame)} to ${String(endFrame)}.`,
      { startFrame, endFrame },
    );
  }
  const total = endFrame - startFrame;
  const count = Math.min(workers, total);
  const base = Math.floor(total / count);
  const remainder = total % count;
  const ranges: FrameRangePlan[] = [];
  let cursor = startFrame;
  for (let index = 0; index < count; index += 1) {
    const size = base + (index < remainder ? 1 : 0);
    ranges.push({
      startFrame: cursor as Frame,
      endFrame: (cursor + size) as Frame,
    });
    cursor += size;
  }
  return ranges;
}

/**
 * Arguments for the pre-render `hyperframes check` of one
 * materialised layer project: JSON envelope, CPU software
 * browser, never a cached verdict (the project was just
 * written by this run).
 *
 * @param projectDir - Materialised layer project folder.
 * @returns CLI arguments after the binary.
 */
export function buildLayerCheckArgs(projectDir: string): string[] {
  return ['check', projectDir, '--json', '--no-browser-gpu', '--no-cache'];
}

/**
 * Options for {@link buildLayerRenderArgs}.
 */
export interface BuildLayerRenderArgsOptions {
  /** Materialised layer project folder. */
  projectDir: string;
  /** Output movie (or spool folder for a PNG sequence). */
  outputPath: string;
  /** Transparent output kind. */
  format: LayerRenderFormat;
  /** Render worker count from {@link resolveLayerWorkers}. */
  workers: number;
  /** Timeline rate; `--fps` takes the rational spelling. */
  rate: Rate;
  /** Frame range to render; absent renders the whole timeline. */
  frameRange?: { startFrame: number; endFrame: number };
  /** HyperFrames extract-cache folder inside the spool. */
  framesCacheDir: string;
  /** Motion blur: `off` disables authored blur; absent keeps it. */
  motionBlur?: 'on' | 'off';
  /** True forces HDR output passthrough. */
  hdr?: boolean;
}

/**
 * Arguments for one layer render: `--strict` always on (lint
 * errors fail the render), CPU software browser, the pinned
 * format (`mov` ProRes 4444 keeps alpha by default; WebM is VP9
 * alpha), and the extract cache pointed into the caller's spool
 * so its bytes count against the spool bound and clean up with
 * it. Frame ranges become exact `--start`/`--end` seconds.
 *
 * @param options - Render shape.
 * @returns CLI arguments after the binary.
 * @throws {CutroomError} `CR-E6204` for an invalid range.
 */
export function buildLayerRenderArgs(options: BuildLayerRenderArgsOptions): string[] {
  requireWhole(options.workers, 'Layer render worker count', 1);
  const format =
    options.format === 'prores4444'
      ? 'mov'
      : options.format === 'webm-alpha'
        ? 'webm'
        : 'png-sequence';
  const args = [
    'render',
    options.projectDir,
    '--output',
    options.outputPath,
    '--format',
    format,
    '--workers',
    String(options.workers),
    '--fps',
    `${String(options.rate.num)}/${String(options.rate.den)}`,
    '--strict',
    '--no-browser-gpu',
    '--frames-cache-dir',
    options.framesCacheDir,
  ];
  if (options.format === 'prores4444') {
    args.push('--prores-profile', '4444');
  }
  if (options.frameRange !== undefined) {
    requireWhole(options.frameRange.startFrame, 'Frame range start', 0);
    requireWhole(options.frameRange.endFrame, 'Frame range end', 0);
    if (options.frameRange.endFrame <= options.frameRange.startFrame) {
      throw renderFailure(
        INVALID_ARGUMENT_CODE,
        `Frame range must end after it starts; got ${String(options.frameRange.startFrame)} to ${String(options.frameRange.endFrame)}.`,
        { frameRange: options.frameRange },
      );
    }
    args.push(
      '--start',
      frameSecondsText(options.frameRange.startFrame, options.rate),
      '--end',
      frameSecondsText(options.frameRange.endFrame, options.rate),
    );
  }
  if (options.motionBlur === 'off') {
    args.push('--page-motion-blur=off');
  }
  if (options.hdr === true) {
    args.push('--hdr');
  }
  return args;
}

/**
 * Options for {@link buildFrontSnapshotArgs}.
 */
export interface BuildFrontSnapshotArgsOptions {
  /** Materialised layer project folder. */
  projectDir: string;
  /** Keyframe times in seconds, as `--at` values. */
  timesSeconds: readonly string[];
  /** Folder the stills land in (inside the spool). */
  outDir: string;
}

/**
 * Arguments for one front-keyframe `snapshot`: stills at exactly
 * the given keyframe times, kept on disk for the hold expansion.
 * Mirrors the flags the golden-still harness uses.
 *
 * @param options - Project, times, and output folder.
 * @returns CLI arguments after the binary.
 */
export function buildFrontSnapshotArgs(options: BuildFrontSnapshotArgsOptions): string[] {
  return [
    'snapshot',
    options.projectDir,
    '--at',
    options.timesSeconds.join(','),
    '--no-end',
    '--keep',
    '-o',
    options.outDir,
    '--no-browser-gpu',
    '--json',
  ];
}

/**
 * Request for capturing exact-time stills of one HyperFrames project
 * through Cutroom's snapshot wrapper.
 */
export interface SnapshotProjectRequest {
  /** Project folder holding `index.html`. */
  projectDir: string;
  /** Exact capture times in seconds. */
  timesSeconds: readonly number[];
  /** Output folder for the stills; created when missing. */
  outDir: string;
  /** HyperFrames runner seam; defaults to {@link createSystemHyperframesRunner}. */
  runner?: HyperframesRunner | undefined;
  /** Wall-clock timeout in milliseconds; defaults to 300000. */
  timeoutMs?: number | undefined;
  /** Memory cap in megabytes; defaults to 4096. */
  memoryMb?: number | undefined;
  /** Cancellation signal. */
  signal?: AbortSignal | undefined;
}

/**
 * Captures stills of one HyperFrames project at exact times through
 * Cutroom's snapshot wrapper: builds the pinned arguments with
 * {@link buildFrontSnapshotArgs}, runs the pinned CLI with telemetry
 * off on the injected runner (default: the capped system runner), and
 * returns each still keyed by `at-<time>s.png`. Parity and QA tests use
 * this wrapper so still capture never bypasses Cutroom's snapshot
 * contract.
 *
 * @param request - Project, times, output folder, and runner options.
 * @returns Rendered still paths keyed by `at-<time>s.png`.
 * @throws {CutroomError} `CR-E6201` when the snapshot run fails or a still is missing.
 */
export async function snapshotProjectStills(
  request: SnapshotProjectRequest,
): Promise<Map<string, string>> {
  const runner = request.runner ?? createSystemHyperframesRunner();
  await mkdir(request.outDir, { recursive: true });
  const outcome = await runner(
    hyperframesBinPath(),
    buildFrontSnapshotArgs({
      projectDir: request.projectDir,
      timesSeconds: request.timesSeconds.map((value) => String(value)),
      outDir: request.outDir,
    }),
    {
      cwd: dirname(request.projectDir),
      env: hyperframesChildEnv(),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
      timeoutMs: request.timeoutMs ?? SNAPSHOT_WRAPPER_TIMEOUT_MS,
      memoryMb: request.memoryMb ?? SNAPSHOT_WRAPPER_MEMORY_MB,
    },
  );
  if (outcome.exitCode !== 0) {
    const diagnostics = parseHfLines(outcome.stdout).diagnostics;
    throw renderFailure(
      RENDER_FAILED_CODE,
      `HyperFrames snapshot failed for ${request.projectDir}: ${outcomeDetail(outcome, diagnostics)}`,
      {
        projectDir: request.projectDir,
        exitCode: outcome.exitCode,
        timedOut: outcome.timedOut,
        memoryExceeded: outcome.memoryExceeded,
        stderrTail: [...outcome.stderrTail],
      },
    );
  }
  const entries = await readdir(request.outDir);
  const pngFiles = entries.filter((name) => name.endsWith('.png')).sort();
  const stills = new Map<string, string>();
  for (const [index, time] of request.timesSeconds.entries()) {
    const key = `at-${String(time)}s.png`;
    if (entries.includes(key)) {
      stills.set(key, join(request.outDir, key));
      continue;
    }
    // `snapshot` names files at-<seconds>s.png; a time written with
    // extra zeros is normalised, so fall back to the captured list.
    const fallback = pngFiles[index];
    if (fallback === undefined) {
      throw renderFailure(
        RENDER_FAILED_CODE,
        `HyperFrames snapshot did not write a still for time ${String(time)} in ${request.outDir}.`,
        { projectDir: request.projectDir, time },
      );
    }
    stills.set(key, join(request.outDir, fallback));
  }
  return stills;
}

/**
 * Options for {@link buildFrontEncodeArgs}.
 */
export interface BuildFrontEncodeArgsOptions {
  /** Spool frames folder holding `frame-%06d.png`. */
  framesDir: string;
  /** Encoded layer movie path. */
  outputPath: string;
  /** Transparent output kind the held sequence encodes to. */
  format: LayerRenderFormat;
  /** Timeline rate the frames were held at. */
  rate: Rate;
  /** First held frame number; the sequence starts there. */
  startFrame?: number;
}

/**
 * Arguments encoding the expanded front hold sequence (one PNG
 * per timeline frame in the spool) into the transparent layer
 * movie: ProRes 4444 with alpha, or VP9 WebM with alpha.
 *
 * @param options - Frames folder, output, format, and rate.
 * @returns ffmpeg arguments.
 */
export function buildFrontEncodeArgs(options: BuildFrontEncodeArgsOptions): string[] {
  const inputPattern = join(options.framesDir, 'frame-%06d.png');
  const args = ['-y', '-framerate', `${String(options.rate.num)}/${String(options.rate.den)}`];
  // Held frames are named by absolute frame, so a ranged render
  // tells the image2 demuxer where its sequence starts.
  if (options.startFrame !== undefined && options.startFrame > 0) {
    args.push('-start_number', String(options.startFrame));
  }
  args.push('-i', inputPattern);
  if (options.format === 'webm-alpha') {
    args.push('-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-b:v', '0', '-crf', '18', '-an');
  } else {
    args.push('-c:v', 'prores_ks', '-profile:v', '4444', '-pix_fmt', 'yuva444p10le', '-an');
  }
  args.push(options.outputPath);
  return args;
}

/**
 * One front snapshot still file name as the CLI writes it:
 * `at-<seconds>s.png`, seconds as the `--at` text we sent.
 *
 * @param fileName - Stills folder entry name.
 * @param rate - Timeline rate the seconds were computed at.
 * @returns The frame the still was captured at, or null.
 */
function snapshotFrameOf(fileName: string, rate: Rate): number | null {
  const match = /^at-([0-9.]+)s\.png$/u.exec(fileName);
  if (match?.[1] === undefined) {
    return null;
  }
  const seconds = Number.parseFloat(match[1]);
  if (!Number.isFinite(seconds)) {
    return null;
  }
  // The name carries the decimal we sent, so rounding back at
  // the rate lands on the exact keyframe it was captured for.
  return Math.round((seconds * rate.num) / rate.den);
}

/**
 * Request for {@link renderLayer}.
 */
export interface LayerRenderRequest {
  /** Materialised layer project folder to render. */
  projectDir: string;
  /** Graphics layer being rendered. */
  layer: Layer;
  /** Output movie path (or spool-relative folder for PNG). */
  outputPath: string;
  /** Bounded spool folder for frames and caches. */
  spoolDir: string;
  /** Total timeline frames the composition holds. */
  totalFrames: number;
  /** Timeline rate. */
  rate: Rate;
  /** Transparent output kind; defaults to ProRes 4444. */
  format?: LayerRenderFormat;
  /** Explicit worker count; absent sizes via hyperframes/api. */
  workers?: number;
  /** Frame range to render; absent renders everything. */
  frameRange?: { startFrame: number; endFrame: number };
  /** Front keyframes to render instead of every frame. */
  frontKeyframes?: readonly number[];
  /** Motion blur: `off` disables; absent keeps authored. */
  motionBlur?: 'on' | 'off';
  /** True forces HDR passthrough. */
  hdr?: boolean;
  /** Byte cap for the spool; defaults to {@link SPOOL_MAX_BYTES}. */
  spoolMaxBytes?: number;
  /** HyperFrames runner seam (tests fake it). */
  runner: HyperframesRunner;
  /** Cancellation signal. */
  signal?: AbortSignal;
  /** Per-invocation wall-clock timeout in milliseconds. */
  timeoutMs?: number;
  /** Memory cap per HyperFrames invocation in megabytes. */
  memoryMb?: number;
}

/**
 * Outcome of {@link renderLayer}: the run record a caller stamps
 * onto its asset and logs.
 */
export interface LayerRenderResult {
  /** Output movie path (or PNG folder for `png-sequence`). */
  outputPath: string;
  /** Layer that rendered. */
  layer: Layer;
  /** Output kind rendered. */
  format: LayerRenderFormat;
  /** Workers the render ran with. */
  workers: number;
  /** Frames in the finished output. */
  framesRendered: number;
  /** Keyframes rendered for the front path, when taken. */
  keyframeCount?: number;
  /** Spool folder the frames passed through. */
  spoolDir: string;
  /** Spool high-water bytes (the task bound is 2 GB). */
  spoolPeakBytes: number;
  /** Cleanup report for this layer's caches. */
  cleanup: CleanupReport;
  /** `@hf-result` machine records from the render. */
  hfResults: HfResultLine[];
  /** `@hf-diagnostic` records (empty on success). */
  hfDiagnostics: HfDiagnosticLine[];
}

/**
 * Failure detail text from one child outcome: its diagnostic
 * code when present, else the stderr tail's last line.
 *
 * @param outcome - Child outcome.
 * @param diagnostics - Parsed diagnostic records.
 * @returns One-line detail for the finding message.
 */
function outcomeDetail(
  outcome: HyperframesRunOutcome,
  diagnostics: readonly HfDiagnosticLine[],
): string {
  const code = diagnostics[diagnostics.length - 1]?.code;
  if (code !== undefined) {
    return `HyperFrames reported ${code}.`;
  }
  const lastLine = outcome.stderrTail[outcome.stderrTail.length - 1];
  if (lastLine !== undefined && lastLine !== '') {
    return lastLine;
  }
  if (outcome.timedOut) {
    return 'HyperFrames timed out.';
  }
  if (outcome.memoryExceeded) {
    return 'HyperFrames exceeded its memory cap.';
  }
  return 'HyperFrames produced no diagnostic.';
}

/**
 * Bounded tail lines of captured stdout (at most 20 lines, each
 * sliced to 1000 characters): a check report rides on stdout, so
 * its tail is the failure detail a finding must carry, but an
 * unbounded copy would bloat every error record.
 *
 * @param stdout - Captured child stdout.
 * @returns The last stdout lines, oldest first.
 */
function boundedStdoutTail(stdout: string): string[] {
  const lines = stdout
    .split('\n')
    .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line).slice(0, 1000));
  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines.slice(-20);
}

/**
 * Extracts issue messages from a `hyperframes check --json`
 * report on stdout: the envelope groups findings by pass, with
 * each section (and a top-level list) carrying `message` fields.
 * Bounded to 20 messages of 500 characters, because the result
 * rides in a finding record. Non-JSON stdout yields no issues
 * and the caller falls back to the stdout tail.
 *
 * @param stdout - Captured check stdout.
 * @returns Issue messages in report order.
 */
function checkIssueMessages(stdout: string): string[] {
  const trimmed = stdout.trim();
  const jsonStart = trimmed.indexOf('{');
  const jsonEnd = trimmed.lastIndexOf('}');
  if (jsonStart === -1 || jsonEnd <= jsonStart) {
    return [];
  }
  let report: unknown;
  try {
    report = JSON.parse(trimmed.slice(jsonStart, jsonEnd + 1)) as unknown;
  } catch {
    return [];
  }
  if (typeof report !== 'object' || report === null || Array.isArray(report)) {
    return [];
  }
  const messages: string[] = [];
  /**
   * Collects the `message` of each finding entry, when present.
   *
   * @param entries - Finding entries of one section.
   */
  const collect = (entries: readonly unknown[]): void => {
    for (const entry of entries) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        continue;
      }
      const message = (entry as Record<string, unknown>).message;
      if (typeof message === 'string' && message !== '') {
        messages.push(message.slice(0, 500));
      }
    }
  };
  const record = report as Record<string, unknown>;
  if (Array.isArray(record.findings)) {
    collect(record.findings);
  }
  for (const section of Object.values(record)) {
    if (
      typeof section === 'object' &&
      section !== null &&
      !Array.isArray(section) &&
      Array.isArray((section as Record<string, unknown>).findings)
    ) {
      collect((section as Record<string, unknown>).findings as readonly unknown[]);
    }
  }
  return messages.slice(0, 20);
}

/**
 * Runs `hyperframes check` on the project; any failure stops
 * the render before it starts (task P5.09: check runs on every
 * generated layer composition before it renders).
 *
 * @param request - Render request.
 * @param executable - Pinned CLI path.
 * @param cwd - Working folder for the child.
 * @param env - Child environment.
 */
async function checkLayerProject(
  request: LayerRenderRequest,
  executable: string,
  cwd: string,
  env: Record<string, string>,
): Promise<void> {
  const outcome = await request.runner(executable, buildLayerCheckArgs(request.projectDir), {
    cwd,
    env,
    ...(request.signal === undefined ? {} : { signal: request.signal }),
    timeoutMs: request.timeoutMs ?? 600_000,
    memoryMb: request.memoryMb ?? 2048,
  });
  if (outcome.exitCode !== 0) {
    const parsed = parseHfLines(outcome.stdout);
    // Check reports on stdout (the JSON envelope), not stderr:
    // surface its issues and a bounded stdout tail, or the
    // finding degrades to "no diagnostic" and loses the lint.
    const checkIssues = checkIssueMessages(outcome.stdout);
    const stdoutTail = boundedStdoutTail(outcome.stdout);
    const detail =
      checkIssues[0] ??
      stdoutTail[stdoutTail.length - 1] ??
      outcomeDetail(outcome, parsed.diagnostics);
    throw renderFailure(
      CHECK_FAILED_CODE,
      `HyperFrames check failed for the ${request.layer} layer before rendering: ${detail}`,
      {
        layer: request.layer,
        projectDir: request.projectDir,
        exitCode: outcome.exitCode,
        timedOut: outcome.timedOut,
        memoryExceeded: outcome.memoryExceeded,
        checkIssues,
        stdoutTail,
        stderrTail: [...outcome.stderrTail],
      },
    );
  }
}

/**
 * Renders only the front keyframes and holds them: captures one
 * still per keyframe through `snapshot`, expands the holds into
 * the bounded spool (one PNG per range frame), and encodes the
 * held sequence to the transparent layer movie. Returns the
 * spool so the caller reads its peak before cleanup.
 *
 * @param request - Render request.
 * @param executable - Pinned CLI path.
 * @param env - Child environment.
 * @param range - Absolute frame range being rendered.
 * @param keyframes - Absolute keyframe frames to capture: those
 *   inside the range plus the governing keyframe at or before its
 *   start, whose hold the range opens inside.
 * @returns The spool the held frames passed through.
 */
async function renderFrontKeyframes(
  request: LayerRenderRequest,
  executable: string,
  env: Record<string, string>,
  range: { startFrame: number; endFrame: number },
  keyframes: readonly number[],
): Promise<BoundedSpool> {
  const { rate } = request;
  const spoolMaxBytes = request.spoolMaxBytes ?? SPOOL_MAX_BYTES;
  const stillsDir = join(request.spoolDir, 'stills');
  await mkdir(stillsDir, { recursive: true });
  // Capture in chunks so a long caption track never builds one
  // argv past the operating-system argument limit.
  for (let offset = 0; offset < keyframes.length; offset += SNAPSHOT_TIMES_PER_CALL) {
    const chunk = keyframes.slice(offset, offset + SNAPSHOT_TIMES_PER_CALL);
    const outcome = await request.runner(
      executable,
      buildFrontSnapshotArgs({
        projectDir: request.projectDir,
        timesSeconds: chunk.map((frame) => frameSecondsText(frame, rate)),
        outDir: stillsDir,
      }),
      {
        cwd: request.projectDir,
        env,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
        timeoutMs: request.timeoutMs ?? 600_000,
        memoryMb: request.memoryMb ?? 2048,
      },
    );
    if (outcome.exitCode !== 0) {
      const parsed = parseHfLines(outcome.stdout);
      throw renderFailure(
        RENDER_FAILED_CODE,
        `HyperFrames snapshot failed for the front layer keyframes: ${outcomeDetail(outcome, parsed.diagnostics)}`,
        {
          layer: request.layer,
          stage: 'front-keyframes',
          exitCode: outcome.exitCode,
          stderrTail: [...outcome.stderrTail],
        },
      );
    }
    // The stills stay on disk while the held frames expand below
    // them, so they count against the same spool cap: refuse
    // here, per chunk, before the pile passes the bound.
    const stillsBytes = await measureDirectoryBytes(stillsDir, request.signal);
    if (stillsBytes > spoolMaxBytes) {
      throw spoolExceededFailure(
        request.layer,
        request.spoolDir,
        stillsBytes,
        spoolMaxBytes,
        'front-keyframes',
      );
    }
  }
  // Held frames share the cap with the stills held beside them:
  // the spool refuses pushes past what the stills leave room for.
  const capturedStillsBytes = await measureDirectoryBytes(stillsDir, request.signal);
  if (capturedStillsBytes >= spoolMaxBytes) {
    throw spoolExceededFailure(
      request.layer,
      request.spoolDir,
      capturedStillsBytes,
      spoolMaxBytes,
      'front-keyframes',
    );
  }
  const spool = new BoundedSpool(request.spoolDir, spoolMaxBytes - capturedStillsBytes);
  const stillByFrame = new Map<number, string>();
  for (const entry of await readdir(stillsDir)) {
    const frame = snapshotFrameOf(entry, rate);
    if (frame !== null) {
      stillByFrame.set(frame, join(stillsDir, entry));
    }
  }
  const runs = holdRunsForKeyframes(keyframes, range.endFrame).filter(
    (run) => run.endFrame > range.startFrame,
  );
  for (const run of runs) {
    const stillPath = stillByFrame.get(run.keyframeFrame);
    if (stillPath === undefined) {
      throw renderFailure(
        RENDER_FAILED_CODE,
        `HyperFrames snapshot did not capture front keyframe ${String(run.keyframeFrame)}.`,
        { layer: request.layer, stage: 'front-keyframes', keyframeFrame: run.keyframeFrame },
      );
    }
    const still = await readFile(stillPath);
    for (let frame = Math.max(run.startFrame, range.startFrame); frame < run.endFrame; frame += 1) {
      await spool.push(`frames/frame-${String(frame).padStart(6, '0')}.png`, still);
    }
  }
  if (request.format === undefined || request.format !== 'png-sequence') {
    const framesDir = join(request.spoolDir, 'frames');
    await runMediaProcess(
      'ffmpeg',
      buildFrontEncodeArgs({
        framesDir,
        outputPath: request.outputPath,
        format: request.format ?? 'prores4444',
        rate,
        startFrame: range.startFrame,
      }),
      {
        memoryMb: request.memoryMb ?? 2048,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      },
    );
  }
  return spool;
}

/**
 * Poll interval for the ordinary-render spool watch, in
 * milliseconds: short enough to stop a runaway extract cache
 * near the cap, long enough that measuring stays cheap.
 */
const SPOOL_POLL_MS = 50;

/**
 * Options for {@link runRenderWithSpoolBound}.
 */
interface SpoolBoundRunOptions {
  /** Render request (layer, signal, runner seam). */
  request: LayerRenderRequest;
  /** Pinned CLI path. */
  executable: string;
  /** CLI arguments after the binary. */
  args: readonly string[];
  /** Working folder for the child. */
  cwd: string;
  /** Child environment. */
  env: Record<string, string>;
  /** Per-invocation wall-clock timeout in milliseconds. */
  timeoutMs: number;
  /** Memory cap per invocation in megabytes. */
  memoryMb: number;
  /** Spool folder measured while the child runs. */
  spoolDir: string;
  /** Byte cap refusing a spool past it. */
  maxBytes: number;
  /**
   * Receives every spool measurement so the caller keeps the
   * high-water mark (poll readings and the final measure).
   */
  noteSpoolBytes: (bytes: number) => void;
}

/**
 * Runs one ordinary render invocation while its spool stays
 * inside the byte cap: polls the spool folder during the run
 * and aborts the child past the cap, then measures once more
 * after the run (a fast runner can finish between polls). Past
 * the cap it throws `CR-E6203` instead of returning the outcome,
 * because a spool pile over the bound is the failure the caller
 * must see, whichever way the child then exits. The caller's
 * own abort signal forwards onto the child unchanged.
 *
 * @param options - Invocation and spool bound.
 * @returns The child outcome, when the spool stayed inside.
 * @throws {CutroomError} `CR-E6203` past the spool cap.
 */
async function runRenderWithSpoolBound(
  options: SpoolBoundRunOptions,
): Promise<HyperframesRunOutcome> {
  const { request } = options;
  const controller = new AbortController();
  /**
   * Forwards the caller's abort reason onto the child signal.
   */
  const forwardAbort = (): void => {
    controller.abort(request.signal?.reason);
  };
  if (request.signal !== undefined) {
    if (request.signal.aborted) {
      controller.abort(request.signal.reason);
    } else {
      request.signal.addEventListener('abort', forwardAbort, { once: true });
    }
  }
  let exceededBytes: number | null = null;
  /**
   * Reads the poll-recorded overflow bytes, when a poll aborted
   * the child. A function call so the post-run read sees the
   * closure-written value, not the initial null.
   *
   * @returns Overflow bytes from a poll, or null.
   */
  const readExceededBytes = (): number | null => exceededBytes;
  let measuring = false;
  const poll = (): void => {
    if (measuring || exceededBytes !== null) {
      return;
    }
    measuring = true;
    measureDirectoryBytes(options.spoolDir)
      .then((bytes) => {
        options.noteSpoolBytes(bytes);
        if (bytes > options.maxBytes) {
          exceededBytes = bytes;
          controller.abort(
            new Error(
              `Render spool limit exceeded: holding ${String(bytes)} bytes over the ${String(options.maxBytes)} byte cap.`,
            ),
          );
        }
      })
      .catch(() => {
        // A measure racing the child's own writes or the caller
        // abort reads as no reading; the next poll retries.
      })
      .finally(() => {
        measuring = false;
      });
  };
  const timer = setInterval(poll, SPOOL_POLL_MS);
  try {
    const outcome = await request.runner(options.executable, options.args, {
      cwd: options.cwd,
      env: options.env,
      signal: controller.signal,
      timeoutMs: options.timeoutMs,
      memoryMb: options.memoryMb,
    });
    const finalBytes = await measureDirectoryBytes(options.spoolDir).catch(
      () => readExceededBytes() ?? 0,
    );
    options.noteSpoolBytes(finalBytes);
    const observedExceeded =
      readExceededBytes() ?? (finalBytes > options.maxBytes ? finalBytes : null);
    if (observedExceeded !== null) {
      throw spoolExceededFailure(
        request.layer,
        options.spoolDir,
        observedExceeded,
        options.maxBytes,
        'render',
      );
    }
    return outcome;
  } finally {
    clearInterval(timer);
    request.signal?.removeEventListener('abort', forwardAbort);
  }
}

/**
 * Verifies a PNG-sequence output folder holds exactly the
 * expected PNG frames, throwing the registered frame-count code
 * on any mismatch (a render that disagrees must never stamp an
 * asset, and a sequence is counted, never assumed complete).
 *
 * @param request - Render request.
 * @param framesDir - Folder holding the output PNGs.
 * @param expectedFrames - Frames the range holds.
 * @returns The counted PNG frames.
 */
async function assertPngFrameCount(
  request: LayerRenderRequest,
  framesDir: string,
  expectedFrames: number,
): Promise<number> {
  let actualFrames = 0;
  try {
    const entries = await readdir(framesDir);
    actualFrames = entries.filter((entry) => /\.png$/iu.test(entry)).length;
  } catch {
    actualFrames = 0;
  }
  if (actualFrames !== expectedFrames) {
    throw renderFailure(
      FRAME_COUNT_CODE,
      `Rendered ${request.layer} layer PNG frame count mismatch: expected ${String(expectedFrames)} frames, got ${String(actualFrames)}.`,
      {
        layer: request.layer,
        outputPath: framesDir,
        expectedFrameCount: expectedFrames,
        actualFrameCount: actualFrames,
      },
    );
  }
  return actualFrames;
}

/**
 * Verifies one finished movie holds the expected frames and
 * codec shape, throwing the registered frame-count code on any
 * mismatch (a render that disagrees must never stamp an asset).
 *
 * @param request - Render request.
 * @param expectedFrames - Frames the range holds.
 */
async function assertLayerOutput(
  request: LayerRenderRequest,
  expectedFrames: number,
): Promise<number> {
  const probe = await probeMedia(request.outputPath, {
    ...(request.signal === undefined ? {} : { signal: request.signal }),
  });
  const actualFrames = Number(probe.durationFrames);
  if (probe.video === null || actualFrames !== expectedFrames) {
    throw renderFailure(
      FRAME_COUNT_CODE,
      `Rendered ${request.layer} layer frame count mismatch: expected ${String(expectedFrames)} frames, got ${String(actualFrames)}.`,
      {
        layer: request.layer,
        outputPath: request.outputPath,
        expectedFrameCount: expectedFrames,
        actualFrameCount: actualFrames,
      },
    );
  }
  return actualFrames;
}

/**
 * Checks and renders one layer end to end (task P5.09): the
 * pre-render check, the strict CPU render across the sized
 * workers, the front-keyframe optimisation when keyframes are
 * supplied and save real frames, spool accounting against the
 * 2 GB bound, output verification, and per-layer cache cleanup
 * (which runs on failure too, and reports rather than throws).
 *
 * @param request - Render request with its runner seam.
 * @returns The run record (output, workers, spool peak, cleanup,
 *   and parsed `@hf-` lines).
 * @throws {CutroomError} `CR-E6202` check failure; `CR-E6201`
 *   render failure; `CR-E6203` spool overflow; `CR-E6204`
 *   invalid argument; `CR-E3101` output frame mismatch.
 */
export async function renderLayer(request: LayerRenderRequest): Promise<LayerRenderResult> {
  requireWhole(request.totalFrames, 'Layer render frame count', 1);
  const range = request.frameRange ?? { startFrame: 0, endFrame: request.totalFrames };
  requireWhole(range.startFrame, 'Frame range start', 0);
  requireWhole(range.endFrame, 'Frame range end', 0);
  if (range.endFrame <= range.startFrame || range.endFrame > request.totalFrames) {
    throw renderFailure(
      INVALID_ARGUMENT_CODE,
      `Frame range ${String(range.startFrame)} to ${String(range.endFrame)} lies outside the ${String(request.totalFrames)} frame timeline.`,
      { frameRange: range, totalFrames: request.totalFrames },
    );
  }
  const expectedFrames = range.endFrame - range.startFrame;
  const format = request.format ?? 'prores4444';
  const workers = resolveLayerWorkers(expectedFrames, request.workers);
  const executable = hyperframesBinPath();
  const env = hyperframesChildEnv();
  const cwd = dirname(request.projectDir);
  const cacheDirs = renderCacheDirs({ spoolDir: request.spoolDir, projectDir: request.projectDir });
  let spoolPeakBytes = 0;
  let framesRendered = 0;
  let keyframeCount: number | undefined;
  let hfResults: HfResultLine[] = [];
  let hfDiagnostics: HfDiagnosticLine[] = [];
  // Cleanup report bridge: the finally pass below fills this
  // local (never module state, so parallel renders cannot race).
  let cleanupReport: CleanupReport = { results: [], totalBytesBefore: 0, totalRemovedBytes: 0 };
  try {
    await checkLayerProject(request, executable, cwd, env);
    // A range that starts mid-hold is the normal case: the frames
    // before the first in-range keyframe display the governing
    // keyframe at or before the range start, so that keyframe is
    // captured too (outside the range) and its hold run clipped
    // to the range, instead of dropping those frames entirely.
    const sortedFrontKeyframes =
      request.layer === 'front' && request.frontKeyframes !== undefined
        ? [...request.frontKeyframes].sort((left, right) => left - right)
        : undefined;
    let governingKeyframe: number | undefined;
    if (sortedFrontKeyframes !== undefined) {
      for (const frame of sortedFrontKeyframes) {
        if (frame < range.startFrame) {
          governingKeyframe = frame;
        }
      }
    }
    const frontKeyframes =
      sortedFrontKeyframes === undefined
        ? undefined
        : [
            ...(governingKeyframe === undefined ? [] : [governingKeyframe]),
            ...sortedFrontKeyframes.filter(
              (frame) => frame >= range.startFrame && frame < range.endFrame,
            ),
          ];
    // The front path reproduces a frame only from a keyframe at
    // or before it, so it may run solely when the first captured
    // keyframe sits at or before the range start (the governing
    // keyframe, or one exactly at the start): otherwise the
    // frames before the first keyframe would drop silently, and
    // the ordinary render below covers them instead.
    if (
      frontKeyframes !== undefined &&
      frontKeyframes.length > 0 &&
      (frontKeyframes[0] ?? Number.POSITIVE_INFINITY) <= range.startFrame &&
      frontKeyframes.length * 2 < expectedFrames
    ) {
      keyframeCount = frontKeyframes.length;
      const spool = await renderFrontKeyframes(request, executable, env, range, frontKeyframes);
      // The captured stills are held beside the expanded frames
      // for the whole expansion, so the peak counts both piles.
      spoolPeakBytes =
        spool.peakBytes +
        (await measureDirectoryBytes(join(request.spoolDir, 'stills'), request.signal));
      if (format !== 'png-sequence') {
        framesRendered = await assertLayerOutput(request, expectedFrames);
        await spool.clear();
      } else {
        // For a PNG sequence the spool frames are the output:
        // count them, then leave them in place for the caller.
        framesRendered = await assertPngFrameCount(
          request,
          join(request.spoolDir, 'frames'),
          expectedFrames,
        );
      }
    } else if (format === 'png-sequence') {
      const framesCacheDir = join(request.spoolDir, 'hf-extract-cache');
      await mkdir(framesCacheDir, { recursive: true });
      const outcome = await runRenderWithSpoolBound({
        request,
        executable,
        args: buildLayerRenderArgs({
          projectDir: request.projectDir,
          outputPath: request.outputPath,
          format,
          workers,
          rate: request.rate,
          ...(range.startFrame === 0 && range.endFrame === request.totalFrames
            ? {}
            : { frameRange: range }),
          framesCacheDir,
          ...(request.motionBlur === undefined ? {} : { motionBlur: request.motionBlur }),
          ...(request.hdr === undefined ? {} : { hdr: request.hdr }),
        }),
        cwd,
        env,
        timeoutMs: request.timeoutMs ?? 3_600_000,
        memoryMb: request.memoryMb ?? 2048,
        spoolDir: request.spoolDir,
        maxBytes: request.spoolMaxBytes ?? SPOOL_MAX_BYTES,
        noteSpoolBytes: (bytes) => {
          spoolPeakBytes = Math.max(spoolPeakBytes, bytes);
        },
      });
      const parsed = parseHfLines(outcome.stdout);
      hfResults = parsed.results;
      hfDiagnostics = parsed.diagnostics;
      if (outcome.exitCode !== 0) {
        throw renderFailure(
          RENDER_FAILED_CODE,
          `HyperFrames render failed for the ${request.layer} layer: ${outcomeDetail(outcome, parsed.diagnostics)}`,
          {
            layer: request.layer,
            exitCode: outcome.exitCode,
            diagnosticCode: parsed.diagnostics[parsed.diagnostics.length - 1]?.code ?? null,
            stderrTail: [...outcome.stderrTail],
          },
        );
      }
      framesRendered = await assertPngFrameCount(request, request.outputPath, expectedFrames);
    } else {
      const framesCacheDir = join(request.spoolDir, 'hf-extract-cache');
      await mkdir(framesCacheDir, { recursive: true });
      const outcome = await runRenderWithSpoolBound({
        request,
        executable,
        args: buildLayerRenderArgs({
          projectDir: request.projectDir,
          outputPath: request.outputPath,
          format,
          workers,
          rate: request.rate,
          ...(range.startFrame === 0 && range.endFrame === request.totalFrames
            ? {}
            : { frameRange: range }),
          framesCacheDir,
          ...(request.motionBlur === undefined ? {} : { motionBlur: request.motionBlur }),
          ...(request.hdr === undefined ? {} : { hdr: request.hdr }),
        }),
        cwd,
        env,
        timeoutMs: request.timeoutMs ?? 3_600_000,
        memoryMb: request.memoryMb ?? 2048,
        spoolDir: request.spoolDir,
        maxBytes: request.spoolMaxBytes ?? SPOOL_MAX_BYTES,
        noteSpoolBytes: (bytes) => {
          spoolPeakBytes = Math.max(spoolPeakBytes, bytes);
        },
      });
      const parsed = parseHfLines(outcome.stdout);
      hfResults = parsed.results;
      hfDiagnostics = parsed.diagnostics;
      if (outcome.exitCode !== 0) {
        throw renderFailure(
          RENDER_FAILED_CODE,
          `HyperFrames render failed for the ${request.layer} layer: ${outcomeDetail(outcome, parsed.diagnostics)}`,
          {
            layer: request.layer,
            exitCode: outcome.exitCode,
            diagnosticCode: parsed.diagnostics[parsed.diagnostics.length - 1]?.code ?? null,
            stderrTail: [...outcome.stderrTail],
          },
        );
      }
      framesRendered = await assertLayerOutput(request, expectedFrames);
    }
  } finally {
    // Per-layer cache cleanup is part of the render contract
    // (task P5.09 part c): it runs on failure too, and its
    // report travels with the result instead of masking the
    // render outcome. The caller turns failures into warnings.
    cleanupReport = await cleanupDirectories(cacheDirs, request.signal).catch(
      () => ({ results: [], totalBytesBefore: 0, totalRemovedBytes: 0 }) satisfies CleanupReport,
    );
  }
  const cleanup = cleanupReport;
  return {
    outputPath: request.outputPath,
    layer: request.layer,
    format,
    workers,
    framesRendered,
    ...(keyframeCount === undefined ? {} : { keyframeCount }),
    spoolDir: request.spoolDir,
    spoolPeakBytes,
    cleanup,
    hfResults,
    hfDiagnostics,
  };
}
