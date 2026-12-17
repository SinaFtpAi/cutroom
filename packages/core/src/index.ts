/**
 * Stable name of the `@cutwright/core` package.
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutwright/core' as const;

export { applyDeprecatedEnvAliases, resetDeprecatedEnvAliasWarnings } from './env-aliases.js';

export {
  RATE_23_976,
  RATE_29_97,
  RATE_59_94,
  frameRange,
  frameToSeconds,
  intersectRanges,
  matchingWords,
  normalizedRateKey,
  rangeContains,
  rangeLength,
  rangesOverlap,
  secondsToFrame,
  shiftRange,
  toFrame,
} from './time.js';
export type { Frame, FrameRange, Rate } from './time.js';
export {
  FINDING_CODE_RANGES,
  FINDINGS,
  NOT_IMPLEMENTED_CODE,
  CutwrightError,
  FindingSchema,
  LocationSchema,
  finding,
  notImplemented,
  parsedFindingToFinding,
  stripUndefinedValues,
} from './findings.js';
export type {
  Finding,
  FindingCodeRange,
  FindingRegistryEntry,
  FindingSink,
  Location,
  Severity,
} from './findings.js';
export { ENVELOPE_VERSION, EnvelopeSchema, envelope, makeEnvelopeSchema } from './envelope.js';
export type { Envelope } from './envelope.js';
export { CANONICAL_JSON_CODE, canonicalJson } from './canonical.js';
export {
  CACHE_ARGUMENT_CODE,
  CACHE_CORRUPT_CODE,
  CACHE_IO_CODE,
  ContentStore,
  cacheKey,
  frameRangeDigest,
  normalizeRate,
} from './cache.js';
export type {
  ActionEntry,
  BlobRef,
  CacheOperationOptions,
  PruneReport,
  VerifyReport,
} from './cache.js';
export {
  GRAPH_CYCLE_CODE,
  GRAPH_KIND_NOT_IMPLEMENTED_CODE,
  GRAPH_PLAN_INVALID_CODE,
  GRAPH_PORT_MISMATCH_CODE,
  GRAPH_TARGET_INVALID_CODE,
  buildPlan,
  explainPlan,
  outputAssetKey,
  safeFilesystemName,
  selectTargets,
  topologicalOrder,
  unknownNodeKindError,
} from './graph.js';
export type {
  AnyNodeKind,
  Asset,
  BuildPlanOptions,
  CacheKeyInput,
  ExplainPlanOptions,
  ExternalAsset,
  Logger,
  NodeCacheSnapshot,
  NodeContext,
  NodeKind,
  NodeKindLookup,
  NodeSpec,
  Plan,
  PlanExplanationReason,
  PlanNodeExplanation,
  PlanSelection,
  PlanSelectionOptions,
  PortInputHash,
  PortType,
} from './graph.js';
export { NodeKindRegistry } from './registry.js';
export {
  ENGINE_NODES,
  ENGINE_REGISTRY,
  benchHostKey,
  defaultDeviceForEngine,
  defaultEngineForNode,
  enginesForNode,
  findEngine,
  listEngineChoices,
  loadBenchReportFromDir,
  parseBenchReport,
  resolveEngineChoice,
} from './engines.js';
export type {
  BenchEngineEntry,
  BenchReport,
  EngineChoice,
  EngineChoiceSource,
  EngineDevice,
  EngineQualitySpec,
  EngineRuntime,
  EngineSpec,
  ResolveEngineChoiceInput,
} from './engines.js';
export {
  BENCH_DATA_CODE,
  BENCH_IO_CODE,
  aggregateBenchRuns,
  benchReportFileName,
  extractTranscriptWords,
  mergeBenchReports,
  metricIsLowerBetter,
  qualityPasses,
  renderBenchMarkdown,
  runBench,
  validateBenchReport,
  wordErrorRate,
  wordsWithinRatio,
  writeBenchMarkdownFile,
  writeBenchReportFile,
} from './bench/index.js';
export type {
  BenchEngineRunner,
  BenchRunOutcome,
  BenchRunReport,
  BenchRunRequest,
  BenchRunResult,
  ResolvedBenchFixture,
  RunBenchOptions,
  TranscriptWord,
} from './bench/index.js';
export {
  ENGINE_BENCH_FAILED_CODE,
  ENGINE_DEVICE_CODE,
  ENGINE_LICENCE_CODE,
  UNKNOWN_ENGINE_CODE,
  UNKNOWN_NODE_ENGINE_CODE,
  lintPresetEngines,
} from './lint/engines.js';
export type {
  EngineLintLocations,
  LintPresetEnginesOptions,
  NodeEngineSelection,
} from './lint/engines.js';
export {
  AUDIO_CHAIN_MAX_LUFS,
  AUDIO_CHAIN_MAX_LIMITER,
  AUDIO_CHAIN_MAX_TRUE_PEAK_DB,
  AUDIO_CHAIN_MIN_LUFS,
  AUDIO_CHAIN_MIN_LIMITER,
  AUDIO_CHAIN_MIN_TRUE_PEAK_DB,
  COMPILE_ERROR_CODE,
  FONTS_DIR_ENV_VAR,
  HEAD_TRACK_ASSET_KEY,
  MIX_MAX_HIGHPASS_HZ,
  MIX_MAX_UNDER_VOICE_LU,
  MIX_MIN_UNDER_VOICE_LU,
  MUSIC_BED_ASSET_KEY,
  OVERLAY_CARD_ASSET_KEY,
  compile,
  compileReelShape,
  compileStoryShape,
  fontManifestForDir,
  fontsDirFromEnv,
  plannedNodeKinds,
  plannedRegistry,
  rateFromFps,
  resolveFontsDir,
  sourceAssetKey,
  sourceAudioAssetKey,
} from './compile.js';
export type { CompileOptions, CompileShapeEntry } from './compile.js';
export { summarizePlan } from './compile/reel.js';
export type { PlanHeavyStep, PlanSummary } from './compile/reel.js';
export {
  EDIT_RUNNING_CODE,
  EXECUTOR_ARGUMENT_CODE,
  EXECUTOR_INTERRUPTED_CODE,
  EXECUTOR_NODE_FAILED_CODE,
  EXECUTOR_PARAMS_INVALID_CODE,
  executePlan,
} from './executor.js';
export type { ExecutePlanOptions, RunOutcome } from './executor.js';
export {
  HEAVY_LOCK_PATH,
  GPU_LOCK_PATH,
  GPU_LOCK_PATH_ENV_VAR,
  LOCK_IO_CODE,
  STALE_LOCK_TAKEOVER_CODE,
  FileLocks,
  gpuLockPathFromEnv,
  resolveGpuLockPath,
} from './locks.js';
export type { FileLocksOptions, LockHandle, Locks } from './locks.js';
export { fingerprintIssue, normaliseIssueMessage } from './issues/fingerprint.js';
export type { IssueFingerprintInput } from './issues/fingerprint.js';
export {
  ISSUES_ARGUMENT_CODE,
  ISSUE_NEAR_DUPLICATE_THRESHOLD,
  IssueGroupSchema,
  groupIssueEvents,
  issueEventInputForFinding,
  issueEventInputsForFindings,
  issueTitleSimilarity,
  makeIssueEvent,
} from './issues/events.js';
export type {
  IssueEventSink,
  IssueFindingContext,
  IssueGroup,
  IssueRecordInput,
} from './issues/events.js';
export { ISSUES_CORRUPT_CODE, ISSUES_IO_CODE, IssueStore } from './issues/store.js';
export type { IssueStoreOptions } from './issues/store.js';
export { FEEDBACK_ARGUMENT_CODE, makeFeedbackEvent } from './feedback/events.js';
export type { FeedbackEventInput } from './feedback/events.js';
export { FEEDBACK_CORRUPT_CODE, FEEDBACK_IO_CODE, FeedbackStore } from './feedback/store.js';
export type { FeedbackStoreOptions } from './feedback/store.js';
export { RUNSTATE_CORRUPT_CODE, RUNSTATE_IO_CODE, loadRunState, saveRunState } from './runstate.js';
export type { NodeRunRecord, NodeStatus, RunState } from './runstate.js';
export type { ProgressEvent, ProgressSink } from './progress.js';
export {
  FEEDBACK_FILE_NAME,
  FORMATS_FILE_NAME,
  FeedbackRangeSchema,
  FeedbackSyncEventSchema,
  ISSUES_FILE_NAME,
  IssueSyncEventSchema,
  PulledFormatSchema,
  SYNC_BATCH_SIZE,
  SYNC_FILE_CORRUPT_CODE,
  SYNC_SERVER_REJECTED_CODE,
  pullSyncFormats,
  pushSyncEvents,
} from './sync/index.js';
export type {
  FeedbackSyncEvent,
  IssueSyncEvent,
  PulledFormat,
  SyncPullOptions,
  SyncPullReport,
  SyncPushOptions,
  SyncPushReport,
  SyncTransport,
} from './sync/index.js';
export { CompletePresetSchema, explainPreset, resolvePreset, textBanDashes } from './preset.js';
export type { PresetExplanation, PresetExplanationEntry, Resolved } from './preset.js';
export { OldCutSchema, readOldCut, resolveMigrateSourceDir } from './migrate/cut.js';
export type {
  CutMigration,
  CutMigrationResult,
  MigrationReportEntry,
  OldCut,
  ReadOldCutOptions,
} from './migrate/cut.js';
export {
  OldChoicesSchema,
  OldTakesLineSchema,
  OldTakesSchema,
  OldTakeSchema,
  readOldTakes,
} from './migrate/takes.js';
export type {
  MigratedTakeAssignment,
  OldTakes,
  ReadOldTakesOptions,
  TakesMigration,
  TakesMigrationResult,
} from './migrate/takes.js';
export {
  OldCaptionGroupSchema,
  OldCaptionsSchema,
  readOldCaptions,
  readOldTextFile,
} from './migrate/captions.js';
export type {
  CaptionsMigration,
  CaptionsMigrationResult,
  OldTextFile,
} from './migrate/captions.js';
export {
  OldBedSchema,
  OldMasterSchema,
  OldSfxCueSchema,
  OldSoundSchema,
  readOldSound,
} from './migrate/sound.js';
export type { OldSound, SoundMigration, SoundMigrationResult } from './migrate/sound.js';
export { readOldScenes, SERIES_SCENE_MAP } from './migrate/scenes.js';
export type {
  SceneCueTemplate,
  SceneMapEntry,
  SceneMigrationReportEntry,
  ScenesMigration,
  ScenesMigrationResult,
} from './migrate/scenes.js';
export {
  TIMELINE_INVALID_CODE,
  TIMELINE_OPERATION_CODE,
  TIMELINE_TRANSITION_FIT_CODE,
  append,
  assertValidTimeline,
  collectDroppedFeatures,
  createClip,
  createGap,
  createStack,
  createTimeline,
  createTrack,
  createTransition,
  duration,
  enabledTimelineTracks,
  flatten,
  insert,
  interchangeWriteError,
  rangeOf,
  split,
  timelineError,
  timelineFinding,
  toOtioJson,
  trim,
  validateStack,
  validateTimeline,
  validateTrack,
  writeEdl,
  writeFcpxml,
  writeOtio,
} from './timeline/index.js';
export type {
  Clip,
  ClipKind,
  CreateClipOptions,
  CreateGapOptions,
  CreateTrackOptions,
  DroppedFeature,
  DroppedFeatureKind,
  FcpxmlOptions,
  Gap,
  OtioObject,
  Stack,
  StackChild,
  Timeline,
  TimelineFindingCode,
  TimelineNode,
  Track,
  TrackChild,
  TrackKind,
  Transition,
} from './timeline/index.js';
export {
  AGENT_ADAPTER_NAMES,
  AGENT_OUTPUT_REJECTED_CODE,
  AGENT_ROLES,
  EXTENSION_API_VERSION,
  EXTENSION_CONFIG_INVALID_CODE,
  EXTENSION_POINTS,
  EXTENSION_REGISTRATION_CODE,
  REQUIRED_THEME_TOKENS,
  RTL_THEME_LANGUAGES,
  STORAGE_OPERATION_CODE,
  THEME_INVALID_CODE,
  USAGE_WINDOW_KINDS,
  contrastRatio,
  ExtensionConfigEntrySchema,
  ExtensionRegistry,
  extensionFromModule,
  isExtensionPoint,
  listBlockPackManifests,
  loadExtensions,
  parseExtensionConfig,
  parseExtensionConfigEntries,
  registerExtension,
  resolveExtensionSpecifier,
  validateTheme,
} from './extensions/index.js';
export type {
  ExtensionConfigEntry,
  ExtensionRegistration,
  LoadExtensionsOptions,
} from './extensions/index.js';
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
  CutwrightExtension,
  ExtensionApi,
  ExtensionContext,
  ExtensionPoint,
  ExtensionPointInterfaces,
  ImportActionWriter,
  ImportPlan,
  ImportPlanRow,
  ImportResult,
  Importer,
  IssueEventInput,
  PublishTarget,
  RenderBackend,
  RenderRangeRequest,
  StorageBackend,
  StorageGetOptions,
  StorageObjectInfo,
  StoragePutOptions,
  Theme,
  ThemeFont,
  UsageWindow,
  UsageWindowKind,
} from './extensions/index.js';
