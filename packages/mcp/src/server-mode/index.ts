/**
 * The server-mode MCP surface (task P10.12, feature F-119): the stdio
 * server `cutwright mcp --server <url>` starts, whose read and note tools
 * talk to a factory server over HTTP and never approve, redo or
 * directly change a station.
 */
export {
  CUTWRIGHT_TOKEN_ENV,
  assertServerModeRequestAllowed,
  createServerModeClient,
} from './client.js';
export type {
  ServerModeClient,
  ServerModeClientOptions,
  ServerModeFetch,
  ServerModeRequest,
} from './client.js';
export { parseServerModeArgs, runServerModeMcpServer } from './entry.js';
export type { RunServerModeOptions, ServerModeArgs } from './entry.js';
export { createServerModeMcpServer, startServerModeStdioServer } from './server.js';
export type { ServerModeMcpServerOptions, ServerModeToolResult } from './server.js';
export { SERVER_MODE_TOOLS, findServerModeTool } from './tools.js';
export type { ServerModeToolSpec } from './tools.js';
