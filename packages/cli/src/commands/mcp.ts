import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';

import type { CommandContext, CommandOutcome } from '../render.js';

/**
 * One stdio session request: the server entry to run, its flags, and the
 * folder and environment the child inherits. The child owns the process's
 * own stdin and stdout, because MCP is the protocol on those streams.
 */
export interface McpSessionRequest {
  /** Absolute path of the server entry script. */
  entry: string;
  /** Arguments after the entry: `--server <url>`, `--edit <path>` and `--scope <station>`. */
  args: readonly string[];
  /** Folder relative paths inside the server resolve against. */
  cwd: string;
  /** Environment the child inherits. */
  env: Readonly<Record<string, string | undefined>>;
}

/**
 * Runs one stdio session and settles with the child's exit code. It is
 * injected so tests can prove the spawn request without keeping a server
 * process alive.
 */
export type McpSessionStarter = (request: McpSessionRequest) => Promise<number>;

/**
 * The default starter: a child process with inherited stdio, so the MCP
 * client talks to the server directly and this process writes nothing on
 * stdout until the session ends. `--experimental-transform-types` and a
 * `--no-warnings` flag match the shipped CLI entry, keeping the server a
 * source-only package with no build step.
 *
 * @param request - Entry, flags, folder and environment.
 * @returns The child's exit code.
 */
function spawnSession(request: McpSessionRequest): Promise<number> {
  return new Promise<number>((resolvePromise, rejectPromise) => {
    const child = spawn(
      process.execPath,
      ['--experimental-transform-types', '--no-warnings', request.entry, ...request.args],
      {
        cwd: request.cwd,
        env: { ...request.env },
        // MCP is the protocol on this process's own streams: a pipe here
        // would swallow it, so the child must inherit them.
        stdio: 'inherit',
      },
    );
    child.on('error', rejectPromise);
    child.on('close', (code: number | null) => {
      resolvePromise(code ?? 1);
    });
  });
}

/**
 * Runs `cutwright mcp [--edit <path>] [--scope <station>]` or
 * `cutwright mcp --server <url>`: starts the stdio MCP server of the
 * `@cutwright/mcp` package (architecture section 14) and stays alive for
 * one session. Without `--server` the local server mirrors the CLI
 * commands, scoped by `--edit`/`--scope`; with `--server` the
 * server-mode entry serves the read and note tools against a factory
 * server, and every other flag goes to that entry so it refuses them
 * instead of silently dropping them. The command spawns the package's
 * own entry instead of importing it, because section 2 keeps `cli` and
 * `mcp` as sibling leaves with no edge between them.
 *
 * @param args - `--edit` folder, `--scope` station and `--server` URL as given.
 * @param context - Run context (cwd, environment, checkout root).
 * @param startSession - Session starter override for tests.
 * @returns The outcome after the session ends, or the child's failure code.
 */
export async function mcpCommand(
  args: { edit?: string; scope?: string; server?: string },
  context: CommandContext,
  startSession: McpSessionStarter = spawnSession,
): Promise<CommandOutcome> {
  const command = 'mcp';
  const argv: string[] = [];
  if (args.server !== undefined) {
    argv.push('--server', args.server);
  }
  if (args.edit !== undefined) {
    argv.push('--edit', resolve(context.cwd, args.edit));
  }
  if (args.scope !== undefined) {
    argv.push('--scope', args.scope);
  }
  // A `--workspace` run points the server at that folder, so the commands
  // it spawns discover the same workspace the user named.
  const serverCwd =
    context.workspaceDir === undefined ? context.cwd : resolve(context.cwd, context.workspaceDir);
  // The server entry lives in the sibling package; the path is built from
  // the checkout root rather than imported, per the package direction rule.
  // Server mode has its own entry beside the local one, so the local
  // entry's scope parsing stays untouched.
  const entry =
    args.server === undefined
      ? join(context.repoRoot, 'packages', 'mcp', 'src', 'stdio.ts')
      : join(context.repoRoot, 'packages', 'mcp', 'src', 'server-mode', 'stdio.ts');
  const exitCode = await startSession({ entry, args: argv, cwd: serverCwd, env: context.env });
  if (exitCode !== 0) {
    // The child already wrote its finding (for example CR-E8002) to stderr,
    // so the parent only carries the exit code and never repeats the text.
    // suppressStdout keeps the parent's own render off the protocol pipe.
    return { command, findings: [], exitCode, suppressStdout: true };
  }
  return { command, result: { closed: true }, findings: [], suppressStdout: true };
}
