import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  lstat,
  mkdir,
  readFile,
  readlink,
  readdir,
  rm,
  rmdir,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';

import { CutroomError, finding } from '@cutroom/core';
import type { UsageWindow, UsageWindowKind, AgentJob, AgentResult } from '../adapter.js';
import { sandboxPathProblem } from '../result.js';

/**
 * Shared machinery for the real CLI adapters (P12.02, `architecture.md`
 * section 14): one spawn runner with timeout and abort handling, the
 * prompt built from the job bundle, a sandbox snapshot diff that finds
 * the files a run changed, and the run skeleton every adapter shares.
 *
 * Each adapter supplies only what differs between CLIs: its argv and
 * env, its output parser, its availability probe and its usage reader.
 * Operational failures (missing binary, nonzero exit, unreadable final
 * message) come back as a `failed` {@link AgentResult} so the job runner
 * fails the job through the queue; nothing here prints or echoes raw CLI
 * stderr or stdout into a summary, because CLI output can carry account
 * details. A caller bug (an empty binary name) throws `CR-E1104`.
 */

/**
 * One command execution request handed to a {@link CliRunner}.
 */
export interface CliRunRequest {
  /** Executable name or path to spawn. */
  binary: string;
  /** Arguments in spawn order. */
  args: string[];
  /** Working directory; adapters run inside the job sandbox. */
  cwd: string;
  /**
   * Explicit environment entries on top of the safe process-env subset
   * ({@link isSafeInheritedEnvName}); `undefined` unsets a name. Only
   * these and the safe subset reach the child.
   */
  env: Record<string, string | undefined>;
  /** Text written to stdin before it closes, when the CLI reads a prompt there. */
  input?: string;
  /** Abort signal from the job runner; aborting kills the process. */
  signal: AbortSignal;
  /** Hard kill limit in milliseconds, enforced by the default runner. */
  timeoutMs: number;
}

/**
 * One captured command outcome. `spawnError` names why no exit code
 * exists (`ENOENT`, `aborted`, `timeout`), never raw CLI output.
 */
export interface CliRunOutcome {
  /** Process exit code, or `null` when killed or never started. */
  exitCode: number | null;
  /** Captured stdout (tail-capped by the default runner). */
  stdout: string;
  /** Captured stderr (tail-capped by the default runner). */
  stderr: string;
  /** Spawn failure kind such as `ENOENT`, `aborted` or `timeout`. */
  spawnError?: string;
}

/**
 * Runs one command. The default runner spawns a real process; tests
 * inject a recording fake that plays back recorded CLI output.
 */
export type CliRunner = (request: CliRunRequest) => Promise<CliRunOutcome>;

/**
 * What an adapter parser read from one CLI run: the final message and
 * the token counts when the CLI reports them. A `failure` instead names
 * why no final message could be read, in one credential-free sentence.
 */
export type CliOutputParse =
  { summary: string; tokensIn?: number; tokensOut?: number } | { failure: string };

/**
 * One file an adapter stages into the sandbox before the run (an MCP
 * config the CLI reads from its working directory) and removes again
 * after it. Staged files never count as agent changes.
 */
export interface SandboxFile {
  /** Sandbox-relative path, validated like a changed file path. */
  path: string;
  /** Full file content to write before the run. */
  content: string;
}

/**
 * Everything one adapter needs to run a job through {@link executeCliJob}.
 */
export interface CliJobSpec {
  /** Executable to spawn. */
  binary: string;
  /** Arguments in spawn order. */
  args: string[];
  /**
   * Explicit environment entries for the run (account profile
   * selection); the child sees only these plus the safe process-env
   * subset.
   */
  env: Record<string, string | undefined>;
  /** Prompt on stdin, when the CLI reads it there instead of argv. */
  input?: string;
  /** MCP config files staged into the sandbox for this run only. */
  sandboxFiles?: readonly SandboxFile[];
  /** Parses the captured output into a final message or a failure. */
  parse: (outcome: CliRunOutcome) => CliOutputParse;
}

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
 * @throws {CutroomError} `CR-E1104` when the given name is blank.
 */
export function resolveCliBinary(
  value: string | undefined,
  fallback: string,
  label: string,
): string {
  if (value?.trim() === '') {
    throw new CutroomError(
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

/**
 * Narrows untrusted JSON output to a plain record, when it is one.
 *
 * @param value - Parsed JSON value from a CLI boundary.
 * @returns The record, or `undefined` for arrays and scalars.
 */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Reads one string field of a JSON record, or `undefined` when absent
 * or not a string. Parsers treat CLI output as boundary data.
 *
 * @param record - JSON record to read.
 * @param key - Field name.
 * @returns The string value, or `undefined`.
 */
export function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value: unknown = record[key];
  return typeof value === 'string' ? value : undefined;
}

/**
 * Reads one finite number field of a JSON record, or `undefined`.
 *
 * @param record - JSON record to read.
 * @param key - Field name.
 * @returns The number value, or `undefined`.
 */
export function numberField(record: Record<string, unknown>, key: string): number | undefined {
  const value: unknown = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Parses one JSON text into a record, or `undefined` when the text is
 * not a JSON object.
 *
 * @param text - CLI stdout to parse.
 * @returns The record, or `undefined`.
 */
export function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(text) as unknown);
  } catch {
    return undefined;
  }
}

/**
 * Parses JSON-lines CLI output (one event per line) into records,
 * skipping blank and unparsable lines, which partial final lines can be.
 *
 * @param text - CLI stdout with one JSON event per line.
 * @returns The parsed records in output order.
 */
export function jsonRecordsFromLines(text: string): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') {
      continue;
    }
    const record = parseJsonObject(line);
    if (record !== undefined) {
      records.push(record);
    }
  }
  return records;
}

/**
 * Builds the prompt every real adapter sends: the role and station, the
 * bundle files and notes to read, the scoped MCP server, and the rule
 * that the sandbox is the only writable place. The final message is the
 * summary the result reports, so the prompt asks for a short one.
 *
 * @param job - The agent job being run.
 * @returns The prompt text for the CLI.
 */
export function buildAgentPrompt(job: AgentJob): string {
  const lines: string[] = [
    'You are an agent working on one Cutroom edit station.',
    `Role: ${job.role}${job.station === undefined ? '' : ` (station: ${job.station})`}.`,
    `Working directory: ${job.sandboxDir}`,
    'That directory is the only place you may write. Change files only there.',
    `An MCP server named "cutroom" is configured for this job: ${[job.mcp.command, ...job.mcp.args].join(' ')}. Use it for Cutroom actions, and report problems you cannot fix through it.`,
    '',
    'Read first:',
    `- Skill: ${job.bundle.skill}`,
    `- Playbook section: ${job.bundle.playbook}`,
    `- Preset: ${job.bundle.preset}`,
  ];
  lines.push(
    job.bundle.examples.length > 0
      ? `- Examples: ${job.bundle.examples.join(', ')}`
      : '- Examples: none',
  );
  if (job.bundle.transcript !== undefined) {
    lines.push(`- Transcript: ${job.bundle.transcript}`);
  }
  lines.push(
    job.bundle.stills.length > 0
      ? `- Stills at the noted ranges: ${job.bundle.stills.join(', ')}`
      : '- Stills: none',
  );
  if (job.bundle.notes.length > 0) {
    lines.push(
      '',
      'Notes:',
      ...job.bundle.notes.map((note) => {
        const where =
          note.ref !== undefined
            ? `${note.scope} ${note.ref}`
            : note.startFrame !== undefined
              ? `${note.scope} frame ${String(note.startFrame)}`
              : note.scope;
        return `- (${where}) ${note.text}`;
      }),
    );
  }
  if (job.bundle.findings.length > 0) {
    lines.push(
      '',
      'Current findings:',
      ...job.bundle.findings.map((item) => `- ${item.code}: ${item.message}`),
    );
  }
  lines.push(
    '',
    'Make the smallest change that drafts or revises this station well, addressing the notes and findings above.',
    'End with one short final message (two or three sentences) summarizing what you changed, or that nothing needed changing.',
  );
  return lines.join('\n');
}

/**
 * Hashes every regular file under a sandbox, keyed by clean
 * sandbox-relative path (`/` separators). The `.git` folder is skipped
 * because a sandbox copy never carries history an agent should report.
 * Symlinks hash their target text, so retargeting one counts as a change.
 *
 * @param sandboxDir - Sandbox folder to snapshot.
 * @param exclude - Sandbox-relative paths to leave out (staged MCP configs).
 * @returns Map from relative path to sha256 of the content.
 */
export async function snapshotSandbox(
  sandboxDir: string,
  exclude: ReadonlySet<string>,
): Promise<Map<string, string>> {
  const snapshot = new Map<string, string>();
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const absolute = join(dir, entry.name);
      const rel = relative(sandboxDir, absolute).split('\\').join('/');
      if (rel === '.git' || rel.startsWith('.git/')) {
        continue;
      }
      if (entry.isDirectory()) {
        await walk(absolute);
      } else if (entry.isSymbolicLink()) {
        if (!exclude.has(rel)) {
          snapshot.set(rel, `link:${await readlink(absolute)}`);
        }
      } else if (entry.isFile() && !exclude.has(rel)) {
        const content = await readFile(absolute);
        snapshot.set(rel, createHash('sha256').update(content).digest('hex'));
      }
    }
  };
  await walk(sandboxDir);
  return snapshot;
}

/**
 * Lists sandbox-relative paths added, removed or content-changed between
 * two snapshots, sorted so results are stable across runs.
 *
 * @param before - Snapshot taken before the run.
 * @param after - Snapshot taken after the run.
 * @returns Sorted changed paths.
 */
export function changedFilesSince(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
): string[] {
  const changed: string[] = [];
  for (const [path, hash] of after) {
    if (before.get(path) !== hash) {
      changed.push(path);
    }
  }
  for (const path of before.keys()) {
    if (!after.has(path)) {
      changed.push(path);
    }
  }
  return changed.sort();
}

/**
 * Stages MCP config files into the sandbox, creating parent folders.
 *
 * @param sandboxDir - Job sandbox folder.
 * @param files - Files to write, in order.
 */
async function writeSandboxFiles(sandboxDir: string, files: readonly SandboxFile[]): Promise<void> {
  for (const file of files) {
    const problem = sandboxPathProblem(file.path);
    if (problem !== undefined) {
      throw new Error(problem);
    }
    const destination = join(sandboxDir, ...file.path.split('/'));
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, file.content, 'utf8');
  }
}

/**
 * Removes staged sandbox files and any parent folder left empty, so a
 * run leaves the sandbox exactly as the agent left it.
 *
 * @param sandboxDir - Job sandbox folder.
 * @param files - Files staged before the run.
 */
async function removeSandboxFiles(
  sandboxDir: string,
  files: readonly SandboxFile[],
): Promise<void> {
  for (const file of files) {
    const destination = join(sandboxDir, ...file.path.split('/'));
    await rm(destination, { force: true });
    let parent = dirname(destination);
    while (parent !== sandboxDir && parent.startsWith(sandboxDir)) {
      try {
        await rmdir(parent);
      } catch {
        break;
      }
      parent = dirname(parent);
    }
  }
}

/**
 * A token count worth reporting: a nonnegative whole number. Parsers
 * read counts from CLI output, so anything else is dropped, not trusted.
 *
 * @param value - Count an adapter parser read.
 * @returns The count, or `undefined` when unusable.
 */
function usableTokenCount(value: number | undefined): number | undefined {
  return value !== undefined && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Runs one real CLI job end to end: stage the MCP configs, snapshot the
 * sandbox, spawn the CLI under its time limit, snapshot again, and turn
 * the outcome into an {@link AgentResult}. Every operational failure is
 * a `failed` result with a one-sentence, credential-free summary, so the
 * job runner reports it through the queue like any adapter failure.
 *
 * @param job - The agent job to run.
 * @param signal - Caller abort signal (the runner aborts at `maxSeconds`).
 * @param label - Human CLI name for summaries, for example `Codex`.
 * @param runner - Process runner (real spawn by default; fake in tests).
 * @param spec - Adapter argv, env, staged files and output parser.
 * @returns The validated-by-contract agent result.
 */
export async function executeCliJob(
  job: AgentJob,
  signal: AbortSignal,
  label: string,
  runner: CliRunner,
  spec: CliJobSpec,
): Promise<AgentResult> {
  const failed = (summary: string): AgentResult => ({
    outcome: 'failed',
    changedFiles: [],
    summary,
    reportEvents: [],
  });
  if (signal.aborted) {
    return failed(`Aborted before the ${label} run started.`);
  }
  const sandboxFiles = spec.sandboxFiles ?? [];
  const exclude = new Set(sandboxFiles.map((file) => file.path));
  let before: Map<string, string>;
  try {
    await writeSandboxFiles(job.sandboxDir, sandboxFiles);
    before = await snapshotSandbox(job.sandboxDir, exclude);
  } catch {
    return failed(`The ${label} run could not be prepared in the sandbox.`);
  }
  try {
    const outcome = await runner({
      binary: spec.binary,
      args: spec.args,
      cwd: job.sandboxDir,
      env: spec.env,
      ...(spec.input === undefined ? {} : { input: spec.input }),
      signal,
      timeoutMs: job.maxSeconds * 1000,
    });
    if (outcome.spawnError !== undefined) {
      if (outcome.spawnError === 'timeout') {
        return failed(`The ${label} run timed out after ${String(job.maxSeconds)} seconds.`);
      }
      if (outcome.spawnError === 'aborted') {
        return failed(`The ${label} run was aborted.`);
      }
      return failed(`The ${label} run could not start (${outcome.spawnError}).`);
    }
    if (outcome.exitCode === null) {
      return failed(`The ${label} run was killed before it finished.`);
    }
    if (outcome.exitCode !== 0) {
      return failed(`The ${label} run exited with code ${String(outcome.exitCode)}.`);
    }
    const parsed = spec.parse(outcome);
    if ('failure' in parsed) {
      return failed(parsed.failure);
    }
    const summary = parsed.summary.trim().slice(0, 1000);
    if (summary === '') {
      return failed(`The ${label} run finished without a readable final message.`);
    }
    let after: Map<string, string>;
    try {
      after = await snapshotSandbox(job.sandboxDir, exclude);
    } catch {
      return failed(`The ${label} run could not be checked in the sandbox.`);
    }
    const changedFiles = changedFilesSince(before, after);
    const tokensIn = usableTokenCount(parsed.tokensIn);
    const tokensOut = usableTokenCount(parsed.tokensOut);
    return {
      outcome: changedFiles.length > 0 ? 'changed' : 'no-change',
      changedFiles,
      summary,
      ...(tokensIn === undefined ? {} : { tokensIn }),
      ...(tokensOut === undefined ? {} : { tokensOut }),
      reportEvents: [],
    };
  } finally {
    await removeSandboxFiles(job.sandboxDir, sandboxFiles);
  }
}

/**
 * Cache labels the kit usage popup writes, mapped to contract windows.
 * `5-hour` and `weekly` are the labels `scripts/usage.py` stores.
 */
const CACHE_WINDOW_KINDS: Readonly<Record<string, UsageWindowKind>> = {
  '5-hour': '5h',
  '5h': '5h',
  day: 'day',
  weekly: 'week',
  week: 'week',
};

/**
 * Reads usage windows from one kit usage-cache JSON text
 * (`{updated, windows:[{label, percent, resets_at}]}` with epoch-second
 * times), the files `scripts/usage.py` statusline writes for Claude and
 * agy. Percent-used becomes `used` against a limit of 100. Unreadable
 * caches and malformed entries yield no windows, never an exception.
 *
 * @param text - Cache file content.
 * @param account - Account name to stamp on each window.
 * @param provider - Adapter name to stamp on each window.
 * @returns The valid windows, in cache order.
 */
export function usageWindowsFromCache(
  text: string,
  account: string,
  provider: string,
): UsageWindow[] {
  const root = parseJsonObject(text);
  if (root === undefined) {
    return [];
  }
  const updated = numberField(root, 'updated');
  const sampledAt =
    updated === undefined ? new Date().toISOString() : new Date(updated * 1000).toISOString();
  const rawWindows: unknown = root.windows;
  if (!Array.isArray(rawWindows)) {
    return [];
  }
  const windows: UsageWindow[] = [];
  for (const raw of rawWindows) {
    const entry = asRecord(raw);
    if (entry === undefined) {
      continue;
    }
    const label = stringField(entry, 'label');
    const window = label === undefined ? undefined : CACHE_WINDOW_KINDS[label];
    const percent = numberField(entry, 'percent');
    const resetsAtEpoch = numberField(entry, 'resets_at');
    if (window === undefined || percent === undefined || resetsAtEpoch === undefined) {
      continue;
    }
    windows.push({
      account,
      provider,
      window,
      used: percent,
      limit: 100,
      resetsAt: new Date(resetsAtEpoch * 1000).toISOString(),
      sampledAt,
    });
  }
  return windows;
}

/**
 * Reads one usage-cache file when present, returning no windows when it
 * is missing or unreadable. A cache is a convenience sample, so absence
 * is a normal state before a tool's first turn, not an error.
 *
 * @param path - Cache file path.
 * @param account - Account name to stamp on each window.
 * @param provider - Adapter name to stamp on each window.
 * @returns The cached windows, or an empty list.
 */
export async function usageWindowsFromCacheFile(
  path: string,
  account: string,
  provider: string,
): Promise<UsageWindow[]> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    return [];
  }
  return usageWindowsFromCache(text, account, provider);
}

/**
 * The default kit usage-cache folder: `agent-kit/usage` under
 * `XDG_STATE_HOME`, or `~/.local/state` when that is unset. This is the
 * folder `scripts/usage.py` writes its per-account caches into.
 *
 * @param stateDir - State home override from adapter options, when given.
 * @param homeDir - User home used when no state home is known.
 * @returns The usage cache folder path.
 */
export function usageCacheDir(stateDir: string | undefined, homeDir: string): string {
  const base = stateDir ?? process.env.XDG_STATE_HOME ?? join(homeDir, '.local', 'state');
  return join(base, 'agent-kit', 'usage');
}

/**
 * Account names that mean the CLI's own signed-in default profile, so no
 * profile folder switch applies. Anything else names a profile folder
 * the user created (`.claude-<name>`, `.codex-<name>`, `.agy-<name>`),
 * the convention the kit account tooling uses.
 */
const DEFAULT_ACCOUNTS: ReadonlySet<string> = new Set(['', 'default', 'main']);

/**
 * Whether an account name means the CLI's own signed-in default
 * profile (`''`, `default` or `main`), so no profile folder applies.
 * The kit writes the default Claude usage cache as `claude-default.json`
 * and this package treats `main` as default for runs, so all three
 * names must resolve the same way everywhere.
 *
 * @param account - Account name from the ladder step.
 * @returns Whether the account is the default profile.
 */
export function isDefaultAccount(account: string): boolean {
  return DEFAULT_ACCOUNTS.has(account);
}

/**
 * Finds the existing profile folder for a named account, for example
 * `~/.claude-work` for account `work`. Returns `undefined` for the
 * default profile and when the folder does not exist, so the CLI keeps
 * its own default sign-in instead of failing on a missing profile.
 *
 * @param homeDir - User home folder.
 * @param account - Account name from the ladder step.
 * @param prefix - Profile folder prefix including the dot, for example `.claude-`.
 * @returns The profile folder path, or `undefined` to use the default.
 */
export async function existingProfileDir(
  homeDir: string,
  account: string,
  prefix: string,
): Promise<string | undefined> {
  if (DEFAULT_ACCOUNTS.has(account)) {
    return undefined;
  }
  const profile = join(homeDir, `${prefix}${account}`);
  try {
    const info = await stat(profile);
    return info.isDirectory() ? profile : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The expected profile folder of a named account when it does not
 * exist, for example `~/.claude-work` for account `work`. A named
 * ladder account with no folder must fail the run (and sample no
 * usage) instead of silently falling back to the default sign-in,
 * which would burn and meter the wrong account. Returns `undefined`
 * for the default profile, which needs no folder.
 *
 * @param homeDir - User home folder.
 * @param account - Account name from the ladder step.
 * @param prefix - Profile folder prefix including the dot, for example `.claude-`.
 * @returns The missing profile folder path, or `undefined` when the account may run.
 */
export async function missingNamedProfile(
  homeDir: string,
  account: string,
  prefix: string,
): Promise<string | undefined> {
  if (DEFAULT_ACCOUNTS.has(account)) {
    return undefined;
  }
  const existing = await existingProfileDir(homeDir, account, prefix);
  return existing === undefined ? join(homeDir, `${prefix}${account}`) : undefined;
}

/**
 * Command prefixes no sandbox agent may run, copied from the kit's
 * write-mode deny list (`scripts/worker_access.py` `DENIED_COMMANDS`):
 * history-rewriting and publishing git verbs plus privilege and remote
 * tools. Deny beats allow on every CLI that takes these rules.
 */
export const KIT_DENIED_COMMANDS: readonly string[] = [
  'git commit',
  'git push',
  'git reset',
  'git checkout',
  'git switch',
  'git stash',
  'git clean',
  'git rebase',
  'git merge',
  'git branch -D',
  'git worktree',
  'git tag',
  'sudo',
  'su',
  'ssh',
  'scp',
  'rsync',
  'docker',
  'kubectl',
  'gh',
  'glab',
];

/** Git verbs denied in `git -C <sandbox> <verb>` form, mirroring the kit list. */
const KIT_DENIED_GIT_VERBS: readonly string[] = [
  'commit',
  'push',
  'reset',
  'checkout',
  'switch',
  'stash',
  'clean',
  'rebase',
  'merge',
  'branch -D',
  'worktree',
  'tag',
];

/**
 * Every denied command prefix for one sandbox: the kit list plus each
 * denied verb addressed at the sandbox with `git -C`, which the plain
 * prefixes do not cover. Claude and agy both take prefix rules, so
 * this one list feeds `--disallowedTools` and agy `permissions.deny`.
 *
 * @param sandboxDir - Job sandbox folder.
 * @returns Denied command prefixes, in kit order.
 */
export function deniedCommandPrefixes(sandboxDir: string): string[] {
  return [
    ...KIT_DENIED_COMMANDS,
    ...KIT_DENIED_GIT_VERBS.map((verb) => `git -C ${sandboxDir} ${verb}`),
  ];
}

/**
 * The kit accounts state folder (`agent-kit/accounts` under the state
 * home), holding `codex-accounts.json`, the map from Codex
 * `creator_account_id` values to account names that
 * `scripts/accounts.py` maintains.
 *
 * @param stateDir - State home override from adapter options, when given.
 * @param homeDir - User home used when no state home is known.
 * @returns The accounts state folder path.
 */
export function kitAccountsDir(stateDir: string | undefined, homeDir: string): string {
  const base = stateDir ?? process.env.XDG_STATE_HOME ?? join(homeDir, '.local', 'state');
  return join(base, 'agent-kit', 'accounts');
}

/**
 * Whether a signal has aborted by now, read through a helper so a second
 * read after an await is not narrowed away by an earlier check.
 *
 * @param signal - Signal to read.
 * @returns Whether the signal has aborted.
 */
export function signalAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

/**
 * Guards a folder path that an adapter walks (for example Codex session
 * folders) so a missing folder is an empty list, not an exception.
 *
 * @param candidate - Folder path to check.
 * @returns Whether the path is an existing directory.
 */
export async function isDirectory(candidate: string): Promise<boolean> {
  try {
    return (await lstat(candidate)).isDirectory();
  } catch {
    return false;
  }
}
