import { CutroomError, envelope } from '@cutroom/core';
import type { Finding } from '@cutroom/core';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import type { ServerModeClient } from './client.js';
import { createServerModeClient } from './client.js';
import { SERVER_MODE_TOOLS } from './tools.js';
import type { ServerModeToolSpec } from './tools.js';

/** One tool call result the SDK serialises: envelope text plus error flag. */
export interface ServerModeToolResult {
  content: { type: 'text'; text: string }[];
  isError: boolean;
  [key: string]: unknown;
}

/**
 * Everything the server-mode server needs from its host: the factory
 * server base URL, the optional session token and fetch override, or a
 * ready client. The fetch is injectable so tests drive the whole tool
 * surface against a fake server without opening a socket.
 */
export interface ServerModeMcpServerOptions {
  /** Base URL of the factory server, for example `http://127.0.0.1:4310`. */
  baseUrl: string;
  /** Session token sent as a Bearer header when set; never printed. */
  token?: string;
  /** Fetch implementation; the global one by default. */
  fetchFn?: (url: string, init: RequestInit) => Promise<Response>;
  /** Ready client to use instead of building one from the options above. */
  client?: ServerModeClient;
}

/**
 * Wraps findings that stopped a tool call in the same envelope shape a
 * successful call returns, so a client always parses one object and reads
 * the finding code from it.
 *
 * @param toolName - Tool the client called.
 * @param findings - Every refusal finding from the guard.
 * @returns The error tool result.
 */
function refusalResult(toolName: string, findings: readonly Finding[]): ServerModeToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(envelope(toolName, undefined, findings, 0)) }],
    isError: true,
  };
}

/**
 * Registers one server-mode tool on the server: the SDK validates the
 * input against the tool schema, the tool runs through the allowlisting
 * client, and the envelope comes back as text content.
 *
 * @param server - Server to register on.
 * @param tool - Tool spec to register.
 * @param client - Client bound to the factory server.
 */
function registerTool(server: McpServer, tool: ServerModeToolSpec, client: ServerModeClient): void {
  server.registerTool(
    tool.name,
    {
      title: tool.title,
      description: tool.description,
      inputSchema: tool.schema.shape,
      annotations: { readOnlyHint: tool.mode === 'read' },
    },
    async (
      input: Record<string, unknown>,
      extra: { signal: AbortSignal },
    ): Promise<ServerModeToolResult> => {
      try {
        const result = await tool.execute(client, input, extra.signal);
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          isError: !result.ok,
        };
      } catch (error) {
        if (error instanceof CutroomError) {
          return refusalResult(tool.name, [error.finding]);
        }
        throw error;
      }
    },
  );
}

/**
 * Builds the server-mode MCP server with every tool of
 * {@link SERVER_MODE_TOOLS} registered. The caller connects a transport:
 * {@link startServerModeStdioServer} for the CLI, an in-memory pair for a
 * test client.
 *
 * @param options - Base URL, token, fetch override or ready client.
 * @returns The server, ready to connect.
 */
export function createServerModeMcpServer(options: ServerModeMcpServerOptions): McpServer {
  const client = options.client ?? createServerModeClient(options);
  const server = new McpServer({ name: 'cutroom', version: '0.1.0' });
  for (const tool of SERVER_MODE_TOOLS) {
    registerTool(server, tool, client);
  }
  return server;
}

/**
 * Starts the server-mode server on stdio, the transport an MCP client
 * uses. It resolves when the client closes the connection, so
 * `cutroom mcp --server <url>` stays alive for exactly one session.
 *
 * @param options - Base URL, token, fetch override or ready client.
 * @returns A promise that settles when the transport closes.
 */
export async function startServerModeStdioServer(
  options: ServerModeMcpServerOptions,
): Promise<void> {
  const server = createServerModeMcpServer(options);
  const transport = new StdioServerTransport();
  // Resolve when the client closes the pipe, so the process lives for
  // exactly one session and then exits cleanly. A client that just closes
  // stdin (some spawn wrappers do) never fires the transport callback,
  // so the stream end is a close signal too.
  let markClosed = (): void => {
    /* replaced synchronously inside the promise below */
  };
  const closed = new Promise<void>((resolveClose) => {
    let settled = false;
    markClosed = (): void => {
      if (!settled) {
        settled = true;
        resolveClose();
      }
    };
    transport.onclose = markClosed;
    process.stdin.once('end', markClosed);
    process.stdin.once('close', markClosed);
  });
  await server.connect(transport);
  await closed;
  process.stdin.off('end', markClosed);
  process.stdin.off('close', markClosed);
}
