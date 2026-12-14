import { spawn } from 'node:child_process';
import { join } from 'node:path';

import { CutroomError, EnvelopeSchema, finding } from '@cutroom/core';
import type { z } from 'zod';

/**
 * One validated `cutroom --json` envelope as the core boundary schema
 * reads it; the shape every tool result carries and every client parses.
 */
export type CommandEnvelope = z.output<typeof EnvelopeSchema>;

/**
 * Runs one `cutroom` command and returns its validated `--json` envelope.
 * The MCP server takes this as a dependency so tests drive the real tool
 * surface offline, and the binary path never leaks into tool logic.
 */
export type CommandRunner = (
  argv: readonly string[],
  options: { cwd: string },
) => Promise<CommandEnvelope>;

/**
 * Builds the runner that starts the real `cutroom` binary for one tool
 * call: the same entry point a person runs, with `--json` first so the
 * envelope is the whole stdout story. The child inherits this process's
 * environment, which is how `--workspace` and workspace env expansion
 * reach the command unchanged.
 *
 * @param options - Repository root holding `packages/cli/bin/cutroom`.
 * @returns A runner that spawns the CLI per call.
 */
export function createSpawnRunner(options: { repoRoot: string }): CommandRunner {
  const cliEntry = join(options.repoRoot, 'packages', 'cli', 'bin', 'cutroom');
  return async (argv, runOptions) =>
    new Promise<CommandEnvelope>((resolvePromise, rejectPromise) => {
      const child = spawn(
        process.execPath,
        ['--experimental-transform-types', '--no-warnings', cliEntry, '--json', ...argv],
        { cwd: runOptions.cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] },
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
          new CutroomError(
            finding('CR-E8104', {
              message: `Could not start the cutroom command: ${error.message}`,
              hint: 'Check that the Cutroom checkout is complete, then call the tool again.',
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
            new CutroomError(
              finding('CR-E8104', {
                message: `The cutroom command printed no JSON envelope: ${stderr.trim() || 'no output'}.`,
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
            new CutroomError(
              finding('CR-E8104', {
                message: 'The cutroom command printed a value that is not an envelope.',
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
