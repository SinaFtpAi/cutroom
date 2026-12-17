/**
 * Extension point interfaces (`plan/architecture.md` sections 14 and 19).
 * `@cutwright/extension-api` publishes this folder; `@cutwright/agents`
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
export { listBlockPackManifests } from './blocks.js';
export type { BlockPack } from './blocks.js';
export {
  EXTENSION_API_VERSION,
  EXTENSION_CONFIG_INVALID_CODE,
  EXTENSION_POINTS,
  EXTENSION_REGISTRATION_CODE,
  isExtensionPoint,
} from './extension.js';
export type {
  CutwrightExtension,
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
export {
  ExtensionConfigEntrySchema,
  ExtensionRegistry,
  parseExtensionConfigEntries,
} from './extension-registry.js';
export type { ExtensionConfigEntry, ExtensionRegistration } from './extension-registry.js';
export {
  extensionFromModule,
  loadExtensions,
  parseExtensionConfig,
  registerExtension,
  resolveExtensionSpecifier,
} from './loader.js';
export type { LoadExtensionsOptions } from './loader.js';
export type { PublishTarget } from './publish.js';
export type { RenderBackend, RenderRangeRequest } from './render-backend.js';
export { STORAGE_OPERATION_CODE } from './storage.js';
export type {
  StorageBackend,
  StorageGetOptions,
  StorageObjectInfo,
  StoragePutOptions,
} from './storage.js';
export {
  REQUIRED_THEME_TOKENS,
  RTL_THEME_LANGUAGES,
  THEME_INVALID_CODE,
  contrastRatio,
  validateTheme,
} from './theme.js';
export type { Theme, ThemeFont } from './theme.js';
