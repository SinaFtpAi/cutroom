/**
 * `@cutroom/extension-api`: the published, semver-versioned interfaces
 * that extensions implement (`plan/architecture.md` section 19, D-43;
 * contract freeze ahead of P14.09a).
 *
 * Everything here is re-exported from `@cutroom/core`
 * (`src/extensions/`) and `@cutroom/schema`, so the server and the
 * extensions share one definition. An extension imports only this package
 * (section 20), so every type an extension's signature needs is exported
 * here too. `EXTENSION_API_VERSION` is this surface's semver; a breaking
 * change to any export moves its major version.
 */

/**
 * Stable name of the `@cutroom/extension-api` package.
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutroom/extension-api' as const;

export {
  AGENT_ADAPTER_NAMES,
  AGENT_OUTPUT_REJECTED_CODE,
  AGENT_ROLES,
  CutroomError,
  EXTENSION_API_VERSION,
  EXTENSION_CONFIG_INVALID_CODE,
  EXTENSION_POINTS,
  EXTENSION_REGISTRATION_CODE,
  ExtensionConfigEntrySchema,
  ExtensionRegistry,
  REQUIRED_THEME_TOKENS,
  RTL_THEME_LANGUAGES,
  STORAGE_OPERATION_CODE,
  THEME_INVALID_CODE,
  USAGE_WINDOW_KINDS,
  contrastRatio,
  extensionFromModule,
  finding,
  isExtensionPoint,
  listBlockPackManifests,
  loadExtensions,
  parseExtensionConfig,
  parseExtensionConfigEntries,
  registerExtension,
  validateTheme,
} from '@cutroom/core';
export type {
  AgentAdapter,
  AgentAdapterName,
  AgentJob,
  AgentJobBundle,
  AgentMcpServer,
  AgentResult,
  AgentRole,
  AuthFailureReason,
  AuthIdentity,
  AuthProvider,
  AuthRoleGrant,
  AuthVerifyResult,
  BlockPack,
  CutroomExtension,
  ExtensionApi,
  ExtensionConfigEntry,
  ExtensionContext,
  ExtensionPoint,
  ExtensionPointInterfaces,
  ExtensionRegistration,
  LoadExtensionsOptions,
  Finding,
  Frame,
  FrameRange,
  ImportActionWriter,
  ImportPlan,
  ImportPlanRow,
  ImportResult,
  Importer,
  IssueEventInput,
  Location,
  Logger,
  PublishTarget,
  RenderBackend,
  RenderRangeRequest,
  Severity,
  StorageBackend,
  StorageGetOptions,
  StorageObjectInfo,
  StoragePutOptions,
  Theme,
  ThemeFont,
  UsageWindow,
  UsageWindowKind,
} from '@cutroom/core';
export type { Note, NoteScope, NoteTopic, ProjectRole, StationName } from '@cutroom/schema';
