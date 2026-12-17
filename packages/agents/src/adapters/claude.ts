import { homedir } from 'node:os';
import { join } from 'node:path';

import type { AgentAdapter, AgentJob, AgentResult } from '../adapter.js';
import {
  asRecord,
  buildAgentPrompt,
  defaultCliRunner,
  deniedCommandPrefixes,
  executeCliJob,
  existingProfileDir,
  invokeCli,
  isDefaultAccount,
  jsonRecordsFromLines,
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
 * Options for {@link createClaudeAdapter}. `homeDir` selects the profile
 * folders (`~/.claude-<account>`) and `stateDir` the kit usage-cache
 * folder, so tests point both at temp folders.
 */
export interface ClaudeAdapterOptions {
  /** Claude Code executable name or path; defaults to `claude`. */
  binary?: string;
  /** Process runner; defaults to the real spawn runner. */
  runner?: CliRunner;
  /** User home folder for profile lookup; defaults to the OS home. */
  homeDir?: string;
  /** State home holding `agent-kit/usage`; defaults to XDG state. */
  stateDir?: string;
}

/** Human CLI name used in result summaries. */
const LABEL = 'Claude Code';

/**
 * Bounded read-only shell allow-list, the same commands the agy
 * adapter allows. Bare `Bash` would let the agent run any shell write
 * anywhere on the server, because the kit deny list only names a few
 * dangerous prefixes; file changes go through the sandbox-scoped
 * `Edit` and `Write` tools instead.
 */
const READ_ONLY_BASH_RULES: readonly string[] = [
  'Bash(ls:*)',
  'Bash(cat:*)',
  'Bash(head:*)',
  'Bash(tail:*)',
  'Bash(wc:*)',
  'Bash(grep:*)',
  'Bash(pwd)',
  'Bash(git status:*)',
  'Bash(git diff:*)',
  'Bash(git log:*)',
];

/**
 * Parses `claude -p --output-format stream-json` output: the terminal
 * `result` event carries the final text and the usage counts. An
 * `is_error` result is a failure whose text is never echoed, because
 * error text is not part of the agent contract and may name accounts.
 *
 * @param stdout - Captured CLI stdout (one JSON event per line).
 * @returns The final message and tokens, or a one-sentence failure.
 */
export function parseClaudeOutput(stdout: string): CliOutputParse {
  let result: Record<string, unknown> | undefined;
  for (const record of jsonRecordsFromLines(stdout)) {
    if (record.type === 'result') {
      result = record;
    }
  }
  if (result === undefined) {
    return { failure: `The ${LABEL} run finished without a readable final message.` };
  }
  if (result.is_error === true) {
    return { failure: `The ${LABEL} run reported an error.` };
  }
  const summary = stringField(result, 'result');
  if (summary === undefined || summary.trim() === '') {
    return { failure: `The ${LABEL} run finished without a readable final message.` };
  }
  const usage = asRecord(result.usage);
  const tokensIn = usage === undefined ? undefined : numberField(usage, 'input_tokens');
  const tokensOut = usage === undefined ? undefined : numberField(usage, 'output_tokens');
  return {
    summary,
    ...(tokensIn === undefined ? {} : { tokensIn }),
    ...(tokensOut === undefined ? {} : { tokensOut }),
  };
}

/**
 * Creates the Claude Code adapter: `claude -p` headless in the job
 * sandbox, the ladder model, and the scoped MCP server passed inline
 * with `--mcp-config` plus `--strict-mcp-config`, so no other MCP
 * server from user settings loads. Permissions never prompt
 * (`dontAsk` with an explicit tool allow-list), mirroring the kit
 * dispatch write mode, with read-only Bash commands only, the kit
 * Bash deny list, and the file tools scoped to the sandbox. A named
 * account runs under its `CLAUDE_CONFIG_DIR` profile folder, and the
 * run fails before spawning when that folder is missing.
 *
 * @param options - Binary, runner, home and state overrides.
 * @returns The Claude Code adapter, ready for the agent runner.
 */
export function createClaudeAdapter(options: ClaudeAdapterOptions = {}): AgentAdapter {
  const binary = resolveCliBinary(options.binary, 'claude', LABEL);
  const runner = options.runner ?? defaultCliRunner;
  const homeDir = options.homeDir ?? homedir();
  const accountEnv = async (account: string): Promise<Record<string, string | undefined>> => {
    const profile = await existingProfileDir(homeDir, account, '.claude-');
    if (profile !== undefined) {
      return { CLAUDE_CONFIG_DIR: profile };
    }
    // The child env no longer inherits the server env, so a default
    // account keeps an operator-set CLAUDE_CONFIG_DIR only when passed
    // here; no other variable (ANTHROPIC_API_KEY included) is forwarded.
    const inheritedConfigDir = process.env.CLAUDE_CONFIG_DIR;
    return isDefaultAccount(account) &&
      inheritedConfigDir !== undefined &&
      inheritedConfigDir !== ''
      ? { CLAUDE_CONFIG_DIR: inheritedConfigDir }
      : {};
  };
  return {
    name: 'claude',
    available: async () => {
      const outcome = await invokeCli(runner, {
        binary,
        args: ['auth', 'status', '--json'],
        cwd: homeDir,
        // The probe checks the default sign-in, so it carries the
        // default account's profile folder like a default run does.
        env: await accountEnv(''),
      });
      if (outcome.spawnError !== undefined) {
        return { ok: false, reason: `The ${LABEL} run could not start (${outcome.spawnError}).` };
      }
      // The status JSON names the signed-in account; only the boolean
      // is read, and no field of it is ever echoed into a reason.
      const status = parseJsonObject(outcome.stdout);
      return status?.loggedIn === true
        ? { ok: true }
        : { ok: false, reason: `${LABEL} is not signed in.` };
    },
    // Usage windows come from the kit usage cache `scripts/usage.py`
    // writes from Claude's status-line `rate_limits`, the same source
    // the kit popup reads. No cache yet means no windows, not an error.
    // The kit writes `claude-default.json` for the default profile, so
    // `''`, `main` and `default` all read that one file; a named
    // account with no profile folder samples nothing rather than the
    // default account's windows.
    usage: async (account: string) => {
      if ((await missingNamedProfile(homeDir, account, '.claude-')) !== undefined) {
        return [];
      }
      const cacheAccount = isDefaultAccount(account) ? 'default' : account;
      const path = join(usageCacheDir(options.stateDir, homeDir), `claude-${cacheAccount}.json`);
      return usageWindowsFromCacheFile(path, account === '' ? 'default' : account, 'claude');
    },
    run: async (job: AgentJob, signal: AbortSignal): Promise<AgentResult> => {
      // A named account with no profile folder must never fall back to
      // the default sign-in: that would burn the wrong account's quota.
      const missingProfile = await missingNamedProfile(homeDir, job.account, '.claude-');
      if (missingProfile !== undefined) {
        return {
          outcome: 'failed',
          changedFiles: [],
          summary: `The ${LABEL} run failed because the '${job.account}' account profile folder (${missingProfile}) does not exist.`,
          reportEvents: [],
        };
      }
      const prompt = buildAgentPrompt(job);
      const mcpConfig = JSON.stringify({
        mcpServers: {
          cutwright: { command: job.mcp.command, args: job.mcp.args },
        },
      });
      // File tools are scoped to the sandbox (`//` anchors the pattern
      // at the filesystem root, as in the kit write mode), Bash is
      // limited to read-only commands, and the kit deny list stays as
      // a second fence, because `dontAsk` alone suppresses prompts but
      // does not bound shell writes. There is no `--permission-prompts`
      // flag in the kit dispatch argv, and `dontAsk` already denies
      // anything not allowed.
      const sandboxPattern = `/${job.sandboxDir}/**`;
      const allowedTools = [
        'Read',
        'Grep',
        'Glob',
        `Edit(${sandboxPattern})`,
        `Write(${sandboxPattern})`,
        ...READ_ONLY_BASH_RULES,
        'mcp__cutwright__*',
      ].join(',');
      const disallowedTools = deniedCommandPrefixes(job.sandboxDir)
        .map((command) => `Bash(${command}:*)`)
        .join(',');
      return executeCliJob(job, signal, LABEL, runner, {
        binary,
        args: [
          '-p',
          '--output-format',
          'stream-json',
          '--verbose',
          '--model',
          job.model,
          '--permission-mode',
          'dontAsk',
          '--allowedTools',
          allowedTools,
          '--disallowedTools',
          disallowedTools,
          '--mcp-config',
          mcpConfig,
          '--strict-mcp-config',
          '--no-session-persistence',
          '--add-dir',
          job.sandboxDir,
        ],
        env: await accountEnv(job.account),
        input: prompt,
        parse: (outcome) => parseClaudeOutput(outcome.stdout),
      });
    },
  };
}
