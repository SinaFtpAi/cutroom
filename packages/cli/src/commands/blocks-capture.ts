import { spawn } from 'node:child_process';

import {
  buildCappedCommand,
  detectMemoryCapKind,
  hyperframesTelemetryEnv,
  isOutOfMemoryOutcome,
} from '@cutwright/media';
import type { MemoryCapProbes } from '@cutwright/media';

import type { CommandContext } from '../render.js';

/** Milliseconds one `hyperframes lint` file may take before it counts failed. */
export const HYPERFRAMES_LINT_TIMEOUT_MS = 120_000;
/** Milliseconds one `hyperframes add` may take (it uses the network). */
export const HYPERFRAMES_ADD_TIMEOUT_MS = 180_000;
/**
 * Milliseconds one `hyperframes catalog` search may take. The words
 * tier answers offline from the cached manifest in well under a
 * second; the allowance covers the on-device tier's one-time model
 * download when the user opts in.
 */
export const HYPERFRAMES_CATALOG_TIMEOUT_MS = 600_000;
/** Milliseconds one `hyperframes check` project run may take (it opens a browser session). */
export const HYPERFRAMES_CHECK_TIMEOUT_MS = 300_000;
/** Milliseconds one `hyperframes snapshot` dev capture may take. */
export const HYPERFRAMES_SNAPSHOT_TIMEOUT_MS = 300_000;
/** Milliseconds one `hyperframes keyframes` dev listing may take. */
export const HYPERFRAMES_KEYFRAMES_TIMEOUT_MS = 180_000;
/** Milliseconds one background `hyperframes preview` start may take. */
export const HYPERFRAMES_PREVIEW_TIMEOUT_MS = 120_000;
/**
 * Memory cap in megabytes for every HyperFrames child (lint and
 * add): without it the child and its descendants can exhaust machine
 * memory long before the wall-clock timeout fires (finding 9). The
 * cap is applied through the media package's capped command builder
 * (systemd-run scope when available, else prlimit).
 */
export const HYPERFRAMES_MEMORY_MB = 2048;
/** Milliseconds between SIGTERM and SIGKILL once a HyperFrames child is stopped. */
const CHILD_KILL_GRACE_MS = 5_000;
/** Stdout bytes kept from a HyperFrames child; the rest is drained, not buffered. */
const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
/** Stderr lines kept for failure details, matching the media spawn helper. */
const STDERR_TAIL_LINES = 200;
/**
 * Characters of one unfinished stderr line kept in memory. A child that
 * writes a huge line with no newline must not grow this process while
 * the tail above is drained line by line.
 */
const MAX_STDERR_BUFFER_CHARS = 64 * 1024;

/**
 * Per-process timeout overrides for the HyperFrames wrappers. Tests
 * inject a short timeout for a hanging fake `pnpm`; production callers
 * omit it and get the module defaults above.
 */
export interface HyperframesRunnerOptions {
  /** Milliseconds one HyperFrames child may run before it is stopped. */
  timeoutMs?: number;
  /**
   * Memory cap in megabytes for the HyperFrames child and its
   * descendants; defaults to {@link HYPERFRAMES_MEMORY_MB}. Tests
   * pass a tiny cap to prove the capped runner is used.
   */
  memoryMb?: number;
  /**
   * Memory-cap mechanism probes forwarded to the media detector;
   * tests force `prlimit` so the wrapping is observable offline.
   */
  memoryCapProbes?: MemoryCapProbes;
}
/**
 * Merges the host environment with the command environment for a
 * HyperFrames child, dropping unset names so no `undefined` reaches
 * the spawn environment. The child inherits PATH and the user's
 * locale; Cutwright secrets are never added here.
 *
 * @param context - Run context carrying the command environment.
 * @returns The child environment.
 */
function childEnv(context: CommandContext): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [name, value] of Object.entries({ ...process.env, ...context.env })) {
    if (typeof value === 'string') {
      merged[name] = value;
    }
  }
  return merged;
}

/**
 * Child environment for every HyperFrames wrapper (lint, add, catalog,
 * check, dev): telemetry always off through the shared media helper
 * (constitution C15), whatever the inherited environment says.
 *
 * @param context - Run context carrying the command environment.
 * @returns The child environment with both telemetry switches forced on.
 */
export function hyperframesChildEnv(context: CommandContext): Record<string, string> {
  return hyperframesTelemetryEnv(childEnv(context));
}
/**
 * What one captured HyperFrames child produced. Stdout is kept even
 * on failure because `hyperframes lint --json` reports its findings
 * there while exiting non-zero, which is exactly why this helper
 * spawns directly instead of using the media runner (whose failures
 * keep only the stderr tail).
 */
export interface CapturedChild {
  /** Exit code, or null when the child died by signal or never ran. */
  exitCode: number | null;
  /** Captured stdout, capped at {@link MAX_STDOUT_BYTES}. */
  stdout: string;
  /** Last stderr lines, oldest first. */
  stderrTail: readonly string[];
  /** Why the child could not run (spawn error, timeout, abort, or cap). */
  failureDetail?: string;
  /** True when the child was stopped by the wall-clock timeout. */
  timedOut: boolean;
  /** True when the child died of its memory cap (typed CR-E9101). */
  memoryExceeded: boolean;
}

/**
 * Runs one command to completion capturing stdout, with a wall-clock
 * timeout and the run signal: on either, the child gets SIGTERM, then
 * SIGKILL after the grace period, so a hung HyperFrames child can
 * never hang `blocks lint` or `blocks add`. Every spawn through
 * `pnpm exec hyperframes` is capped the same way: the child leads its
 * own process group so timeouts signal the whole tree (pnpm and the
 * HyperFrames grandchild included), stdout is capped at
 * {@link MAX_STDOUT_BYTES} with the rest drained, and stderr keeps
 * only its last {@link STDERR_TAIL_LINES} lines through a bounded
 * partial-line buffer. The child runs under the media package's
 * memory cap (see {@link runCappedChildCapture}); direct `spawn`
 * stays justified for the capture lifecycle itself because
 * `hyperframes lint --json` reports findings on stdout while exiting
 * non-zero, which the media runner's throw-on-failure drops (see
 * {@link CapturedChild}).
 *
 * Size reason (quality section 1): this stays one function because
 * spawn, timeout, abort, capture caps, and settlement are one
 * lifecycle that must settle exactly once; splitting stream handling
 * from the timers would thread the same settled/failure state through
 * several closures for no clearer reading.
 *
 * @param executable - Executable name or path.
 * @param args - Arguments without the executable.
 * @param options - Working directory, environment, signal, and timeout.
 * @returns The captured outcome; failures are data, never throws.
 */
export function runChildCapture(
  executable: string,
  args: readonly string[],
  options: {
    cwd: string;
    env: Record<string, string>;
    signal?: AbortSignal;
    timeoutMs: number;
    memoryMb: number;
    memoryCapProbes?: MemoryCapProbes;
  },
): Promise<CapturedChild> {
  return runCappedChildCapture(executable, args, options);
}

/**
 * Runs one command under the media package's memory cap, capturing
 * stdout on every exit path (see {@link runChildCapture} for the
 * capture lifecycle). The cap kind is detected once per process by
 * the media detector; when no mechanism works the run refuses
 * before spawning instead of running the child uncapped, mirroring
 * the media runner. A child that dies of its cap settles with
 * {@link CapturedChild.memoryExceeded} set, which callers map onto
 * the typed CR-E9101 finding while timeouts keep CR-E2002.
 *
 * @param executable - Original executable name or path.
 * @param args - Arguments without the executable.
 * @param options - Working directory, environment, signal, timeout, and cap.
 * @returns The captured outcome; failures are data, never throws.
 */
async function runCappedChildCapture(
  executable: string,
  args: readonly string[],
  options: {
    cwd: string;
    env: Record<string, string>;
    signal?: AbortSignal;
    timeoutMs: number;
    memoryMb: number;
    memoryCapProbes?: MemoryCapProbes;
  },
): Promise<CapturedChild> {
  const capKind = await detectMemoryCapKind(options.memoryCapProbes ?? {});
  if (capKind === 'none') {
    return {
      exitCode: null,
      stdout: '',
      stderrTail: [],
      timedOut: false,
      memoryExceeded: false,
      failureDetail: `no memory cap mechanism is available for the requested ${String(options.memoryMb)} MB cap: ${executable}`,
    };
  }
  const capped = buildCappedCommand(executable, [...args], options.memoryMb, capKind);
  return new Promise<CapturedChild>((resolveCapture) => {
    let settled = false;
    let failureDetail: string | undefined;
    let timedOut = false;
    let stdoutBytes = 0;
    let stderrBuffer = '';
    const stdoutChunks: Buffer[] = [];
    const stderrTail: string[] = [];
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    // The child leads its own process group so a timeout signals the
    // whole tree: `pnpm exec` is only a wrapper around the real
    // HyperFrames grandchild, and killing pnpm alone would orphan it.
    // The spawned command is the capped wrapper (systemd-run scope
    // or prlimit), so the cap covers the whole tree as well.
    const child = spawn(capped.executable, capped.args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });

    /**
     * Signals the child's whole process group, falling back to the
     * child alone when the group is already gone.
     *
     * @param signal - Signal to send, such as `SIGTERM`.
     */
    const signalChildGroup = (signal: NodeJS.Signals): void => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
          // The group already exited; the direct kill below is a no-op then.
        }
      }
      child.kill(signal);
    };

    /**
     * Stops the child: SIGTERM now, SIGKILL after the grace period.
     */
    const terminateChild = (): void => {
      signalChildGroup('SIGTERM');
      killTimer = setTimeout(() => {
        signalChildGroup('SIGKILL');
      }, CHILD_KILL_GRACE_MS);
    };

    /**
     * Records why the run is stopping, keeping the first reason.
     *
     * @param detail - Failure description.
     */
    const noteFailure = (detail: string): void => {
      failureDetail ??= detail;
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      noteFailure(`${executable} timed out after ${String(options.timeoutMs)} ms`);
      terminateChild();
    }, options.timeoutMs);

    /**
     * Abort handler for the run signal.
     */
    const onAbort = (): void => {
      noteFailure(`${executable} was cancelled`);
      terminateChild();
    };
    if (options.signal !== undefined && !options.signal.aborted) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    } else if (options.signal?.aborted === true) {
      noteFailure(`${executable} was cancelled before it started`);
      terminateChild();
    }

    /**
     * Settles the capture once: timers off, listener off, partial
     * stderr line flushed into the tail.
     *
     * @param exitCode - Child exit code, or null for signal death.
     */
    const settle = (exitCode: number | null, closeSignal: string | null = null): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
      }
      options.signal?.removeEventListener('abort', onAbort);
      if (stderrBuffer.length > 0) {
        stderrTail.push(stderrBuffer);
        stderrBuffer = '';
      }
      // A cap kill (SIGKILL/OOM under the wrapper, exit 137 through a
      // shell, or an allocation failure on stderr) is its own typed
      // outcome, distinct from both timeout and abort; the timeout
      // path already recorded its reason, so it wins when both fired.
      const memoryExceeded =
        !timedOut &&
        failureDetail === undefined &&
        isOutOfMemoryOutcome({ exitCode, signal: closeSignal, stderrTail: [...stderrTail] });
      if (memoryExceeded) {
        failureDetail = `${executable} exceeded its ${String(options.memoryMb)} MB memory cap`;
      }
      resolveCapture({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderrTail: [...stderrTail],
        timedOut,
        memoryExceeded,
        ...(failureDetail !== undefined ? { failureDetail } : {}),
      });
    };

    child.stdout.on('data', (chunk: Buffer) => {
      // Drain past the cap without buffering: HyperFrames JSON reports
      // are small, and a chatty child must not grow this process.
      if (stdoutBytes >= MAX_STDOUT_BYTES) {
        return;
      }
      const room = MAX_STDOUT_BYTES - stdoutBytes;
      const kept = chunk.length <= room ? chunk : chunk.subarray(0, room);
      stdoutChunks.push(kept);
      stdoutBytes += kept.length;
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBuffer += chunk.toString('utf8');
      let newlineIndex = stderrBuffer.indexOf('\n');
      while (newlineIndex !== -1) {
        const line = stderrBuffer.slice(0, newlineIndex);
        stderrTail.push(line.endsWith('\r') ? line.slice(0, -1) : line);
        if (stderrTail.length > STDERR_TAIL_LINES) {
          stderrTail.shift();
        }
        stderrBuffer = stderrBuffer.slice(newlineIndex + 1);
        newlineIndex = stderrBuffer.indexOf('\n');
      }
      // One huge line with no newline is drained the same way stdout
      // is: keep only the newest bounded tail, never buffer it whole.
      if (stderrBuffer.length > MAX_STDERR_BUFFER_CHARS) {
        stderrBuffer = stderrBuffer.slice(-MAX_STDERR_BUFFER_CHARS);
      }
    });

    child.on('error', (error: Error) => {
      noteFailure(`could not start ${executable}: ${error.message}`);
      settle(null);
    });
    child.on('close', (exitCode: number | null, closeSignal: string | null) => {
      settle(exitCode, closeSignal);
    });
  });
}
