import { CutwrightError, finding } from '@cutwright/core';

import { CUTWRIGHT_TOKEN_ENV } from './client.js';
import { startServerModeStdioServer } from './server.js';
import type { ServerModeMcpServerOptions } from './server.js';

/** Arguments `cutwright mcp --server <url>` passes to the server-mode entry. */
export interface ServerModeArgs {
  /** Base URL of the factory server, as given on the command line. */
  server?: string;
}

/**
 * One usage finding for a malformed server-mode invocation. Every entry
 * refusal here is a usage error (`CR-E8001`, exit code 2), never a
 * silently unscoped or local-mode server.
 *
 * @param message - What is wrong, in plain words.
 * @param hint - The exact fix.
 * @param data - Structured context for the finding.
 * @returns The refusal finding.
 */
function usageFinding(
  message: string,
  hint: string,
  data: Record<string, unknown>,
): ReturnType<typeof finding> {
  return finding('CR-E8001', { message, hint, data });
}

/**
 * Parses the server-mode entry arguments. Only `--server <url>` is
 * accepted: a client that starts this server talks to a factory server,
 * and `--edit`/`--scope` belong to the local stdio server. An unknown
 * token is a usage error instead of a server started in the wrong mode.
 *
 * @param argv - Arguments after the entry script.
 * @returns The server base URL, normalized without a trailing slash.
 * @throws CutwrightError with `CR-E8001` for an unknown flag, a missing
 *   value, or a value that is not an http(s) URL.
 */
export function parseServerModeArgs(argv: readonly string[]): ServerModeArgs {
  const args: ServerModeArgs = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token !== '--server') {
      throw new CutwrightError(
        usageFinding(
          `Unknown server-mode argument '${token ?? ''}'.`,
          'Pass --server <url> only; --edit and --scope belong to the local cutwright mcp server.',
          { argument: token ?? null },
        ),
      );
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('-')) {
      throw new CutwrightError(
        usageFinding(
          '--server needs a value.',
          'Pass the factory server base URL, for example --server http://127.0.0.1:4310.',
          { argument: token },
        ),
      );
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(value);
    } catch {
      throw new CutwrightError(
        usageFinding(
          `Invalid --server url '${value}'.`,
          'Pass an http(s) base URL, for example --server http://127.0.0.1:4310.',
          { server: value },
        ),
      );
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new CutwrightError(
        usageFinding(
          'The --server url must start with http:// or https://.',
          'Pass an http(s) base URL, for example --server http://127.0.0.1:4310.',
          { server: value },
        ),
      );
    }
    args.server = `${parsedUrl.origin}${parsedUrl.pathname.replace(/\/+$/u, '')}`;
    index += 1;
  }
  return args;
}

/** Options for {@link runServerModeMcpServer}. */
export interface RunServerModeOptions {
  /** Folder the process was started in; kept for parity with the local entry. */
  cwd: string;
  /** Environment the token is read from; `process.env` by default. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Session token override; wins over the environment value. */
  token?: string;
  /** Fetch implementation override for tests. */
  fetchFn?: (url: string, init: RequestInit) => Promise<Response>;
  /** Starter override for tests, so no transport opens. */
  startServer?: (serverOptions: ServerModeMcpServerOptions) => Promise<void>;
  /** Stderr writer for refusals; the real stderr by default. */
  writeErr?: (text: string) => void;
}

/**
 * Starts one server-mode stdio session and returns the process exit code.
 * A missing `--server` is a usage error before any transport opens, so
 * an agent never sees a tool list for a server that does not exist.
 *
 * @param argv - Arguments after the entry script.
 * @param options - Folder, environment and starter overrides.
 * @returns 0 after a clean session, 2 for a usage error, 1 for a refusal.
 */
export async function runServerModeMcpServer(
  argv: readonly string[],
  options: RunServerModeOptions,
): Promise<number> {
  const writeErr =
    options.writeErr ??
    ((text: string): void => {
      process.stderr.write(text);
    });
  const reportRefusal = (error: CutwrightError): number => {
    const { code, message, hint } = error.finding;
    writeErr(`${code}: ${message} ${hint}\n`);
    return code === 'CR-E8001' ? 2 : 1;
  };
  let args: ServerModeArgs;
  try {
    args = parseServerModeArgs(argv);
  } catch (error) {
    if (error instanceof CutwrightError) {
      return reportRefusal(error);
    }
    throw error;
  }
  if (args.server === undefined) {
    return reportRefusal(
      new CutwrightError(
        usageFinding(
          'The server-mode MCP server needs --server <url>.',
          'Start it with cutwright mcp --server http://127.0.0.1:4310, or use plain cutwright mcp for the local tools.',
          {},
        ),
      ),
    );
  }
  const env = options.env ?? process.env;
  const token = options.token ?? env[CUTWRIGHT_TOKEN_ENV];
  const startServer = options.startServer ?? startServerModeStdioServer;
  try {
    await startServer({
      baseUrl: args.server,
      ...(token !== undefined && token !== '' ? { token } : {}),
      ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
    });
  } catch (error) {
    if (error instanceof CutwrightError) {
      return reportRefusal(error);
    }
    throw error;
  }
  return 0;
}
