/**
 * The `@cutwright/mcp` package: the stdio MCP server whose tools mirror the
 * `cutwright` commands, plus the edit and station scope that bounds what a
 * scoped server may read and write (task P7.04, feature F-63).
 */
export { MCP_CHILD_ENV_KEYS, agentChildEnvironment, createSpawnRunner } from './runner.js';
export type { CommandEnvelope, CommandRunner } from './runner.js';
export {
  PATH_OUTSIDE_EDIT_CODE,
  STATION_WRITABLE_FILES,
  WRITE_OUTSIDE_STATION_CODE,
  CONFIRM_REQUIRED_CODE,
  confirmFinding,
  editFolderFinding,
  parseStationScope,
  resolveScopedPath,
  scopedEditReferenceFinding,
  stationToolWriteFinding,
  stationWriteFinding,
} from './scope.js';
export type { EditScope } from './scope.js';
export { MCP_TOOLS, findTool } from './tools.js';
export type { McpToolSpec } from './tools.js';
export { ACTION_MCP_TOOLS, findActionTool, findActionToolByAction } from './actions.js';
export type { McpActionToolSpec } from './actions.js';
export { createMcpServer, startStdioServer } from './server.js';
export type { McpServerOptions, McpToolResult } from './server.js';
export { SKILL_PACK_URI_PREFIX, listSkillResources, registerSkillResources } from './skills.js';
export type { SkillResourceFile, SkillResourceOptions } from './skills.js';
