import { createHash } from 'node:crypto';
import { mkdir, readFile, readlink, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';

import type { AgentJob, AgentResult } from '../adapter.js';
import { sandboxPathProblem } from '../result.js';
import type { CliJobSpec, CliRunner, SandboxFile } from './cli-types.js';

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
    'You are an agent working on one Cutwright edit station.',
    `Role: ${job.role}${job.station === undefined ? '' : ` (station: ${job.station})`}.`,
    `Working directory: ${job.sandboxDir}`,
    'That directory is the only place you may write. Change files only there.',
    `An MCP server named "cutwright" is configured for this job: ${[job.mcp.command, ...job.mcp.args].join(' ')}. Use it for Cutwright actions, and report problems you cannot fix through it.`,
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
