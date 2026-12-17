import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import {
  buildCappedCommand,
  detectMemoryCapKind,
  hyperframesTelemetryEnv,
  isOutOfMemoryOutcome,
} from '@cutwright/media';

import { MAX_STDOUT_BYTES, STDERR_TAIL_LINES } from './layer-support.js';
import { HfDiagnosticLineSchema, HfResultLineSchema } from './layer-types.js';
import type {
  HfDiagnosticLine,
  HfLines,
  HfResultLine,
  HyperframesRunOutcome,
  HyperframesRunner,
} from './layer-types.js';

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
