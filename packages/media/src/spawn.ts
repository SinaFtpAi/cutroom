import { spawn } from 'node:child_process';

import { CutwrightError, finding } from '@cutwright/core';

/**
 * Memory-capped process spawning (task P2.02, architecture section 9):
 * {@link run} is the one way media code starts a child. When a memory
 * cap is given the child runs under a systemd user scope
 * (`systemd-run --user --scope -p MemoryMax=<cap>M -p
 * MemorySwapMax=0`) when a scope probe succeeds, otherwise under
 * `prlimit --as=<cap bytes>`; the choice is detected once and cached
 * ({@link detectMemoryCapKind}). An OOM kill under a cap becomes
 * `CR-E9101` with the cap in the hint, every other process failure
 * becomes `CR-E2001`, and an abort sends SIGTERM then SIGKILL after
 * the grace period (10 s by default). Secrets travel in `env` only,
 * never on the command line.
 */

/**
 * Stderr lines kept for finding data: the last 200 lines, so a noisy
 * tool cannot flood a finding with megabytes of log text.
 */
export const STDERR_TAIL_LINES = 200;

/**
 * Default milliseconds between SIGTERM and SIGKILL once a run is
 * aborted: architecture sections 6 and 9 fix this grace at 10 s, so
 * an aborted child is always dead within 11 s of the abort.
 */
export const DEFAULT_KILL_GRACE_MS = 10_000;

/** Finding code for a child killed for exceeding its memory cap. */
export const MEMORY_LIMIT_CODE = 'CR-E9101';

/** Finding code for every other process failure (exit, signal, spawn). */
export const PROCESS_FAILED_CODE = 'CR-E2001';

/**
 * Finding code for an invalid spawn option (a non-positive memory cap
 * or kill grace): a caller bug caught before anything is spawned.
 */
export const INVALID_RUN_OPTION_CODE = 'CR-E4305';

/** How a memory cap is applied to a child, once detected. */
export type MemoryCapKind = 'systemd-run' | 'prlimit' | 'none';

/**
 * Cap mode a caller may request: a concrete {@link MemoryCapKind}, or
 * `auto` to use the once-detected kind. Forcing a kind exists for
 * tests and for doctor-style diagnosis of one mechanism.
 */
export type MemoryCapMode = MemoryCapKind | 'auto';

/**
 * Injectable availability probes for {@link detectMemoryCapKind}:
 * tests pass fakes to exercise every fallback branch without needing
 * a machine with (or without) systemd user scopes.
 */
export interface MemoryCapProbes {
  /** True when `systemd-run --user --scope` runs a trivial child. */
  systemdRunScopeWorks?: (() => Promise<boolean>) | undefined;
  /** True when a `prlimit` binary is runnable. */
  prlimitWorks?: (() => Promise<boolean>) | undefined;
}

/**
 * Options for {@link run}. Mirrors the bridge spawn options so later
 * tasks can move callers between the two helpers without reshaping
 * their option objects.
 */
export interface RunOptions {
  /**
   * Address-space / scope memory cap in megabytes. Undefined runs the
   * child uncapped; a positive finite number caps it (section 9).
   */
  memoryMb?: number | undefined;
  /** Cancellation signal; aborting terminates the child (see {@link run}). */
  signal?: AbortSignal | undefined;
  /** Working directory for the child; the caller's cwd when unset. */
  cwd?: string | undefined;
  /**
   * Environment for the child. When given it replaces the inherited
   * environment (callers merge `process.env` themselves, as the
   * bridge runner does); secrets belong here, never in arguments.
   */
  env?: NodeJS.ProcessEnv | undefined;
  /** Called once per complete stderr line, in arrival order. */
  onStderrLine?: ((line: string) => void) | undefined;
  /**
   * Milliseconds between SIGTERM and SIGKILL once an abort starts;
   * defaults to {@link DEFAULT_KILL_GRACE_MS} (10 s, section 6).
   */
  killGraceMs?: number | undefined;
  /** Text written to the child's stdin, which is then closed. */
  input?: string | undefined;
  /**
   * Cap mechanism to use: `auto` (default) uses the detected kind,
   * `none` runs uncapped even when `memoryMb` is set. A capped run
   * whose auto detection finds no mechanism is refused before
   * spawning (R5b P2 finding 4) rather than silently running bare.
   */
  memoryCap?: MemoryCapMode | undefined;
  /**
   * Cap availability probes, forwarded to {@link detectMemoryCapKind}
   * in auto mode. For tests and diagnosis, like forcing `memoryCap`.
   */
  memoryCapProbes?: MemoryCapProbes | undefined;
}

/**
 * One capped command line: the executable to spawn plus its full
 * argument list, before the original command is appended by the
 * wrapper. Secrets never appear here because they travel in `env`.
 */
export interface CappedCommand {
  /** Executable name or path, for example `systemd-run` or `prlimit`. */
  executable: string;
  /** Arguments in order, without the executable. */
  args: string[];
}

/**
 * What one successful {@link run} observed. Failures are thrown as
 * {@link CutwrightError}, never returned, so a caller cannot forget to
 * check the exit status.
 */
export interface SpawnResult {
  /** Exit code (0; failures throw instead of resolving). */
  exitCode: number | null;
  /** Signal that ended the child (null on a normal exit). */
  signal: string | null;
  /** Everything the child wrote to stdout, capped (see `stdoutTruncated`). */
  stdout: string;
  /** True when stdout passed the capture cap and the rest was drained. */
  stdoutTruncated: boolean;
  /** The last {@link STDERR_TAIL_LINES} stderr lines, oldest first. */
  stderrTail: readonly string[];
  /** Full argv actually spawned, wrappers included; never holds secrets. */
  argv: readonly string[];
  /** Cap mechanism actually used for this run. */
  capKind: MemoryCapKind;
  /** Memory cap applied in megabytes, or null when the run was uncapped. */
  memoryMb: number | null;
}

/** Bytes in one megabyte, for the `prlimit --as` byte count. */
const BYTES_PER_MEGABYTE = 1024 * 1024;

/**
 * Stdout bytes kept in memory. Media tools report on stderr and keep
 * stdout small; 16 MB matches the ffprobe capture cap in `probe.ts`
 * and stops a chatty child from growing the runner without bound.
 */
const MAX_STDOUT_BYTES = 16 * 1024 * 1024;

/**
 * Line prefix systemd-run prints to stderr before exec'ing the scope
 * child (`Running as unit: ...scope; invocation ID: ...`). It is the
 * wrapper talking, not the child, so it is kept out of the stderr
 * tail and the line callback.
 */
const SYSTEMD_ANNOUNCEMENT_PREFIX = 'Running as unit:';

/**
 * Milliseconds a detection probe may take before it counts as failed:
 * a hung user manager must fall back to prlimit, not hang the run.
 */
const PROBE_TIMEOUT_MS = 5_000;

/**
 * Lowercase stderr phrases that mean an allocation failed under a
 * cap: V8 heap exhaustion, Node's ArrayBuffer failure under
 * `prlimit --as`, Python's `MemoryError`, and glibc malloc failure.
 * Matched against the tail only, and only for capped runs.
 */
const OUT_OF_MEMORY_MARKERS = [
  'out of memory',
  'memoryerror',
  'allocation failed',
  'cannot allocate',
] as const;

/** The once-detected cap kind promise shared by every auto run. */
let cachedMemoryCapDetection: Promise<MemoryCapKind> | undefined;

/**
 * Builds the command line that runs `cmd` under `memoryMb`.
 * Pure so tests (and doctor) can see the exact wrapping without
 * spawning: systemd-run scope form (section 9), prlimit byte form,
 * or the plain command for `none`.
 *
 * @param cmd - Original executable name or path.
 * @param args - Original arguments, without the executable.
 * @param memoryMb - Memory cap in megabytes.
 * @param kind - Cap mechanism to apply.
 * @returns The executable and arguments to spawn.
 */
export function buildCappedCommand(
  cmd: string,
  args: readonly string[],
  memoryMb: number,
  kind: MemoryCapKind,
): CappedCommand {
  if (kind === 'systemd-run') {
    return {
      executable: 'systemd-run',
      args: [
        '--user',
        '--scope',
        '-p',
        `MemoryMax=${String(memoryMb)}M`,
        '-p',
        'MemorySwapMax=0',
        cmd,
        ...args,
      ],
    };
  }
  if (kind === 'prlimit') {
    const capBytes = Math.round(memoryMb * BYTES_PER_MEGABYTE);
    return {
      executable: 'prlimit',
      args: [`--as=${String(capBytes)}`, cmd, ...args],
    };
  }
  return { executable: cmd, args: [...args] };
}

/**
 * Tests whether one finished run died of its memory cap. The kernel
 * and systemd-run report a cgroup OOM as SIGKILL (or exit 137 through
 * a shell), and a `prlimit --as` failure surfaces as an allocation
 * error on stderr; all three shapes map to CR-E9101. Callers apply
 * this only to capped, non-aborted runs, where SIGKILL has no other
 * expected source.
 *
 * @param outcome - Exit code, killing signal and stderr tail.
 * @returns True when the outcome reads as an out-of-memory death.
 */
export function isOutOfMemoryOutcome(outcome: {
  exitCode: number | null;
  signal: string | null;
  stderrTail: readonly string[];
}): boolean {
  if (outcome.signal === 'SIGKILL') {
    return true;
  }
  if (outcome.exitCode === 137) {
    return true;
  }
  const stderrText = outcome.stderrTail.join('\n').toLowerCase();
  if (/\boom\b/.test(stderrText)) {
    return true;
  }
  return OUT_OF_MEMORY_MARKERS.some((marker) => stderrText.includes(marker));
}

/**
 * Runs one trivial command and reports whether it exited 0, killing
 * it after {@link PROBE_TIMEOUT_MS}. Never rejects: a missing binary
 * or a hung probe is simply "not available".
 *
 * @param executable - Probe executable name or path.
 * @param args - Probe arguments.
 * @returns True when the probe ran and exited 0 in time.
 */
function runProbeCommand(executable: string, args: readonly string[]): Promise<boolean> {
  return new Promise<boolean>((resolveProbe) => {
    let settled = false;
    const child = spawn(executable, [...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, PROBE_TIMEOUT_MS);
    /**
     * Settles the probe once, with timers cleaned up.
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
  return runProbeCommand('systemd-run', [
    '--user',
    '--scope',
    '-p',
    'MemoryMax=64M',
    '-p',
    'MemorySwapMax=0',
    'true',
  ]);
}

/**
 * Default prlimit probe: the util-linux binary answers `--version`.
 *
 * @returns True when a `prlimit` binary runs.
 */
function defaultPrlimitWorks(): Promise<boolean> {
  return runProbeCommand('prlimit', ['--version']);
}

/**
 * Resolves the cap kind from probes, systemd first (section 9 prefers
 * a real cgroup cap over an address-space limit). A probe that throws
 * counts as unavailable rather than failing the run.
 *
 * @param probes - Availability probes, real ones by default.
 * @returns The first available cap kind, or `none`.
 */
async function resolveMemoryCapKind(probes: MemoryCapProbes): Promise<MemoryCapKind> {
  const systemdProbe = probes.systemdRunScopeWorks ?? defaultSystemdRunScopeWorks;
  let systemdWorks = false;
  try {
    systemdWorks = await systemdProbe();
  } catch {
    systemdWorks = false;
  }
  if (systemdWorks) {
    return 'systemd-run';
  }
  const prlimitProbe = probes.prlimitWorks ?? defaultPrlimitWorks;
  try {
    return (await prlimitProbe()) ? 'prlimit' : 'none';
  } catch {
    return 'none';
  }
}

/**
 * Detects the memory-cap mechanism once and caches the promise, so
 * the scope probe runs at most once per process. Passing explicit
 * probes bypasses the cache (for tests and diagnosis). Doctor
 * (P2.11) reports this kind to the user.
 *
 * @param probes - Optional probe overrides; none uses the real probes.
 * @returns The detected cap kind.
 */
export function detectMemoryCapKind(probes: MemoryCapProbes = {}): Promise<MemoryCapKind> {
  if (probes.systemdRunScopeWorks !== undefined || probes.prlimitWorks !== undefined) {
    return resolveMemoryCapKind(probes);
  }
  cachedMemoryCapDetection ??= resolveMemoryCapKind(probes);
  return cachedMemoryCapDetection;
}

/**
 * Forgets the cached detection so the next {@link detectMemoryCapKind}
 * probes again. Exported for tests that stub the environment between
 * cases; production code never needs it.
 */
export function resetMemoryCapDetection(): void {
  cachedMemoryCapDetection = undefined;
}

/**
 * Builds the CR-E4305 error for an invalid spawn option.
 *
 * @param message - What is wrong with the option, naming its value.
 * @param data - Structured detail for the finding.
 * @returns The error to throw.
 */
function invalidOptionError(message: string, data: Record<string, unknown>): CutwrightError {
  return new CutwrightError(finding(INVALID_RUN_OPTION_CODE, { message, data }));
}

/**
 * Builds the CR-E2001 error for a failed process, keeping the full
 * argv (secret-free), outcome and stderr tail in the finding data.
 *
 * @param message - One sentence naming the command and the failure.
 * @param data - Structured detail for the finding.
 * @param cause - Underlying failure (spawn error or abort reason).
 * @returns The error to throw.
 */
function processFailedError(
  message: string,
  data: Record<string, unknown>,
  cause?: unknown,
): CutwrightError {
  const options = cause === undefined ? undefined : { cause };
  return new CutwrightError(finding(PROCESS_FAILED_CODE, { message, data }), options);
}

/**
 * Builds the CR-E9101 error for a cap kill, with the cap in both the
 * message and the hint so the fix ("raise this node's memoryMb") is
 * visible without opening the finding data.
 *
 * @param cmd - Original executable that was capped.
 * @param outcome - Observed capped-run outcome.
 * @returns The error to throw.
 */
function memoryLimitError(
  cmd: string,
  argv: readonly string[],
  memoryMb: number,
  capKind: MemoryCapKind,
  outcome: {
    exitCode: number | null;
    signal: string | null;
    stderrTail: readonly string[];
  },
): CutwrightError {
  const capText = `${String(memoryMb)} MB`;
  return new CutwrightError(
    finding(MEMORY_LIMIT_CODE, {
      message: `Process exceeded its ${capText} memory cap: ${cmd}.`,
      hint:
        `Raise the memory limit for this process above ${capText}, ` +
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
 * Validates and normalises the numeric run options before anything
 * is spawned: a cap must be a positive finite megabyte count and the
 * kill grace a non-negative finite duration.
 *
 * @param options - Caller options as supplied.
 * @returns The normalised memory cap (null when uncapped) and grace.
 * @throws {CutwrightError} CR-E4305 naming the offending option.
 */
function normaliseRunOptions(options: RunOptions): {
  memoryMb: number | null;
  killGraceMs: number;
} {
  const memoryMb = options.memoryMb ?? null;
  if (memoryMb !== null && (!Number.isFinite(memoryMb) || memoryMb <= 0)) {
    throw invalidOptionError(
      `Invalid memory cap: ${String(options.memoryMb)} MB must be a positive number.`,
      { memoryMb: options.memoryMb ?? null },
    );
  }
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  if (!Number.isFinite(killGraceMs) || killGraceMs < 0) {
    throw invalidOptionError(
      `Invalid kill grace: ${String(options.killGraceMs)} ms must be zero or more.`,
      { killGraceMs: options.killGraceMs ?? null },
    );
  }
  return { memoryMb, killGraceMs };
}

/**
 * Chooses the cap kind for one run: a forced kind wins, `auto` (and
 * the default) uses the cached detection, and an uncapped run or a
 * forced `none` never touches the detector.
 *
 * @param memoryMb - Normalised cap, or null for an uncapped run.
 * @param requested - Mode the caller asked for, if any.
 * @returns The cap kind to build the command with.
 */
async function capKindForRun(
  memoryMb: number | null,
  requested: MemoryCapMode | undefined,
  probes?: MemoryCapProbes,
): Promise<MemoryCapKind> {
  if (memoryMb === null || requested === 'none') {
    return 'none';
  }
  if (requested !== undefined && requested !== 'auto') {
    return requested;
  }
  return probes === undefined ? detectMemoryCapKind() : detectMemoryCapKind(probes);
}

/**
 * One finished child process as observed by {@link runProcess}:
 * process-level failures are data here so {@link run} maps every
 * outcome to its finding in one place (the bridge pattern).
 */
interface ProcessOutcome {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stdoutTruncated: boolean;
  stderrTail: string[];
  aborted: boolean;
  spawnError: string | null;
  spawnErrorCause: unknown;
}

/**
 * Spawns one capped command and observes it to completion. This is
 * the long function of the file because the streaming, tail-keeping,
 * abort-escalation and settle-once concerns all meet at the child
 * events; splitting them further would hide the event ordering.
 *
 * @param capped - Executable and arguments to spawn.
 * @param options - Cwd, env, input, signal, grace and stderr callback.
 * @returns The observed outcome once the child has closed.
 */
function runProcess(
  capped: CappedCommand,
  options: {
    cwd?: string | undefined;
    env?: NodeJS.ProcessEnv | undefined;
    input?: string | undefined;
    signal?: AbortSignal | undefined;
    killGraceMs: number;
    onStderrLine?: ((line: string) => void) | undefined;
  },
): Promise<ProcessOutcome> {
  const child = spawn(capped.executable, capped.args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
  });

  return new Promise<ProcessOutcome>((resolveOutcome) => {
    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stdoutTruncated = false;
    let stderrBuffer = '';
    const stderrTail: string[] = [];
    let aborted = false;
    let spawnError: string | null = null;
    let spawnErrorCause: unknown;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;

    /**
     * Records one stderr line in the bounded tail and forwards it,
     * dropping the systemd-run announcement (see the prefix comment).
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
      options.onStderrLine?.(line);
    };

    /**
     * Starts the SIGTERM grace window, then escalates to SIGKILL.
     * Only the direct child is signalled (tools must not daemonise
     * children they expect to be reaped), matching the bridge runner.
     */
    const terminate = (): void => {
      child.kill('SIGTERM');
      killTimer = setTimeout(() => {
        child.kill('SIGKILL');
      }, options.killGraceMs);
    };

    /**
     * Settles the run once: timers off, abort listener off, any
     * partial last stderr line flushed into the tail. Spawn `error`
     * and `close` can both fire for a failed spawn, hence the guard.
     *
     * @param exitCode - Child exit code, or null when signalled.
     * @param signal - Killing signal, or null for a normal exit.
     */
    const settle = (exitCode: number | null, signal: string | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
      }
      options.signal?.removeEventListener('abort', onAbort);
      if (stderrBuffer.length > 0) {
        recordStderrLine(stderrBuffer);
        stderrBuffer = '';
      }
      resolveOutcome({
        exitCode,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stdoutTruncated,
        stderrTail: [...stderrTail],
        aborted,
        spawnError,
        spawnErrorCause,
      });
    };

    /**
     * Abort handler: mark the run aborted and start termination.
     */
    const onAbort = (): void => {
      aborted = true;
      terminate();
    };

    if (options.signal !== undefined && !options.signal.aborted) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    // stdio is piped above, so the three streams are never null here.
    child.stdout.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= MAX_STDOUT_BYTES) {
        stdoutTruncated = true;
        return;
      }
      const room = MAX_STDOUT_BYTES - stdoutBytes;
      const kept = chunk.length <= room ? chunk : chunk.subarray(0, room);
      if (kept.length < chunk.length) {
        stdoutTruncated = true;
      }
      stdoutChunks.push(kept);
      stdoutBytes += kept.length;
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
    // A child can exit before reading stdin; that EPIPE must not
    // crash the runner, because the close event reports the outcome.
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input ?? '');

    child.on('error', (error: Error) => {
      spawnError = error.message;
      spawnErrorCause = error;
      settle(null, null);
    });
    child.on('close', (exitCode: number | null, signal: string | null) => {
      settle(exitCode, signal);
    });
  });
}

/**
 * Tests whether a signal has aborted, through a helper so the
 * narrowing cannot go stale across the detection await in {@link run}.
 *
 * @param signal - Caller cancellation signal, when given.
 * @returns True when the signal is present and aborted.
 */
function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Runs one command to completion under an optional memory cap.
 *
 * Success (exit 0) resolves with the captured stdout, the last 200
 * stderr lines and the argv actually spawned. A capped run that dies
 * of its cap throws `CR-E9101` with the megabyte cap in the hint; a
 * non-zero exit, a signal death or a spawn failure throws `CR-E2001`;
 * an already-aborted signal spawns nothing and throws `CR-E2001`
 * with `aborted: true` in the data. On abort during the run the child
 * gets SIGTERM, then SIGKILL after the grace period (10 s default),
 * so the rejection lands within 11 s of the abort by default.
 * The direct child only is signalled. A capped run (other than a
 * forced `memoryCap: 'none'`) whose detection finds no mechanism is
 * refused before anything is spawned.
 *
 * @param cmd - Executable name or path (never a shell string).
 * @param args - Arguments without the executable; secrets go in `env`.
 * @param options - Cap, cancellation, cwd, env, input, stderr lines.
 * @returns The observed successful outcome.
 * @throws {CutwrightError} CR-E4305 for an invalid cap or grace;
 *   CR-E9101 when the cap kills the child; CR-E2001 for every other
 *   failure, with argv, exit code, signal and stderr tail in `data`.
 */
export async function run(
  cmd: string,
  args: readonly string[],
  options: RunOptions = {},
): Promise<SpawnResult> {
  const { memoryMb, killGraceMs } = normaliseRunOptions(options);

  if (options.signal?.aborted === true) {
    throw processFailedError(
      `Process was cancelled before it started: ${cmd}.`,
      {
        argv: [cmd, ...args],
        aborted: true,
        exitCode: null,
        signal: null,
        stderrTail: [],
      },
      options.signal.reason,
    );
  }

  const capKind = await capKindForRun(memoryMb, options.memoryCap, options.memoryCapProbes);
  // A caller who asked for a cap must get one: when neither the
  // systemd scope nor prlimit works, refuse before spawning instead
  // of silently running the child uncapped (finding 4). A forced
  // `none` is the caller's explicit opt-out and stays allowed.
  if (memoryMb !== null && options.memoryCap !== 'none' && capKind === 'none') {
    throw processFailedError(
      `No memory cap mechanism is available for the requested ${String(memoryMb)} MB cap: ${cmd}.`,
      {
        argv: [cmd, ...args],
        capKind,
        memoryMb,
        reason: 'memory-cap-unavailable',
        exitCode: null,
        signal: null,
        stderrTail: [],
      },
    );
  }
  const capped =
    memoryMb === null
      ? { executable: cmd, args: [...args] }
      : buildCappedCommand(cmd, args, memoryMb, capKind);
  const argv = [capped.executable, ...capped.args];

  // The signal can fire while detection probes run; re-check before spawning.
  if (signalAborted(options.signal)) {
    throw processFailedError(
      `Process was cancelled before it started: ${cmd}.`,
      {
        argv,
        capKind,
        memoryMb,
        aborted: true,
        exitCode: null,
        signal: null,
        stderrTail: [],
      },
      options.signal?.reason,
    );
  }

  const outcome = await runProcess(capped, {
    killGraceMs,
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.input !== undefined ? { input: options.input } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.onStderrLine !== undefined ? { onStderrLine: options.onStderrLine } : {}),
  });

  const outcomeData = {
    argv,
    capKind,
    memoryMb,
    exitCode: outcome.exitCode,
    signal: outcome.signal,
    stderrTail: outcome.stderrTail,
  };

  if (outcome.aborted) {
    throw processFailedError(
      `Process was cancelled: ${cmd}.`,
      {
        ...outcomeData,
        aborted: true,
      },
      options.signal?.reason,
    );
  }
  if (outcome.spawnError !== null) {
    throw processFailedError(
      `Could not start process: ${cmd}.`,
      {
        ...outcomeData,
        spawnError: outcome.spawnError,
      },
      outcome.spawnErrorCause,
    );
  }
  if (memoryMb !== null && capKind !== 'none' && isOutOfMemoryOutcome(outcome)) {
    throw memoryLimitError(cmd, argv, memoryMb, capKind, outcome);
  }
  if (outcome.exitCode !== 0 || outcome.signal !== null) {
    const how =
      outcome.signal !== null
        ? `was killed by ${outcome.signal}`
        : `exited with code ${String(outcome.exitCode)}`;
    throw processFailedError(`Process ${how}: ${cmd}.`, {
      ...outcomeData,
      aborted: false,
    });
  }

  return {
    exitCode: outcome.exitCode,
    signal: outcome.signal,
    stdout: outcome.stdout,
    stdoutTruncated: outcome.stdoutTruncated,
    stderrTail: outcome.stderrTail,
    argv,
    capKind: memoryMb === null ? 'none' : capKind,
    memoryMb: memoryMb === null || capKind === 'none' ? null : memoryMb,
  };
}
