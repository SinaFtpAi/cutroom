/**
 * Extension point interfaces (`plan/architecture.md` sections 14 and 19).
 * `@cutroom/extension-api` publishes this folder; `@cutroom/agents`
 * re-exports the agent runner contract from it.
 */
export {
  AGENT_ADAPTER_NAMES,
  AGENT_OUTPUT_REJECTED_CODE,
  AGENT_ROLES,
  USAGE_WINDOW_KINDS,
} from './agent.js';
export type {
  AgentAdapter,
  AgentAdapterName,
  AgentJob,
  AgentJobBundle,
  AgentMcpServer,
  AgentResult,
  AgentRole,
  IssueEventInput,
  UsageWindow,
  UsageWindowKind,
} from './agent.js';
export type {
  AuthFailureReason,
  AuthIdentity,
  AuthProvider,
  AuthRoleGrant,
  AuthVerifyResult,
} from './auth.js';
export type { BlockPack } from './blocks.js';
export { EXTENSION_API_VERSION, EXTENSION_POINTS, isExtensionPoint } from './extension.js';
export type {
  CutroomExtension,
  ExtensionApi,
  ExtensionContext,
  ExtensionPoint,
  ExtensionPointInterfaces,
} from './extension.js';
export type {
  ImportActionWriter,
  Importer,
  ImportPlan,
  ImportPlanRow,
  ImportResult,
} from './importer.js';
export type { PublishTarget } from './publish.js';
export type { RenderBackend, RenderRangeRequest } from './render-backend.js';
export type {
  StorageBackend,
  StorageGetOptions,
  StorageObjectInfo,
  StoragePutOptions,
} from './storage.js';
export type { Theme, ThemeFont } from './theme.js';
