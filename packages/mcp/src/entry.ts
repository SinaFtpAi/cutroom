import { resolve } from 'node:path';

import { CutwrightError, finding } from '@cutwright/core';

import { createSpawnRunner } from './runner.js';
import type { EditScope } from './scope.js';
import { editFolderFinding, parseStationScope } from './scope.js';
import { startStdioServer } from './server.js';
import type { McpServerOptions } from './server.js';

/** Arguments `cutwright mcp` passes to the server entry. */
export interface McpArgs {
  /** Edit folder the server is scoped to, as given on the command line. */
  edit?: string;
  /** Station the server is scoped to, as given on the command line. */
  scope?: string;
}

/**
 * Parses the server entry arguments. Only the two scope flags are accepted:
 * a client that starts the server never needs the CLI globals, and an
 * unknown token is a usage error instead of a silently unscoped server.
 *
 * @param argv - Arguments after the entry script.
 * @returns The two optional scope values.
 * @throws CutwrightError with `CR-E8001` for an unknown flag or missing value.
 */
export function parseMcpArgs(argv: readonly string[]): McpArgs {
  const args: McpArgs = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token !== '--edit' && token !== '--scope') {
      throw new CutwrightError(
        finding('CR-E8001', {
          message: `Unknown mcp server argument '${token ?? ''}'.`,
          hint: 'Pass --edit <path> and --scope <station>, or neither.',
          data: { argument: token ?? null },
        }),
      );
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('-')) {
      throw new CutwrightError(
        finding('CR-E8001', {
          message: `${token} needs a value.`,
          hint:
            token === '--edit'
              ? 'Pass the edit folder that holds edit.yaml.'
              : 'Pass a station name.',
          data: { argument: token },
        }),
      );
    }
    if (token === '--edit') {
      args.edit = value;
    } else {
      args.scope = value;
    }
    index += 1;
  }
  return args;
}

/**
 * Builds the edit boundary from parsed arguments. A missing `edit.yaml`
 * fails here, before the transport opens, so the client never sees a tool
 * list for a folder that is not an edit.
 *
 * @param args - Parsed server arguments.
 * @param cwd - Folder relative paths resolve against.
 * @returns The scope; empty when neither flag was given.
 * @throws CutwrightError with `CR-E8001` for a `--scope` without `--edit`,
 *   and with the edit or station refusal when either one is not valid.
 */
export function scopeFromArgs(args: McpArgs, cwd: string): EditScope {
  if (args.scope !== undefined && args.edit === undefined) {
    // A station only means anything inside one edit: without --edit the
    // station file list has no folder to bind to, so refuse at entry
    // instead of starting a server whose --scope changes nothing.
    throw new CutwrightError(
      finding('CR-E8001', {
        message: 'The --scope flag needs --edit <path> as well.',
        hint: 'Pass the edit folder that holds edit.yaml together with --scope <station>, or neither flag.',
        data: { scope: args.scope },
      }),
    );
  }
  const scope: EditScope = {};
  if (args.edit !== undefined) {
    const editDir = resolve(cwd, args.edit);
    const refusal = editFolderFinding(editDir);
    if (refusal !== undefined) {
      throw new CutwrightError(refusal);
    }
    scope.editDir = editDir;
  }
  if (args.scope !== undefined) {
    scope.station = parseStationScope(args.scope);
  }
  return scope;
}

/**
 * Starts one stdio MCP session and returns the process exit code. The
 * runner and starter are injectable so tests prove the refusal order
 * without opening a transport or spawning a command.
 *
 * @param argv - Arguments after the entry script.
 * @param options - Folder, checkout root, and starter override.
 * @returns 0 after a clean session, 2 for a usage error, 1 for a refusal.
 */
export async function runMcpServer(
  argv: readonly string[],
  options: {
    cwd: string;
    repoRoot: string;
    startServer?: (serverOptions: McpServerOptions) => Promise<void>;
    writeErr?: (text: string) => void;
  },
): Promise<number> {
  const writeErr =
    options.writeErr ??
    ((text: string): void => {
      process.stderr.write(text);
    });
  const reportRefusal = (error: CutwrightError): number => {
    const { code, message, hint } = error.finding;
    writeErr(`${code}: ${message} ${hint}\n`);
    // A malformed flag or station is a usage error (frozen exit code 2);
    // every other refusal is a finding (code 1).
    return code === 'CR-E8001' ? 2 : 1;
  };
  let scope: EditScope;
  try {
    scope = scopeFromArgs(parseMcpArgs(argv), options.cwd);
  } catch (error) {
    if (error instanceof CutwrightError) {
      return reportRefusal(error);
    }
    throw error;
  }
  const startServer = options.startServer ?? startStdioServer;
  try {
    await startServer({
      scope,
      cwd: options.cwd,
      runner: createSpawnRunner({ repoRoot: options.repoRoot }),
    });
  } catch (error) {
    if (error instanceof CutwrightError) {
      return reportRefusal(error);
    }
    throw error;
  }
  return 0;
}
