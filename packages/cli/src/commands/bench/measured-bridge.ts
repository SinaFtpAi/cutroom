import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { bridgeToolCommand, runBridgeNode } from '@cutroom/bridge';
import type { BridgeCommand, BridgeResponse, RunBridgeOptions } from '@cutroom/bridge';

/**
 * The measured bridge runner of `cutroom bench` (task P8.02): runs
 * the frozen bridge command under `/usr/bin/time -v` by delegating
 * to {@link runBridgeNode} with a command override, so a bench run
 * keeps every frozen bridge behaviour — an exit-1 tool failure
 * returns its own `ok: false` findings (sanitized) instead of a
 * generic process failure, and a missing per-node timeout falls
 * back to the bridge runner's 600 s default instead of hanging.
 * CPU time and peak RSS come from the time file the wrapper writes.
 */

/** Measurements one measured bridge run collected for the bench. */
export interface BridgeMeasurement {
  /** CPU seconds (user plus system) from `/usr/bin/time -v`. */
  cpuTimeSeconds?: number;
  /** Peak resident set size in megabytes from `/usr/bin/time -v`. */
  peakRssMb?: number;
}

/**
 * Parses `/usr/bin/time -v` output into CPU seconds and peak RSS
 * megabytes, the same fields cpu_bench.sh reads.
 *
 * @param timeText - Contents of the time output file.
 * @returns The parsed measurements, fields missing when unparseable.
 */
export function parseTimeMeasurements(timeText: string): BridgeMeasurement {
  const userSeconds = /User time \(seconds\):\s*([\d.]+)/.exec(timeText)?.[1];
  const systemSeconds = /System time \(seconds\):\s*([\d.]+)/.exec(timeText)?.[1];
  const peakKbytes = /Maximum resident set size \(kbytes\):\s*(\d+)/.exec(timeText)?.[1];
  const measurement: BridgeMeasurement = {};
  if (userSeconds !== undefined && systemSeconds !== undefined) {
    measurement.cpuTimeSeconds = Number(userSeconds) + Number(systemSeconds);
  }
  if (peakKbytes !== undefined) {
    measurement.peakRssMb = Number(peakKbytes) / 1024;
  }
  return measurement;
}

/**
 * Combines a caller signal with a timeout into one signal. Retained
 * for bench subprocess callers that still take a bare timeout; the
 * measured bridge runner itself delegates timeouts to
 * {@link runBridgeNode}, which owns the 600 s default.
 *
 * @param signal - Caller cancellation signal, when given.
 * @param timeoutMs - Timeout in milliseconds, when given.
 * @returns The combined signal, or the caller signal alone.
 */
export function signalWithTimeout(
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
): AbortSignal | undefined {
  if (timeoutMs === undefined) {
    return signal;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  (timer as { unref?: () => void }).unref?.();
  if (signal !== undefined) {
    if (signal.aborted) {
      controller.abort(signal.reason);
    } else {
      signal.addEventListener(
        'abort',
        () => {
          controller.abort(signal.reason);
        },
        { once: true },
      );
    }
  }
  return controller.signal;
}

/**
 * Options for {@link createMeasuredBridgeRunner}.
 */
export interface MeasuredBridgeRunnerOptions {
  /** Repo root holding `py/tools`; the bridge spawn cwd by default. */
  repoRoot: string;
  /** Environment handed to tool processes (key names only are read). */
  env: Readonly<Record<string, string | undefined>>;
  /** Sink the measured CPU seconds and peak RSS land in, per run. */
  measurement: BridgeMeasurement;
  /**
   * Builds the inner tool command the time wrapper runs; the frozen
   * `uv run` bridge command by default. Tests inject a fake tool.
   */
  innerCommand?: ((tool: string, operation: string) => BridgeCommand) | undefined;
  /** Time executable wrapping the inner command; `/usr/bin/time`. */
  timeExecutable?: string | undefined;
}

/**
 * Reads one time file into the measurement sink, leaving the sink
 * untouched when the file is missing (a wrapper that never ran has
 * nothing to report, and the orchestrator fallback covers it).
 *
 * @param measurement - Sink to fill.
 * @param timeFilePath - Time output file path for this run.
 * @returns Resolves once the sink holds whatever the file parsed.
 */
async function readMeasurementInto(
  measurement: BridgeMeasurement,
  timeFilePath: string,
): Promise<void> {
  try {
    Object.assign(measurement, parseTimeMeasurements(await readFile(timeFilePath, 'utf8')));
  } catch {
    // A missing time file leaves the measurements unrecorded.
  }
}

/**
 * Creates the measured bridge runner: delegates to
 * {@link runBridgeNode} with the frozen bridge command wrapped in
 * `/usr/bin/time -v -o <file>`, records the parsed measurements into
 * the caller's sink even when the delegated run throws, and returns
 * the bridge response unchanged. A tool's own exit-1 refusal thus
 * reaches the node factory with its findings and stderr tail
 * intact (the bridge runner sanitizes them), and a hung tool ends
 * at the node's timeout or the bridge 600 s default.
 *
 * @param options - Repo root, host environment, sink and seams.
 * @returns The bridge runner the node factories accept.
 */
export function createMeasuredBridgeRunner(
  options: MeasuredBridgeRunnerOptions,
): (request: RunBridgeOptions) => Promise<BridgeResponse> {
  const timeExecutable = options.timeExecutable ?? '/usr/bin/time';
  return async (request) => {
    await mkdir(request.tmpDir, { recursive: true });
    await mkdir(request.outDir, { recursive: true });
    const timeFilePath = join(request.tmpDir, 'bench-time.txt');
    const innerCommand = (options.innerCommand ?? bridgeToolCommand)(
      request.tool,
      request.operation,
    );
    const command: BridgeCommand = {
      executable: timeExecutable,
      args: ['-v', '-o', timeFilePath, innerCommand.executable, ...innerCommand.args],
    };
    // Only defined values cross into the child env; the bridge
    // runner merges them over `process.env` itself.
    const benchEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(options.env)) {
      if (value !== undefined) {
        benchEnv[key] = value;
      }
    }
    try {
      return await runBridgeNode({
        ...request,
        cwd: request.cwd ?? options.repoRoot,
        env: { ...benchEnv, ...(request.env ?? {}) },
        command,
      });
    } finally {
      await readMeasurementInto(options.measurement, timeFilePath);
    }
  };
}
