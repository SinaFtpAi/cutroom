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
   * Milliseconds between SIGTERM and SIGKILL once termination starts;
   * architecture section 6 fixes this grace at 10 s for bridge tools.
   */
  killGraceMs: number;
  /**
   * Address-space cap in megabytes, applied with `prlimit --as` until
   * P2.02 lands the media spawn helper with systemd-run scopes; the
   * runner forwards the node's declared cap here without owning it.
   */
  memoryMb?: number | undefined;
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
}

/**
 * Stderr lines kept for finding data. Matches the tail size P2.02's
 * spawn helper is specified with, so a noisy tool cannot flood a
 * finding with megabytes of log text.
 */
const STDERR_TAIL_LINES = 200;

/**
 * Runs one process to completion, capturing stdout, streaming stderr
 * lines to the callback and keeping a bounded stderr tail.
 *
 * Termination follows architecture section 6: on timeout or abort the
 * child gets SIGTERM, then SIGKILL after `killGraceMs`. An already
 * aborted signal spawns nothing. A missing executable resolves with
 * `spawnError` set rather than rejecting, because the runner maps every
 * outcome to a finding in one place.
 *
 * @param command - Executable and arguments to run.
 * @param options - Input, limits, cancellation and the stderr callback.
 * @returns The observed outcome once the child has closed.
 */
export function spawnCaptured(
  command: ProcessCommand,
  options: SpawnCapturedOptions,
): Promise<SpawnOutcome> {
  if (options.signal?.aborted === true) {
    return Promise.resolve({
      exitCode: null,
      signal: null,
      stdout: '',
      stderrTail: [],
      timedOut: false,
      aborted: true,
      spawnError: null,
    });
  }
  // The cap wraps the real command in prlimit; P2.02 replaces this seam
  // with systemd user scopes in the media spawn helper.
  const bounded =
    options.memoryMb === undefined
      ? command
      : {
          executable: 'prlimit',
          args: [
            `--as=${String(options.memoryMb * 1024 * 1024)}`,
            command.executable,
            ...command.args,
          ],
        };
  const child = spawn(bounded.executable, [...bounded.args], {
    stdio: ['pipe', 'pipe', 'pipe'],
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
  });

  return new Promise<SpawnOutcome>((resolve) => {
    let stdout = '';
    let stderrBuffer = '';
    const stderrTail: string[] = [];
    let timedOut = false;
    let aborted = false;
    let spawnError: string | null = null;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    /**
     * Records one stderr line in the bounded tail and forwards it.
     *
     * @param line - One complete stderr line without its newline.
     */
    const recordStderrLine = (line: string): void => {
      stderrTail.push(line);
      if (stderrTail.length > STDERR_TAIL_LINES) {
        stderrTail.shift();
      }
      options.onStderrLine(line);
    };

    /**
     * Starts the SIGTERM grace window, then escalates to SIGKILL.
     */
    const terminate = (): void => {
      child.kill('SIGTERM');
      killTimer = setTimeout(() => {
        child.kill('SIGKILL');
      }, options.killGraceMs);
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
      stdout += chunk.toString('utf8');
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
    // A tool can exit before reading stdin; that EPIPE must not crash
    // the runner, because the close event already reports the outcome.
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input);

    child.on('error', (error: Error) => {
      spawnError = error.message;
    });
    child.on('close', (exitCode: number | null, signal: string | null) => {
      clearTimeout(timeoutTimer);
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
      }
      options.signal?.removeEventListener('abort', onAbort);
      if (stderrBuffer.length > 0) {
        recordStderrLine(stderrBuffer);
      }
      resolve({
        exitCode,
        signal,
        stdout,
        stderrTail: [...stderrTail],
        timedOut,
        aborted,
        spawnError,
      });
    });
  });
}
