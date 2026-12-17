import { spawn } from 'node:child_process';

/**
 * One process to run: an executable and its arguments. Arguments are
 * never a shell string, and secrets travel in `env` only (quality
 * section 1), so a command line never carries a secret.
 */
export interface ProcessCommand {
  /** Executable name or path, for example `uv` or an absolute node path. */
  executable: string;
  /** Arguments in order, without the executable. */
  args: readonly string[];
}

/**
 * Options for {@link spawnCaptured}.
 */
export interface SpawnCapturedOptions {
  /** Text written to the child's stdin, which is then closed. */
  input: string;
  /** Working directory for the child; the runner's cwd when unset. */
  cwd?: string | undefined;
  /** Environment for the child; the runner merges its overrides in. */
  env?: NodeJS.ProcessEnv | undefined;
  /** Milliseconds before the child is terminated as timed out. */
  timeoutMs: number;
  /**
   * Maximum stdout bytes retained in memory; a child exceeding it is
   * terminated and reported through `limitExceeded`. Defaults to
   * {@link DEFAULT_STDOUT_MAX_BYTES}.
   */
  stdoutMaxBytes?: number | undefined;
  /**
   * Maximum bytes of one stderr line (complete or still buffering);
   * exceeding it terminates the child. Defaults to
   * {@link DEFAULT_STDERR_LINE_MAX_BYTES}.
   */
  stderrLineMaxBytes?: number | undefined;
  /**
   * Maximum bytes retained in the stderr tail; older lines are
   * evicted first. Defaults to {@link DEFAULT_STDERR_TAIL_MAX_BYTES}.
   */
  stderrTailMaxBytes?: number | undefined;
  /**
   * Milliseconds between SIGTERM and SIGKILL once termination starts;
   * architecture section 6 fixes this grace at 10 s for bridge tools.
   */
  killGraceMs: number;
  /**
   * Memory cap in megabytes: a resident-memory systemd user scope
   * when detection finds one, otherwise a `prlimit --as`
   * address-space cap; the runner forwards the node's declared cap
   * here without owning it.
   */
  memoryMb?: number | undefined;
  /**
   * Cap mechanism to use: `auto` (the default) uses the detected
   * kind, a concrete kind forces that mechanism for tests and
   * doctor-style diagnosis.
   */
  memoryCap?: BridgeMemoryCapMode | undefined;
  /** Cancellation signal; aborting terminates the child like a timeout. */
  signal?: AbortSignal | undefined;
  /** Called once per complete stderr line, in arrival order. */
  onStderrLine: (line: string) => void;
}

/**
 * What one {@link spawnCaptured} run observed. Process-level failures
 * (timeout, abort, missing executable, crash exit) are reported here
 * instead of thrown, so the caller maps them to findings in one place.
 */
export interface SpawnOutcome {
  /** Exit code, or null when the child died by a signal or never ran. */
  exitCode: number | null;
  /** Signal that ended the child, or null for a normal or missing exit. */
  signal: string | null;
  /** Everything the child wrote to stdout. */
  stdout: string;
  /** The last {@link STDERR_TAIL_LINES} stderr lines, oldest first. */
  stderrTail: readonly string[];
  /** True when the timeout ended the run. */
  timedOut: boolean;
  /** True when the abort signal ended (or prevented) the run. */
  aborted: boolean;
  /** Spawn failure message (for example ENOENT), or null when spawned. */
  spawnError: string | null;
  /** Cap mechanism actually used, or null when the run was uncapped. */
  capKind: BridgeMemoryCapKind | null;
  /**
   * Output bound that ended the run: `stdout` for response bytes over
   * the cap, `stderr-line` for one oversized stderr line, or null.
   */
  limitExceeded: BridgeOutputLimit | null;
}

/** Which bounded output stream a bridge child exceeded. */
export type BridgeOutputLimit = 'stdout' | 'stderr-line';

/**
 * Default maximum stdout response bytes kept in the Node parent. A
 * bridge response is one JSON object; 8 MiB is generous headroom for
 * findings-heavy tools while keeping a noisy tool from exhausting
 * the parent heap (R5b P2 finding 8).
 */
export const DEFAULT_STDOUT_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Default maximum bytes in one stderr line before the line is treated
 * as runaway output: structured log lines are far smaller than this.
 */
export const DEFAULT_STDERR_LINE_MAX_BYTES = 64 * 1024;

/**
 * Default maximum bytes retained in the bounded stderr tail, on top
 * of the {@link STDERR_TAIL_LINES} line cap.
 */
export const DEFAULT_STDERR_TAIL_MAX_BYTES = 256 * 1024;

/**
 * Stderr lines kept for finding data. Matches the tail size P2.02's
 * spawn helper is specified with, so a noisy tool cannot flood a
 * finding with megabytes of log text.
 */
const STDERR_TAIL_LINES = 200;

/**
 * How a memory cap is applied to a bridge child, once detected:
 * a systemd user scope capping resident memory (preferred, section 9),
 * or the `prlimit --as` address-space fallback.
 */
export type BridgeMemoryCapKind = 'systemd-run' | 'prlimit';

/**
 * Cap mode a caller may request: a concrete {@link BridgeMemoryCapKind},
 * or `auto` to use the once-detected kind. Forcing a kind exists for
 * tests and for doctor-style diagnosis of one mechanism.
 */
export type BridgeMemoryCapMode = BridgeMemoryCapKind | 'auto';

/**
 * Injectable availability probes for {@link detectBridgeMemoryCapKind}:
 * tests pass fakes so every fallback branch runs on any machine.
 */
export interface BridgeMemoryCapProbes {
  /** True when `systemd-run --user --scope` runs a trivial child. */
  systemdRunScopeWorks?: (() => Promise<boolean>) | undefined;
}

/** Bytes in one megabyte, for the `prlimit --as` byte count. */
const BYTES_PER_MEGABYTE = 1024 * 1024;

/**
 * Milliseconds a detection probe may take before it counts as failed:
 * a hung user manager must fall back to prlimit, not hang the run.
 */
const PROBE_TIMEOUT_MS = 5_000;

/** The once-detected cap kind promise shared by every auto run. */
let cachedMemoryCapDetection: Promise<BridgeMemoryCapKind> | undefined;

/**
 * Builds the command that runs `command` under `memoryMb`.
 * Pure so tests can see the exact wrapping without spawning: the
 * systemd-run scope form caps resident memory (section 9 prefers it,
 * because torch reserves tens of gigabytes of address space that a
 * `prlimit --as` cap counts against the limit and then fails to
 * import), and the prlimit byte form is the fallback for hosts
 * without usable systemd user scopes.
 *
 * @param command - Original executable and arguments to run.
 * @param memoryMb - Memory cap in megabytes.
 * @param kind - Cap mechanism to apply.
 * @returns The executable and arguments to spawn.
 */
export function buildBridgeCappedCommand(
  command: ProcessCommand,
  memoryMb: number,
  kind: BridgeMemoryCapKind,
): ProcessCommand {
  if (kind === 'systemd-run') {
    return {
      executable: 'systemd-run',
      args: [
        '--user',
        '--scope',
        '-q',
        '-p',
        `MemoryMax=${String(memoryMb)}M`,
        '-p',
        'MemorySwapMax=0',
        command.executable,
        ...command.args,
      ],
    };
  }
  return {
    executable: 'prlimit',
    args: [
      `--as=${String(Math.round(memoryMb * BYTES_PER_MEGABYTE))}`,
      command.executable,
      ...command.args,
    ],
  };
}

/**
 * Runs one trivial command and reports whether it exited 0 in time.
 * Never rejects: a missing binary or a hung probe is simply "not
 * available", so detection falls through to the next mechanism.
 *
 * @param command - Probe executable and arguments.
 * @returns True when the probe ran and exited 0 within the timeout.
 */
function runProbeCommand(command: ProcessCommand): Promise<boolean> {
  return new Promise<boolean>((resolveProbe) => {
    let settled = false;
    const child = spawn(command.executable, [...command.args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, PROBE_TIMEOUT_MS);
    /**
     * Settles the probe once, with the timer cleaned up.
     *
     * @param works - Whether the probe succeeded.
     */
    const settle = (works: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolveProbe(works);
    };
    child.on('error', () => {
      settle(false);
    });
    child.on('close', (exitCode: number | null) => {
      settle(exitCode === 0);
    });
  });
}

/**
 * Default systemd probe: a real user scope running `true`, because
 * the binary existing is not enough (containers and hosts without a
 * user manager have the binary but no usable scopes).
 *
 * @returns True when a systemd user scope runs a child under a cap.
 */
function defaultSystemdRunScopeWorks(): Promise<boolean> {
  return runProbeCommand(
    buildBridgeCappedCommand({ executable: 'true', args: [] }, 64, 'systemd-run'),
  );
}

/**
 * Detects the memory-cap mechanism once and caches the promise, so
 * the scope probe runs at most once per process: systemd first
 * (section 9 prefers a resident-memory cgroup cap), then the
 * `prlimit --as` fallback. Passing explicit probes bypasses the
 * cache, mirroring `@cutwright/media`'s spawn helper for tests.
 *
 * @param probes - Optional probe overrides; none uses the real probes.
 * @returns The detected cap kind.
 */
export async function detectBridgeMemoryCapKind(
  probes: BridgeMemoryCapProbes = {},
): Promise<BridgeMemoryCapKind> {
  const resolveKind = async (): Promise<BridgeMemoryCapKind> => {
    const probe = probes.systemdRunScopeWorks ?? defaultSystemdRunScopeWorks;
    try {
      return (await probe()) ? 'systemd-run' : 'prlimit';
    } catch {
      return 'prlimit';
    }
  };
  if (probes.systemdRunScopeWorks !== undefined) {
    return resolveKind();
  }
  cachedMemoryCapDetection ??= resolveKind();
  return cachedMemoryCapDetection;
}

/**
 * Forgets the cached detection so the next {@link detectBridgeMemoryCapKind}
 * probes again. Exported for tests that change the fake environment
 * between cases; production code never needs it.
 */
export function resetBridgeMemoryCapDetection(): void {
  cachedMemoryCapDetection = undefined;
}

/**
 * Tests whether a signal has aborted, through a helper so the
 * narrowing cannot go stale across the detection await in
 * {@link spawnCaptured} (the signal can fire while probes run).
 *
 * @param signal - Caller cancellation signal, when given.
 * @returns True when the signal is present and aborted.
 */
function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Runs one process to completion, capturing stdout, streaming stderr
 * lines to the callback and keeping a bounded stderr tail.
 *
 * Termination follows architecture section 6: on timeout, abort or an
 * exceeded output bound the child's whole process group gets SIGTERM,
 * then SIGKILL after `killGraceMs`, so descendants behind `uv` cannot
 * survive (finding 3). Stdout, one stderr line and the retained
 * stderr tail are each byte-bounded in this parent (finding 8). An
 * already aborted signal spawns nothing. A missing executable resolves
 * with `spawnError` set rather than rejecting, because the runner maps
 * every outcome to a finding in one place. A memory cap wraps the
 * command in the detected scope (systemd-run preferred, prlimit
 * fallback); `memoryCap` forces one mechanism for tests and diagnosis.
 *
 * @param command - Executable and arguments to run.
 * @param options - Input, limits, cancellation and the stderr callback.
 * @returns The observed outcome once the child has closed.
 */
export async function spawnCaptured(
  command: ProcessCommand,
  options: SpawnCapturedOptions,
): Promise<SpawnOutcome> {
  if (options.signal?.aborted === true) {
    return {
      exitCode: null,
      signal: null,
      stdout: '',
      stderrTail: [],
      timedOut: false,
      aborted: true,
      spawnError: null,
      capKind: null,
      limitExceeded: null,
    };
  }
  // The cap wraps the real command: a resident-memory systemd scope
  // when one works (section 9), prlimit address space otherwise.
  let bounded = command;
  let capKind: BridgeMemoryCapKind | null = null;
  if (options.memoryMb !== undefined) {
    capKind =
      options.memoryCap === 'systemd-run' || options.memoryCap === 'prlimit'
        ? options.memoryCap
        : await detectBridgeMemoryCapKind();
    // The signal can fire while detection probes run; spawn nothing.
    if (signalAborted(options.signal)) {
      return {
        exitCode: null,
        signal: null,
        stdout: '',
        stderrTail: [],
        timedOut: false,
        aborted: true,
        spawnError: null,
        capKind,
        limitExceeded: null,
      };
    }
    bounded = buildBridgeCappedCommand(command, options.memoryMb, capKind);
  }
  // `detached` makes the child a process-group leader, so timeout,
  // abort and output-limit termination signal the whole group: a
  // Python or FFmpeg descendant behind `uv` (or under `prlimit`,
  // which execs in place) shares the group and cannot survive by
  // holding the stdio pipes open past the deadline (finding 3).
  const child = spawn(bounded.executable, [...bounded.args], {
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true,
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
  });

  return new Promise<SpawnOutcome>((resolve) => {
    const stdoutMaxBytes = options.stdoutMaxBytes ?? DEFAULT_STDOUT_MAX_BYTES;
    const stderrLineMaxBytes = options.stderrLineMaxBytes ?? DEFAULT_STDERR_LINE_MAX_BYTES;
    const stderrTailMaxBytes = options.stderrTailMaxBytes ?? DEFAULT_STDERR_TAIL_MAX_BYTES;
    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBuffer = '';
    const stderrTail: string[] = [];
    let stderrTailBytes = 0;
    let timedOut = false;
    let aborted = false;
    let spawnError: string | null = null;
    let limitExceeded: BridgeOutputLimit | null = null;
    let terminating = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    /**
     * Tests whether any process remains in the child's group.
     *
     * @returns True while signal 0 to the negative pid reaches someone.
     */
    const processGroupAlive = (): boolean => {
      if (child.pid === undefined) {
        return false;
      }
      try {
        process.kill(-child.pid, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
      }
    };

    /**
     * Signals the child's whole process group, falling back to the
     * direct child when the group is already gone.
     *
     * @param signalName - Signal to deliver to the group.
     */
    const signalGroup = (signalName: NodeJS.Signals): void => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, signalName);
          return;
        } catch {
          // The group is gone (the leader already exited); the direct
          // kill below is a harmless no-op in that case.
        }
      }
      child.kill(signalName);
    };

    /**
     * Records one stderr line in the bounded tail and forwards it.
     * Both the line count and the retained byte total are capped by
     * evicting the oldest lines, so a chatty tool cannot grow the
     * parent's memory without bound (finding 8).
     *
     * @param line - One complete stderr line without its newline.
     */
    const recordStderrLine = (line: string): void => {
      stderrTail.push(line);
      stderrTailBytes += Buffer.byteLength(line, 'utf8') + 1;
      while (
        stderrTail.length > STDERR_TAIL_LINES ||
        (stderrTailBytes > stderrTailMaxBytes && stderrTail.length > 1)
      ) {
        const evicted = stderrTail.shift();
        if (evicted === undefined) {
          break;
        }
        stderrTailBytes -= Buffer.byteLength(evicted, 'utf8') + 1;
      }
      options.onStderrLine(line);
    };

    /**
     * Starts the SIGTERM grace window, then escalates to SIGKILL.
     * Runs once: timeout, abort and limit termination all funnel here.
     */
    const terminate = (): void => {
      if (terminating) {
        return;
      }
      terminating = true;
      signalGroup('SIGTERM');
      killTimer = setTimeout(() => {
        signalGroup('SIGKILL');
      }, options.killGraceMs);
    };

    /**
     * Notes the first exceeded output bound and terminates the run.
     *
     * @param limit - Bound that was exceeded.
     */
    const exceedLimit = (limit: BridgeOutputLimit): void => {
      limitExceeded ??= limit;
      terminate();
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, options.timeoutMs);

    const onAbort = (): void => {
      aborted = true;
      terminate();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk: Buffer) => {
      if (limitExceeded !== null) {
        return;
      }
      if (stdoutBytes + chunk.length > stdoutMaxBytes) {
        const room = Math.max(0, stdoutMaxBytes - stdoutBytes);
        if (room > 0) {
          stdoutChunks.push(chunk.subarray(0, room));
          stdoutBytes += room;
        }
        exceedLimit('stdout');
        return;
      }
      stdoutChunks.push(chunk);
      stdoutBytes += chunk.length;
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBuffer += chunk.toString('utf8');
      let newlineIndex = stderrBuffer.indexOf('\n');
      while (newlineIndex !== -1) {
        const line = stderrBuffer.slice(0, newlineIndex);
        if (Buffer.byteLength(line, 'utf8') > stderrLineMaxBytes) {
          exceedLimit('stderr-line');
        }
        recordStderrLine(line);
        stderrBuffer = stderrBuffer.slice(newlineIndex + 1);
        newlineIndex = stderrBuffer.indexOf('\n');
      }
      // A still-buffering line is bounded too: without this check a
      // tool that never writes a newline grows the parent without cap.
      if (Buffer.byteLength(stderrBuffer, 'utf8') > stderrLineMaxBytes) {
        exceedLimit('stderr-line');
        stderrBuffer = '';
      }
    });
    // A tool can exit before reading stdin; that EPIPE must not crash
    // the runner, because the close event already reports the outcome.
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input);

    child.on('error', (error: Error) => {
      spawnError = error.message;
    });
    child.on('close', (exitCode: number | null, signal: string | null) => {
      clearTimeout(timeoutTimer);
      options.signal?.removeEventListener('abort', onAbort);
      // Detached children that somehow outlive the leader in the
      // group must not hold the runner waiting: a close with a limit
      // or timeout already escalated, and any survivors got SIGKILL.
      if (stderrBuffer.length > 0) {
        recordStderrLine(stderrBuffer);
      }
      const finish = (): void => {
        if (killTimer !== undefined) {
          clearTimeout(killTimer);
        }
        resolve({
          exitCode,
          signal,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderrTail: [...stderrTail],
          timedOut,
          aborted,
          spawnError,
          capKind,
          limitExceeded,
        });
      };
      if (!terminating) {
        finish();
        return;
      }
      // The leader closed, but group members that ignored SIGTERM may
      // still run (the SIGKILL timer above is still armed): resolving
      // only once the group is empty lets callers release their locks
      // knowing no bridge descendant survives the cancellation.
      const groupDeadline = Date.now() + options.killGraceMs + 10_000;
      const waitForGroup = async (): Promise<void> => {
        while (processGroupAlive() && Date.now() < groupDeadline) {
          await new Promise<void>((resolveWait) => {
            setTimeout(resolveWait, 10);
          });
        }
        finish();
      };
      void waitForGroup();
    });
  });
}
