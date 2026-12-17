import { homedir } from 'node:os';

import type { AgentAdapter, AgentJob, AgentResult, UsageWindow } from '../adapter.js';
import {
  asRecord,
  buildAgentPrompt,
  defaultCliRunner,
  executeCliJob,
  invokeCli,
  jsonRecordsFromLines,
  numberField,
  resolveCliBinary,
  stringField,
} from './cli.js';
import type { CliOutputParse, CliRunner } from './cli.js';

/**
 * Options for {@link createOpencodeAdapter}. The binary and runner are
 * injectable so tests drive recorded `opencode run --format json`
 * output without spawning the real CLI.
 */
export interface OpencodeAdapterOptions {
  /** OpenCode executable name or path; defaults to `opencode`. */
  binary?: string;
  /** Process runner; defaults to the real spawn runner. */
  runner?: CliRunner;
}

/** Human CLI name used in result summaries. */
const LABEL = 'OpenCode';

/**
 * Parses recorded or live `opencode run --format json` output: the last
 * `text` part is the final message, and `step_finish` parts carry the
 * token counts, summed over steps. An `error` event with no text part
 * is a failure, as is output with no text at all.
 *
 * @param stdout - Captured CLI stdout (one JSON event per line).
 * @returns The final message and tokens, or a one-sentence failure.
 */
export function parseOpencodeOutput(stdout: string): CliOutputParse {
  let summary: string | undefined;
  let tokensIn = 0;
  let tokensOut = 0;
  let sawTokens = false;
  for (const record of jsonRecordsFromLines(stdout)) {
    const part = asRecord(record.part);
    if (part === undefined) {
      continue;
    }
    if (record.type === 'text' && part.type === 'text') {
      const text = stringField(part, 'text');
      if (text !== undefined && text.trim() !== '') {
        summary = text;
      }
    }
    if (record.type === 'step_finish' && part.type === 'step-finish') {
      const tokens = asRecord(part.tokens);
      if (tokens !== undefined) {
        const input = numberField(tokens, 'input');
        const output = numberField(tokens, 'output');
        if (input !== undefined || output !== undefined) {
          sawTokens = true;
          tokensIn += input ?? 0;
          tokensOut += output ?? 0;
        }
      }
    }
  }
  if (summary === undefined) {
    return { failure: `The ${LABEL} run finished without a readable final message.` };
  }
  return {
    summary,
    ...(sawTokens ? { tokensIn, tokensOut } : {}),
  };
}

/**
 * Creates the OpenCode adapter: `opencode run` headless in the job
 * sandbox (`--standalone --agent build`, never `--auto`, which is the
 * kit's full-access mode), the job model from the ladder, and the
 * scoped MCP server configured through a project `opencode.json`
 * staged into the sandbox for the run and removed afterwards, with
 * permission rules that allow edit and bash only inside the sandbox.
 * OpenCode puts MCP servers directly under `mcp` (`mcp.cutwright`), not
 * under a nested `servers` key. The signed-in check mirrors the kit
 * dispatch: `auth list` lines ending in `stored` mean a credential
 * exists, and the listing is never echoed.
 *
 * @param options - Binary and runner overrides (tests inject a fake).
 * @returns The OpenCode adapter, ready for the agent runner.
 */
export function createOpencodeAdapter(options: OpencodeAdapterOptions = {}): AgentAdapter {
  const binary = resolveCliBinary(options.binary, 'opencode', LABEL);
  const runner = options.runner ?? defaultCliRunner;
  return {
    name: 'opencode',
    available: async () => {
      const outcome = await invokeCli(runner, {
        binary,
        args: ['auth', 'list'],
        cwd: homedir(),
        env: {},
      });
      if (outcome.spawnError !== undefined) {
        return { ok: false, reason: `The ${LABEL} run could not start (${outcome.spawnError}).` };
      }
      // A "no credentials stored" line also ends in `stored`, so the
      // signed-out markers win over the stored-credential shape.
      const lowered = outcome.stdout.toLowerCase();
      const signedOutMarkers = ['no credentials', 'not signed in', 'not logged in', 'sign in'];
      const signedIn =
        outcome.exitCode === 0 &&
        !signedOutMarkers.some((marker) => lowered.includes(marker)) &&
        outcome.stdout.split('\n').some((line) => line.trimEnd().endsWith('stored'));
      return signedIn
        ? { ok: true }
        : { ok: false, reason: `${LABEL} is not signed in or has no stored credential.` };
    },
    // OpenCode meters per token, not by account plan windows, so there
    // is no usage window to sample; the ladder treats an empty list as
    // "unknown" and never pauses on it (P12.04 owns that policy).
    usage: (): Promise<UsageWindow[]> => Promise.resolve([]),
    run: async (job: AgentJob, signal: AbortSignal): Promise<AgentResult> => {
      const prompt = buildAgentPrompt(job);
      // Servers sit directly under `mcp`; a nested `servers` key is
      // ignored by OpenCode and the MCP server would never load.
      // Permissions deny everything outside the sandbox, so the build
      // agent needs no `--auto` full-access approval to work here.
      const mcpConfig = {
        mcp: {
          cutwright: {
            type: 'local',
            command: [job.mcp.command, ...job.mcp.args],
            enabled: true,
          },
        },
        permission: {
          edit: {
            '*': 'deny',
            [job.sandboxDir]: 'allow',
            [`${job.sandboxDir}/*`]: 'allow',
          },
          bash: {
            '*': 'deny',
            [`${job.sandboxDir}/*`]: 'allow',
          },
          external_directory: {
            '*': 'deny',
            [job.sandboxDir]: 'allow',
            [`${job.sandboxDir}/*`]: 'allow',
          },
        },
      };
      return executeCliJob(job, signal, LABEL, runner, {
        binary,
        args: [
          'run',
          '--standalone',
          '--format',
          'json',
          '--agent',
          'build',
          '--title',
          job.id,
          '-m',
          job.model,
          prompt,
        ],
        env: {},
        sandboxFiles: [
          { path: 'opencode.json', content: `${JSON.stringify(mcpConfig, null, 2)}\n` },
        ],
        parse: (outcome) => parseOpencodeOutput(outcome.stdout),
      });
    },
  };
}
