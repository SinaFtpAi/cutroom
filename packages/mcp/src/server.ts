import { CutroomError, envelope } from '@cutroom/core';
import type { Finding } from '@cutroom/core';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import type { CommandRunner } from './runner.js';
import type { EditScope } from './scope.js';
import { confirmFinding, resolveScopedPath } from './scope.js';
import { MCP_TOOLS } from './tools.js';
import type { McpToolSpec } from './tools.js';

/** One tool call result the SDK serialises: envelope text plus error flag. */
export interface McpToolResult {
  content: { type: 'text'; text: string }[];
  isError: boolean;
  [key: string]: unknown;
}

/**
 * Everything the server needs from its host: where relative paths resolve,
 * the edit and station it is scoped to, and the command runner. The runner
 * is injected so tests drive the whole tool surface without spawning.
 */
export interface McpServerOptions {
  /** Edit boundary and station, when the CLI passed `--edit`/`--scope`. */
  scope?: EditScope;
  /** Folder relative tool paths resolve against. */
  cwd: string;
  /** Command runner every tool call goes through. */
  runner: CommandRunner;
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
function refusalResult(toolName: string, findings: readonly Finding[]): McpToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(envelope(toolName, undefined, findings, 0)) }],
    isError: true,
  };
}

/**
 * Registers one tool on the server: the guard chain (edit scope, confirm),
 * then the command, then the envelope as text content. Guards run before
 * the command so a refused call has no side effect.
 *
 * @param server - Server to register on.
 * @param tool - Tool spec to register.
 * @param options - Server options (scope, cwd, runner).
 */
function registerTool(server: McpServer, tool: McpToolSpec, options: McpServerOptions): void {
  server.registerTool(
    tool.name,
    {
      title: tool.title,
      description: tool.description,
      inputSchema: tool.schema.shape,
      annotations: { readOnlyHint: tool.mode === 'read' },
    },
    async (input: Record<string, unknown>): Promise<McpToolResult> => {
      try {
        for (const key of tool.pathKeys) {
          const value = input[key];
          if (typeof value === 'string' && value !== '') {
            // Resolve every path through the guard first: a scoped server
            // must refuse an escaped path before the command sees it.
            resolveScopedPath(options.scope ?? {}, value, options.cwd);
          }
        }
        const writes = tool.mode === 'write' || tool.writesWhen?.(input) === true;
        if (writes) {
          const refusal = confirmFinding(tool.name, input.confirm === true);
          if (refusal !== undefined) {
            return refusalResult(tool.name, [refusal]);
          }
        }
        const result = await options.runner(tool.build(input), { cwd: options.cwd });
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
 * Builds the MCP server with every tool of {@link MCP_TOOLS} registered.
 * The caller connects a transport: {@link startStdioServer} for the CLI,
 * an in-memory pair for a test client.
 *
 * @param options - Server options (scope, cwd, runner).
 * @returns The server, ready to connect.
 */
export function createMcpServer(options: McpServerOptions): McpServer {
  const server = new McpServer({ name: 'cutroom', version: '0.1.0' });
  for (const tool of MCP_TOOLS) {
    registerTool(server, tool, options);
  }
  return server;
}

/**
 * Starts the server on stdio, the transport the agent sandbox uses
 * (`plan/architecture.md` section 14). It resolves when the client closes
 * the connection, so `cutroom mcp` stays alive for exactly one session.
 *
 * @param options - Server options (scope, cwd, runner).
 * @returns A promise that settles when the transport closes.
 */
export async function startStdioServer(options: McpServerOptions): Promise<void> {
  const server = createMcpServer(options);
  const transport = new StdioServerTransport();
  // Resolve when the client closes the pipe, so `cutroom mcp` lives for
  // exactly one session and then exits cleanly instead of stranding the
  // process after a client disconnect. A client that just closes stdin
  // (some spawn wrappers do) never fires the transport callback, so the
  // stream end is a close signal too.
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
