import { readFile, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { AgentAdapter, AgentJob, AgentResult, UsageWindowKind } from '../adapter.js';
import {
  asRecord,
  buildAgentPrompt,
  defaultCliRunner,
  executeCliJob,
  existingProfileDir,
  invokeCli,
  jsonRecordsFromLines,
  numberField,
  parseJsonObject,
  resolveCliBinary,
  stringField,
} from './cli.js';
import type { CliOutputParse, CliRunner } from './cli.js';

/**
 * Options for {@link createCodexAdapter}. `homeDir` selects the profile
 * folders (`~/.codex-<account>`) and the default sessions folder, so
 * tests point both at temp folders.
 */
export interface CodexAdapterOptions {
  /** Codex executable name or path; defaults to `codex`. */
  binary?: string;
  /** Process runner; defaults to the real spawn runner. */
  runner?: CliRunner;
  /** User home folder for profile and session lookup. */
  homeDir?: string;
}

/** Human CLI name used in result summaries. */
const LABEL = 'Codex';

/** Codex rollout scan bounds, mirroring `scripts/usage.py` in the kit. */
const MAX_ROLLOUT_AGE_SECONDS = 8 * 24 * 3600;
const MAX_ROLLOUT_FILES = 400;
const ROLLOUT_TAIL_BYTES = 512 * 1024;

/** Codex `window_minutes` values mapped to contract window kinds. */
const CODEX_WINDOW_MINUTES: Readonly<Record<number, UsageWindowKind>> = {
  300: '5h',
  10080: 'week',
};

/**
 * Parses `codex exec --json` output: the last `agent_message` item is
 * the final message, and the last `turn.completed` usage carries the
 * token counts. An `error` event with no agent message is a failure.
 *
 * @param stdout - Captured CLI stdout (one JSON event per line).
 * @returns The final message and tokens, or a one-sentence failure.
 */
export function parseCodexOutput(stdout: string): CliOutputParse {
  let summary: string | undefined;
  let tokensIn: number | undefined;
  let tokensOut: number | undefined;
  for (const record of jsonRecordsFromLines(stdout)) {
    if (record.type === 'item.completed') {
      const item = asRecord(record.item);
      if (item?.type === 'agent_message') {
        const text = stringField(item, 'text');
        if (text !== undefined && text.trim() !== '') {
          summary = text;
        }
      }
    }
    if (record.type === 'turn.completed') {
      const usage = asRecord(record.usage);
      if (usage !== undefined) {
        tokensIn = numberField(usage, 'input_tokens') ?? tokensIn;
        tokensOut = numberField(usage, 'output_tokens') ?? tokensOut;
      }
    }
  }
  if (summary === undefined) {
    return { failure: `The ${LABEL} run finished without a readable final message.` };
  }
  return {
    summary,
    ...(tokensIn === undefined ? {} : { tokensIn }),
    ...(tokensOut === undefined ? {} : { tokensOut }),
  };
}

/**
 * One usage window read from a rollout, before account stamping.
 */
interface RolloutWindow {
  /** Contract window kind (`5h` or `week`). */
  window: UsageWindowKind;
  /** Percent used, as Codex reports it. */
  used: number;
  /** Reset time as epoch seconds. */
  resetsAtEpoch: number;
}

/**
 * Reads the usable windows of one `rate_limits` record, falling back to
 * nothing for windows Codex reports with null limits, like the kit does.
 *
 * @param limits - The `rate_limits` record from a token-count event.
 * @returns Windows for the primary (5h) and secondary (week) limits.
 */
function codexWindows(limits: Record<string, unknown>): RolloutWindow[] {
  const windows: RolloutWindow[] = [];
  for (const key of ['primary', 'secondary']) {
    const raw = asRecord(limits[key]);
    if (raw === undefined) {
      continue;
    }
    const minutes = raw.window_minutes;
    const window = typeof minutes === 'number' ? CODEX_WINDOW_MINUTES[minutes] : undefined;
    const used = numberField(raw, 'used_percent');
    const resetsAt = numberField(raw, 'resets_at');
    if (window !== undefined && used !== undefined && resetsAt !== undefined) {
      windows.push({ window, used, resetsAtEpoch: resetsAt });
    }
  }
  return windows;
}

/**
 * Resolves Codex's "try again at H:MM am/pm" retry clock to its next
 * occurrence in local time, in epoch seconds. Mirrors the kit reader so
 * an exhausted window reports the reset Codex itself announces.
 *
 * @param message - Usage-limit error message from the rollout.
 * @param limitEpoch - Epoch seconds of the limit event.
 * @returns Epoch seconds of the next retry time, or `undefined`.
 */
function parseRetryEpoch(message: string, limitEpoch: number): number | undefined {
  const match = /\btry\s+again\s+at\s+(1[0-2]|0?[1-9]):([0-5]\d)\s*([ap]m)\b/i.exec(message);
  if (match === null) {
    return undefined;
  }
  const hourText = match[1];
  const minuteText = match[2];
  const period = match[3];
  if (hourText === undefined || minuteText === undefined || period === undefined) {
    return undefined;
  }
  const reference = new Date(limitEpoch * 1000);
  const retry = new Date(reference);
  retry.setHours(
    (Number(hourText) % 12) + (period.toLowerCase() === 'pm' ? 12 : 0),
    Number(minuteText),
    0,
    0,
  );
  if (retry.getTime() / 1000 <= limitEpoch) {
    retry.setDate(retry.getDate() + 1);
  }
  return Math.floor(retry.getTime() / 1000);
}

/**
 * Finds rollout files under a sessions folder, newest first, bounded in
 * age and count exactly like the kit usage reader's scan.
 *
 * @param sessionsDir - Codex sessions folder.
 * @returns Rollout paths with their modification times, newest first.
 */
async function newestRollouts(
  sessionsDir: string,
): Promise<{ path: string; modifiedEpoch: number }[]> {
  const found: { path: string; modifiedEpoch: number }[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const absolute = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(absolute);
      } else if (
        entry.isFile() &&
        entry.name.startsWith('rollout-') &&
        entry.name.endsWith('.jsonl')
      ) {
        try {
          const info = await stat(absolute);
          found.push({ path: absolute, modifiedEpoch: Math.floor(info.mtimeMs / 1000) });
        } catch {
          // A rollout vanishing mid-scan is skipped, never fatal.
        }
      }
    }
  };
  await walk(sessionsDir);
  const now = Math.floor(Date.now() / 1000);
  return found
    .filter((rollout) => now - rollout.modifiedEpoch <= MAX_ROLLOUT_AGE_SECONDS)
    .sort((a, b) => b.modifiedEpoch - a.modifiedEpoch)
    .slice(0, MAX_ROLLOUT_FILES);
}

/**
 * Reads one rollout's newest quota snapshot and usage-limit error from
 * its tail, without trusting any line shape (rolls cross a file
 * boundary, so every line is parsed defensively).
 *
 * @param path - Rollout JSONL path.
 * @param modifiedEpoch - File modification epoch seconds (event fallback).
 * @returns The newest usable windows and limit error, when present.
 */
async function rolloutSnapshot(
  path: string,
  modifiedEpoch: number,
): Promise<
  | {
      quotaEpoch: number;
      windows: RolloutWindow[];
      limit?: { epoch: number; message: string };
    }
  | undefined
> {
  let tail: string;
  try {
    const content = await readFile(path);
    tail = content.subarray(Math.max(0, content.length - ROLLOUT_TAIL_BYTES)).toString('utf8');
  } catch {
    return undefined;
  }
  let quota: { epoch: number; windows: RolloutWindow[] } | undefined;
  let limit: { epoch: number; message: string } | undefined;
  const lines = tail.split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (line === undefined || (!line.includes('"rate_limits"') && !line.includes('"error"'))) {
      continue;
    }
    const event = parseJsonObject(line);
    const payload = event === undefined ? undefined : asRecord(event.payload);
    if (event === undefined || payload === undefined || event.type !== 'event_msg') {
      continue;
    }
    const timestamp = stringField(event, 'timestamp');
    const parsed = timestamp === undefined ? Number.NaN : Date.parse(timestamp) / 1000;
    const eventEpoch = Number.isFinite(parsed) ? Math.floor(parsed) : modifiedEpoch;
    const limits = asRecord(payload.rate_limits);
    if (limits !== undefined && (quota === undefined || quota.windows.length === 0)) {
      const windows = codexWindows(limits);
      if (windows.length > 0 || quota === undefined) {
        quota = { epoch: eventEpoch, windows };
      }
    }
    const error = asRecord(payload.error);
    if (limit === undefined && error !== undefined) {
      const message = stringField(error, 'message') ?? '';
      if (
        error.codex_error_info === 'usage_limit_exceeded' ||
        message.toLowerCase().includes('usage limit')
      ) {
        limit = { epoch: eventEpoch, message };
      }
    }
    if (quota !== undefined && quota.windows.length > 0 && limit !== undefined) {
      break;
    }
  }
  if (quota === undefined && limit === undefined) {
    return undefined;
  }
  return {
    quotaEpoch: quota?.epoch ?? limit?.epoch ?? modifiedEpoch,
    windows: quota?.windows ?? [],
    ...(limit === undefined ? {} : { limit }),
  };
}

/**
 * Applies a still-active usage limit to the sampled windows: the limited
 * window reads 100% used until its retry time, like the kit reader.
 *
 * @param windows - Sampled rollout windows (mutated copy).
 * @param limit - Newest usage-limit error of the rollout.
 * @param quotaEpoch - Epoch seconds of the quota snapshot.
 */
function applyUsageLimit(
  windows: RolloutWindow[],
  limit: { epoch: number; message: string },
  quotaEpoch: number,
): void {
  const retry = parseRetryEpoch(limit.message, limit.epoch);
  const now = Math.floor(Date.now() / 1000);
  if (retry !== undefined && retry <= now) {
    return;
  }
  const window: UsageWindowKind =
    retry !== undefined && retry - limit.epoch > 6 * 3600 ? 'week' : '5h';
  const existing = windows.find((candidate) => candidate.window === window);
  const resetsAtEpoch =
    retry ??
    (existing !== undefined && existing.resetsAtEpoch > quotaEpoch
      ? existing.resetsAtEpoch
      : limit.epoch + 5 * 3600);
  if (existing !== undefined) {
    existing.used = 100;
    existing.resetsAtEpoch = resetsAtEpoch;
  } else {
    windows.push({ window, used: 100, resetsAtEpoch });
  }
}

/**
 * Creates the Codex adapter: `codex exec` headless in the job sandbox
 * with the OS `workspace-write` sandbox (writes stay in the sandbox),
 * approvals off, the `--json` event stream parsed for the final agent
 * message and token usage. The scoped MCP server is configured through
 * `-c mcp_servers.cutroom.*` config overrides. A named account runs
 * under its `CODEX_HOME` profile folder when it exists. Usage windows
 * are read from Codex session rollouts the way the kit `usage.py` does.
 *
 * @param options - Binary, runner and home overrides.
 * @returns The Codex adapter, ready for the agent runner.
 */
export function createCodexAdapter(options: CodexAdapterOptions = {}): AgentAdapter {
  const binary = resolveCliBinary(options.binary, 'codex', LABEL);
  const runner = options.runner ?? defaultCliRunner;
  const homeDir = options.homeDir ?? homedir();
  const accountEnv = async (account: string): Promise<Record<string, string | undefined>> => {
    const profile = await existingProfileDir(homeDir, account, '.codex-');
    return profile === undefined ? {} : { CODEX_HOME: profile };
  };
  const codexHomeFor = async (account: string): Promise<string> => {
    const profile = await existingProfileDir(homeDir, account, '.codex-');
    if (profile !== undefined) {
      return profile;
    }
    if ((account === '' || account === 'default' || account === 'main') && process.env.CODEX_HOME) {
      return process.env.CODEX_HOME;
    }
    return join(homeDir, '.codex');
  };
  return {
    name: 'codex',
    available: async () => {
      const outcome = await invokeCli(runner, {
        binary,
        args: ['login', 'status'],
        cwd: homeDir,
        env: {},
      });
      if (outcome.spawnError !== undefined) {
        return { ok: false, reason: `The ${LABEL} run could not start (${outcome.spawnError}).` };
      }
      // Login status names the account; only its exit code is read.
      return outcome.exitCode === 0
        ? { ok: true }
        : { ok: false, reason: `${LABEL} is not signed in.` };
    },
    // The newest rollout's windows answer for the requested account.
    // Rollouts carry a provider account id the ladder does not know, so
    // per-account selection waits for the kit account map to become a
    // Cutroom-owned config (P12.04); until then the sample is stamped
    // with the requested account name.
    usage: async (account: string) => {
      const sessionsDir = join(await codexHomeFor(account), 'sessions');
      const effectiveAccount = account === '' ? 'default' : account;
      for (const rollout of await newestRollouts(sessionsDir)) {
        const snapshot = await rolloutSnapshot(rollout.path, rollout.modifiedEpoch);
        if (snapshot === undefined) {
          continue;
        }
        const windows = snapshot.windows.map((window) => ({ ...window }));
        if (
          snapshot.limit !== undefined &&
          (windows.length === 0 || snapshot.limit.epoch >= snapshot.quotaEpoch)
        ) {
          applyUsageLimit(windows, snapshot.limit, snapshot.quotaEpoch);
        }
        const sampledAt = new Date(snapshot.quotaEpoch * 1000).toISOString();
        return windows.map((window) => ({
          account: effectiveAccount,
          provider: 'codex',
          window: window.window,
          used: window.used,
          limit: 100,
          resetsAt: new Date(window.resetsAtEpoch * 1000).toISOString(),
          sampledAt,
        }));
      }
      return [];
    },
    run: async (job: AgentJob, signal: AbortSignal): Promise<AgentResult> => {
      const prompt = buildAgentPrompt(job);
      const mcpArgs = JSON.stringify(job.mcp.args);
      const mcpCommand = JSON.stringify(job.mcp.command);
      return executeCliJob(job, signal, LABEL, runner, {
        binary,
        args: [
          'exec',
          '--cd',
          job.sandboxDir,
          '--skip-git-repo-check',
          '--sandbox',
          'workspace-write',
          '-c',
          'approval_policy="never"',
          '-c',
          'sandbox_workspace_write.network_access=false',
          '-c',
          `mcp_servers.cutroom.command=${mcpCommand}`,
          '-c',
          `mcp_servers.cutroom.args=${mcpArgs}`,
          '-m',
          job.model,
          '--json',
          '-',
        ],
        env: await accountEnv(job.account),
        input: prompt,
        parse: (outcome) => parseCodexOutput(outcome.stdout),
      });
    },
  };
}
