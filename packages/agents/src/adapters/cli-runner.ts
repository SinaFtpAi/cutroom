import { spawn } from 'node:child_process';

import { CutwrightError, finding } from '@cutwright/core';

import type { CliRunner, CliRunOutcome } from './cli-types.js';

/**
 * Process-env names a child CLI inherits as-is: what a CLI needs to
 * find its binaries, home, locale, terminal, temp folder and CA bundle.
 * `SHELL` is kept because Claude Code picks the shell for its Bash tool
 * from it. Everything else (`DATABASE_URL`, `OPENROUTER_API_KEY`,
 * `ANTHROPIC_API_KEY` and any other server secret) is dropped unless an
 * adapter passes it explicitly, because an agent CLI can echo or ship
 * its environment.
 */
const SAFE_INHERITED_ENV_NAMES: ReadonlySet<string> = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'TERM',
  'TMPDIR',
  'NODE_EXTRA_CA_CERTS',
]);

/** Process-env name prefixes a child CLI inherits (locale and XDG folders). */
const SAFE_INHERITED_ENV_PREFIXES: readonly string[] = ['LC_', 'XDG_'];

/**
 * Whether one process-env name may pass through to a child CLI.
 *
 * @param name - Environment variable name from the server process.
 * @returns True when the name is on the safe inherit list.
 */
export function isSafeInheritedEnvName(name: string): boolean {
  return (
    SAFE_INHERITED_ENV_NAMES.has(name) ||
    SAFE_INHERITED_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))
  );
}

/**
 * Builds a child CLI environment: the safe subset of the parent env,
 * then the explicit request entries on top. An `undefined` entry
 * unsets the name, so it never reaches the child.
 *
 * @param parentEnv - The server process environment.
 * @param overrides - Explicit adapter-supplied entries (profile folders).
 * @returns The child environment.
 */
export function buildChildEnv(
  parentEnv: NodeJS.ProcessEnv,
  overrides: Record<string, string | undefined>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(parentEnv)) {
    if (value !== undefined && isSafeInheritedEnvName(name) && !Object.hasOwn(overrides, name)) {
      env[name] = value;
    }
  }
  for (const [name, value] of Object.entries(overrides)) {
    if (value !== undefined) {
      env[name] = value;
    }
  }
  return env;
}

/** Tail cap per captured stream, so a chatty CLI cannot exhaust memory (C9). */
const MAX_CAPTURE_CHARS = 1_000_000;

/** Grace between SIGTERM and SIGKILL when a run is aborted or times out. */
const KILL_GRACE_MS = 2_000;

/**
 * Resolves an adapter binary option, rejecting an empty name as a
 * caller bug with the registered invalid-value code `CR-E1104`.
 *
 * @param value - Binary name from adapter options, when given.
 * @param fallback - Default executable name for the CLI.
 * @param label - Human CLI name for the error message.
 * @returns The binary name to spawn.
 * @throws {CutwrightError} `CR-E1104` when the given name is blank.
 */
export function resolveCliBinary(
  value: string | undefined,
  fallback: string,
  label: string,
): string {
  if (value?.trim() === '') {
    throw new CutwrightError(
      finding('CR-E1104', {
        message: `${label} adapter binary name is empty.`,
        hint: `Pass a non-empty binary name, or omit it to use '${fallback}'.`,
      }),
    );
  }
  return value ?? fallback;
}

/**
 * The default {@link CliRunner}: spawns the real CLI without a shell
 * under a minimal environment ({@link buildChildEnv}), feeds `input` to
 * stdin, captures a capped tail of both streams, and kills the process
 * on abort or timeout (SIGTERM, then SIGKILL after a grace period). It never rejects: every failure is outcome data.
 *
 * @param request - Command, cwd, env, stdin text, signal and timeout.
 * @returns The captured outcome.
 */
export const defaultCliRunner: CliRunner = (request) =>
  new Promise<CliRunOutcome>((resolve) => {
    if (request.signal.aborted) {
      resolve({ exitCode: null, stdout: '', stderr: '', spawnError: 'aborted' });
      return;
    }
    // Never spread the whole server env: secrets such as DATABASE_URL
    // must not reach an agent CLI. Only the safe subset plus the
    // adapter's explicit entries pass.
    const env = buildChildEnv(process.env, request.env);
    let child: ReturnType<typeof spawn>;
    try {
      // `detached` puts the child in its own process group, so a kill
      // reaches grandchildren (MCP servers, backgrounded shell jobs)
      // too; killing only the leader would let them write past the
      // post-run sandbox snapshot.
      child = spawn(request.binary, request.args, {
        cwd: request.cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        detached: true,
      });
    } catch {
      resolve({ exitCode: null, stdout: '', stderr: '', spawnError: 'spawn failed' });
      return;
    }
    let stdout = '';
    let stderr = '';
    let spawnError: string | undefined;
    let settled = false;
    const finish = (outcome: CliRunOutcome): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutTimer);
      // The kill timer is deliberately not cleared here: the leader can
      // die on SIGTERM while a grandchild that ignores SIGTERM is still
      // in the group, and the scheduled SIGKILL must still reach it.
      request.signal.removeEventListener('abort', onAbort);
      resolve(outcome);
    };
    const signalGroup = (signal: NodeJS.Signals): void => {
      // Negative pid targets the whole detached process group; fall
      // back to the leader alone when the group is already gone.
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, signal);
          return;
        } catch {
          // Group already exited; the leader-only kill below is a no-op.
        }
      }
      try {
        child.kill(signal);
      } catch {
        // The process is gone; nothing left to signal.
      }
    };
    const killChild = (): void => {
      signalGroup('SIGTERM');
      // Not stored or cleared on finish: the leader may already be
      // gone while a SIGTERM-ignoring grandchild still needs SIGKILL.
      setTimeout(() => {
        signalGroup('SIGKILL');
      }, KILL_GRACE_MS);
    };
    const onAbort = (): void => {
      spawnError ??= 'aborted';
      killChild();
    };
    request.signal.addEventListener('abort', onAbort, { once: true });
    const timeoutTimer = setTimeout(
      () => {
        spawnError ??= 'timeout';
        killChild();
      },
      Math.max(1, request.timeoutMs),
    );
    // With every stream piped these are set; a missing stream means the
    // spawn options were refused, which is a spawn failure, not a crash.
    const stdoutStream = child.stdout;
    const stderrStream = child.stderr;
    const stdinStream = child.stdin;
    if (stdoutStream === null || stderrStream === null || stdinStream === null) {
      child.on('error', () => undefined);
      signalGroup('SIGKILL');
      finish({ exitCode: null, stdout: '', stderr: '', spawnError: 'spawn failed' });
      return;
    }
    stdoutStream.setEncoding('utf8');
    stderrStream.setEncoding('utf8');
    stdoutStream.on('data', (chunk: string) => {
      stdout = (stdout + chunk).slice(-MAX_CAPTURE_CHARS);
    });
    stderrStream.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-MAX_CAPTURE_CHARS);
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      finish({
        exitCode: null,
        stdout,
        stderr,
        spawnError: spawnError ?? error.code ?? 'spawn failed',
      });
    });
    child.on('close', (code: number | null) => {
      finish({
        exitCode: code,
        stdout,
        stderr,
        ...(spawnError === undefined ? {} : { spawnError }),
      });
    });
    // The child may exit before reading stdin; a broken pipe there must
    // not reject this promise, which the close handler settles instead.
    stdinStream.on('error', () => undefined);
    if (request.input !== undefined) {
      stdinStream.write(request.input);
    }
    stdinStream.end();
  });

/**
 * Invokes one short probe command (auth status, usage) through a runner
 * with a 15-second cap. Used by `available()` and `usage()` so tests can
 * drive those paths with recorded output. Never rejects.
 *
 * @param runner - Runner to invoke (real or fake).
 * @param request - Binary, args, cwd and env for the probe.
 * @returns The captured outcome.
 */
export async function invokeCli(
  runner: CliRunner,
  request: {
    binary: string;
    args: string[];
    cwd: string;
    env: Record<string, string | undefined>;
  },
): Promise<CliRunOutcome> {
  return runner({
    ...request,
    signal: new AbortController().signal,
    timeoutMs: 15_000,
  });
}
