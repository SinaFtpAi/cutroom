import { homedir } from 'node:os';
import { join } from 'node:path';

import type { AgentAdapter, AgentJob, AgentResult } from '../adapter.js';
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
 * dispatch write mode. A named account runs under its
 * `CLAUDE_CONFIG_DIR` profile folder when that folder exists.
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
    return profile === undefined ? {} : { CLAUDE_CONFIG_DIR: profile };
  };
  return {
    name: 'claude',
    available: async () => {
      const outcome = await invokeCli(runner, {
        binary,
        args: ['auth', 'status', '--json'],
        cwd: homeDir,
        env: {},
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
    usage: async (account: string) => {
      const cacheAccount = account === '' ? 'default' : account;
      const path = join(usageCacheDir(options.stateDir, homeDir), `claude-${cacheAccount}.json`);
      return usageWindowsFromCacheFile(path, account === '' ? 'default' : account, 'claude');
    },
    run: async (job: AgentJob, signal: AbortSignal): Promise<AgentResult> => {
      const prompt = buildAgentPrompt(job);
      const mcpConfig = JSON.stringify({
        mcpServers: {
          cutroom: { command: job.mcp.command, args: job.mcp.args },
        },
      });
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
          '--permission-prompts',
          'none',
          '--allowedTools',
          'Read,Grep,Glob,Edit,Write,Bash,mcp__cutroom__*',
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
