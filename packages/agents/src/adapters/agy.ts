import { homedir } from 'node:os';
import { join } from 'node:path';

import type {
  AgentAdapter,
  AgentJob,
  AgentResult,
  UsageWindow,
  UsageWindowKind,
} from '../adapter.js';
import {
  asRecord,
  buildAgentPrompt,
  defaultCliRunner,
  deniedCommandPrefixes,
  executeCliJob,
  existingProfileDir,
  invokeCli,
  missingNamedProfile,
  numberField,
  parseJsonObject,
  resolveCliBinary,
  stringField,
  usageCacheDir,
  usageWindowsFromCacheFile,
} from './cli.js';
import type { CliOutputParse, CliRunner } from './cli.js';

/**
 * Options for {@link createAgyAdapter}. `homeDir` selects the account
 * home folders (`~/.agy-<account>`) and `stateDir` the kit usage-cache
 * folder, so tests point both at temp folders.
 */
export interface AgyAdapterOptions {
  /** Antigravity executable name or path; defaults to `agy`. */
  binary?: string;
  /** Process runner; defaults to the real spawn runner. */
  runner?: CliRunner;
  /** User home folder for account lookup; defaults to the OS home. */
  homeDir?: string;
  /** State home holding `agent-kit/usage`; defaults to XDG state. */
  stateDir?: string;
}

/** Human CLI name used in result summaries. */
const LABEL = 'Antigravity (agy)';

/** Usage bucket window ids `agy usage` reports, mapped to contract kinds. */
const BUCKET_WINDOW_KINDS: Readonly<Record<string, UsageWindowKind>> = {
  '5h': '5h',
  '5-hour': '5h',
  day: 'day',
  weekly: 'week',
  week: 'week',
};

/**
 * Parses one `agy -p --output-format json` envelope: `response` is the
 * final message and `usage` carries the token counts. Any status other
 * than `SUCCESS` is a failure, and the response text of a failed run is
 * never echoed into the summary.
 *
 * @param stdout - Captured CLI stdout (one JSON envelope).
 * @returns The final message and tokens, or a one-sentence failure.
 */
export function parseAgyOutput(stdout: string): CliOutputParse {
  const envelope = parseJsonObject(stdout);
  if (envelope === undefined) {
    return { failure: `The ${LABEL} run finished without a readable final message.` };
  }
  if (envelope.status !== 'SUCCESS') {
    return { failure: `The ${LABEL} run reported an error.` };
  }
  const summary = stringField(envelope, 'response');
  if (summary === undefined || summary.trim() === '') {
    return { failure: `The ${LABEL} run finished without a readable final message.` };
  }
  const usage = asRecord(envelope.usage);
  const tokensIn = usage === undefined ? undefined : numberField(usage, 'input_tokens');
  const tokensOut = usage === undefined ? undefined : numberField(usage, 'output_tokens');
  return {
    summary,
    ...(tokensIn === undefined ? {} : { tokensIn }),
    ...(tokensOut === undefined ? {} : { tokensOut }),
  };
}

/**
 * Parses the `command.data.groups[].buckets[]` section of a recorded or
 * live `agy usage --output-format json` envelope into usage windows.
 * Buckets without a reset time cannot become a window (the contract
 * requires one) and are skipped. Used percent is `1 - remaining`.
 *
 * @param envelope - Parsed usage envelope record.
 * @param account - Account name to stamp on each window.
 * @param sampledAt - ISO time the sample was taken.
 * @returns The valid windows, in envelope order.
 */
function agyUsageWindows(
  envelope: Record<string, unknown>,
  account: string,
  sampledAt: string,
): UsageWindow[] {
  const command = asRecord(envelope.command);
  const data = command === undefined ? undefined : asRecord(command.data);
  const groups: unknown = data?.groups;
  if (!Array.isArray(groups)) {
    return [];
  }
  const windows: UsageWindow[] = [];
  for (const rawGroup of groups) {
    const group = asRecord(rawGroup);
    const buckets: unknown = group?.buckets;
    if (group === undefined || !Array.isArray(buckets)) {
      continue;
    }
    for (const rawBucket of buckets) {
      const bucket = asRecord(rawBucket);
      if (bucket === undefined) {
        continue;
      }
      const windowId = stringField(bucket, 'window');
      const window = windowId === undefined ? undefined : BUCKET_WINDOW_KINDS[windowId];
      const remaining = numberField(bucket, 'remaining_fraction');
      const resetTime = stringField(bucket, 'reset_time');
      if (
        window === undefined ||
        remaining === undefined ||
        remaining < 0 ||
        remaining > 1 ||
        resetTime === undefined ||
        Number.isNaN(Date.parse(resetTime))
      ) {
        continue;
      }
      windows.push({
        account,
        provider: 'agy',
        window,
        used: Math.round((1 - remaining) * 100),
        limit: 100,
        resetsAt: new Date(resetTime).toISOString(),
        sampledAt,
      });
    }
  }
  return windows;
}

/**
 * Creates the Antigravity (`agy`) adapter: `agy -p` print mode in the
 * job sandbox with `--mode accept-edits`, the ladder model, the CLI's
 * own `--print-timeout` from the job limit, and permissions limited by
 * inline `--settings` to reading and writing the sandbox, a bounded
 * read-only command allow-list, and the kit command deny list. The scoped
 * MCP server is configured through a workspace `.agents/mcp_config.json`
 * staged into the sandbox for the run and removed afterwards, because
 * agy has no per-invocation MCP flag. A named account runs with its own
 * home folder (`~/.agy-<account>`) when that folder exists.
 *
 * @param options - Binary, runner, home and state overrides.
 * @returns The agy adapter, ready for the agent runner.
 */
export function createAgyAdapter(options: AgyAdapterOptions = {}): AgentAdapter {
  const binary = resolveCliBinary(options.binary, 'agy', LABEL);
  const runner = options.runner ?? defaultCliRunner;
  const homeDir = options.homeDir ?? homedir();
  const accountEnv = async (account: string): Promise<Record<string, string | undefined>> => {
    const profile = await existingProfileDir(homeDir, account, '.agy-');
    return profile === undefined ? {} : { HOME: profile };
  };
  const invokeUsage = async (account: string): Promise<Record<string, unknown> | undefined> => {
    const outcome = await invokeCli(runner, {
      binary,
      args: ['usage', '--output-format', 'json'],
      cwd: homeDir,
      env: await accountEnv(account),
    });
    if (outcome.spawnError !== undefined || outcome.exitCode !== 0) {
      return undefined;
    }
    return parseJsonObject(outcome.stdout);
  };
  return {
    name: 'agy',
    available: async () => {
      const envelope = await invokeUsage('');
      return envelope?.status === 'SUCCESS'
        ? { ok: true }
        : { ok: false, reason: `${LABEL} is not signed in or its usage could not be read.` };
    },
    // Live quota comes from `agy usage` itself; when that fails, the
    // kit usage cache `scripts/usage.py` writes from agy status lines
    // is the fallback sample, the same source the kit popup reads.
    usage: async (account: string) => {
      // A named account with no profile folder samples nothing: the
      // live command would run under the default home and meter the
      // wrong account.
      if ((await missingNamedProfile(homeDir, account, '.agy-')) !== undefined) {
        return [];
      }
      const effectiveAccount = account === '' ? 'main' : account;
      const envelope = await invokeUsage(account);
      if (envelope?.status === 'SUCCESS') {
        const windows = agyUsageWindows(envelope, effectiveAccount, new Date().toISOString());
        if (windows.length > 0) {
          return windows;
        }
      }
      const path = join(usageCacheDir(options.stateDir, homeDir), `agy-${effectiveAccount}.json`);
      return usageWindowsFromCacheFile(path, effectiveAccount, 'agy');
    },
    run: async (job: AgentJob, signal: AbortSignal): Promise<AgentResult> => {
      // A named account with no profile folder must never fall back to
      // the default home: that would burn the wrong account's quota.
      const missingProfile = await missingNamedProfile(homeDir, job.account, '.agy-');
      if (missingProfile !== undefined) {
        return {
          outcome: 'failed',
          changedFiles: [],
          summary: `The ${LABEL} run failed because the '${job.account}' account profile folder (${missingProfile}) does not exist.`,
          reportEvents: [],
        };
      }
      const prompt = buildAgentPrompt(job);
      // Bounded command allow-list (read/inspect inside the sandbox)
      // plus the kit deny list; `command(*)` would let shell commands
      // write anywhere on the server.
      const settings = JSON.stringify({
        permissions: {
          allow: [
            `read_file(${job.sandboxDir})`,
            `write_file(${job.sandboxDir})`,
            'command(ls *)',
            'command(cat *)',
            'command(head *)',
            'command(tail *)',
            'command(wc *)',
            'command(grep *)',
            'command(pwd)',
            'command(git status*)',
            'command(git diff*)',
            'command(git log*)',
            'mcp(cutwright/*)',
          ],
          deny: deniedCommandPrefixes(job.sandboxDir).map((command) => `command(${command})`),
        },
        trustedWorkspaces: [job.sandboxDir],
      });
      const mcpConfig = JSON.stringify({
        mcpServers: {
          cutwright: { command: job.mcp.command, args: job.mcp.args },
        },
      });
      return executeCliJob(job, signal, LABEL, runner, {
        binary,
        args: [
          '-p',
          prompt,
          '--output-format',
          'json',
          '--mode',
          'accept-edits',
          '--model',
          job.model,
          '--print-timeout',
          `${String(Math.ceil(job.maxSeconds))}s`,
          '--settings',
          settings,
        ],
        env: await accountEnv(job.account),
        sandboxFiles: [{ path: '.agents/mcp_config.json', content: `${mcpConfig}\n` }],
        parse: (outcome) => parseAgyOutput(outcome.stdout),
      });
    },
  };
}
