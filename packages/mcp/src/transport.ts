import { envelope } from '@cutwright/core';
import type { Finding } from '@cutwright/core';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

/**
 * Shared MCP transport helpers (fix round P10.12): the local server
 * (`server.ts`) and the server-mode server (`server-mode/server.ts`)
 * both return refusals as envelope text and both live on stdio for
 * exactly one client session. Keeping the refusal shape and the
 * stdin-close lifecycle in this one module means a fix to either
 * lands once, instead of the two copies drifting apart.
 */

/** One tool call result the SDK serialises: envelope text plus error flag. */
export interface McpToolResult {
  content: { type: 'text'; text: string }[];
  isError: boolean;
  [key: string]: unknown;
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
export function refusalResult(toolName: string, findings: readonly Finding[]): McpToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(envelope(toolName, undefined, findings, 0)) }],
    isError: true,
  };
}

/**
 * Connects one built server on stdio and resolves when the client
 * closes the connection, so the MCP process lives for exactly one
 * session and then exits cleanly instead of stranding itself after a
 * client disconnect. A client that just closes stdin (some spawn
 * wrappers do) never fires the transport callback, so the stream
 * end and close are close signals too; whichever signal lands first
 * settles the promise, and the stdin listeners are removed after.
 *
 * @param server - The MCP server to connect to stdio.
 * @returns A promise that settles when the transport closes.
 */
export async function connectStdioTransport(server: McpServer): Promise<void> {
  const transport = new StdioServerTransport();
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
