import { spawn } from 'node:child_process';
import { join } from 'node:path';

import { CutwrightError, EnvelopeSchema, finding } from '@cutwright/core';
import type { z } from 'zod';

/**
 * One validated `cutwright --json` envelope as the core boundary schema
 * reads it; the shape every tool result carries and every client parses.
 */
export type CommandEnvelope = z.output<typeof EnvelopeSchema>;

/**
 * Runs one `cutwright` command and returns its validated `--json` envelope.
 * The MCP server takes this as a dependency so tests drive the real tool
 * surface offline, and the binary path never leaks into tool logic.
 */
export type CommandRunner = (
  argv: readonly string[],
  options: { cwd: string },
) => Promise<CommandEnvelope>;

/**
 * Environment names an agent-facing CLI child may inherit: program
 * lookup, locale, home and temp folders, and the Windows system
 * roots a child process needs to start at all, plus the documented
 * non-secret fixtures root that workspace files expand (`${CUTWRIGHT_FIXTURES}`,
 * architecture section 3.1). Everything else — credentials, tokens,
 * host-specific configuration — stays in the server process. Workspace
 * env expansion (`${VAR}` under `paths` and `fixtures`) therefore
 * resolves only from this list inside a scoped server, never from an
 * inherited secret value, and a tool result can never echo such a
 * value back to the agent.
 */
export const MCP_CHILD_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TMPDIR',
  'TEMP',
  'TMP',
  'CUTWRIGHT_FIXTURES',
  'SystemRoot',
  'WINDIR',
  'PATHEXT',
  'COMSPEC',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
] as const;

/**
 * Picks the allowlisted child environment out of one source
 * environment, dropping unset names so no `undefined` reaches spawn.
 *
 * @param source - Environment to pick from (the server's by default).
 * @returns Only the {@link MCP_CHILD_ENV_KEYS} names, with values.
 */
export function agentChildEnvironment(
  source: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const childEnv: Record<string, string> = {};
  for (const key of MCP_CHILD_ENV_KEYS) {
    const value = source[key];
    if (typeof value === 'string') {
      childEnv[key] = value;
    }
  }
  return childEnv;
}

/**
 * Builds the runner that starts the real `cutwright` binary for one tool
 * call: the same entry point a person runs, with `--json` first so the
 * envelope is the whole stdout story. The child receives only the
 * {@link MCP_CHILD_ENV_KEYS} allowlist from the server environment:
 * an MCP server is agent-facing, so inherited credentials must never
 * reach a tool subprocess or be expanded into its results.
 *
 * @param options - Repository root holding `packages/cli/bin/cutwright`,
 *   and the environment source the allowlist picks from.
 * @returns A runner that spawns the CLI per call.
 */
export function createSpawnRunner(options: {
  repoRoot: string;
  env?: Readonly<Record<string, string | undefined>>;
}): CommandRunner {
  const cliEntry = join(options.repoRoot, 'packages', 'cli', 'bin', 'cutwright');
  const childEnv = agentChildEnvironment(options.env ?? process.env);
  return async (argv, runOptions) =>
    new Promise<CommandEnvelope>((resolvePromise, rejectPromise) => {
      const child = spawn(
        process.execPath,
        ['--experimental-transform-types', '--no-warnings', cliEntry, '--json', ...argv],
        { cwd: runOptions.cwd, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.on('error', (error: Error) => {
        rejectPromise(
          new CutwrightError(
            finding('CR-E8104', {
              message: `Could not start the cutwright command: ${error.message}`,
              hint: 'Check that the Cutwright checkout is complete, then call the tool again.',
              data: { argv: [...argv] },
            }),
          ),
        );
      });
      child.on('close', () => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(stdout);
        } catch {
          rejectPromise(
            new CutwrightError(
              finding('CR-E8104', {
                message: `The cutwright command printed no JSON envelope: ${stderr.trim() || 'no output'}.`,
                hint: 'Run the same command in a terminal with --debug to see the failure, then call the tool again.',
                data: { argv: [...argv] },
              }),
            ),
          );
          return;
        }
        const envelope = EnvelopeSchema.safeParse(parsed);
        if (!envelope.success) {
          rejectPromise(
            new CutwrightError(
              finding('CR-E8104', {
                message: 'The cutwright command printed a value that is not an envelope.',
                hint: 'Run the same command in a terminal to see the output, then call the tool again.',
                data: { argv: [...argv] },
              }),
            ),
          );
          return;
        }
        resolvePromise(envelope.data);
      });
    });
}
