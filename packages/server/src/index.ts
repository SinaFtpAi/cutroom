/**
 * Stable name of the `@cutroom/server` package: the factory's HTTP API,
 * accounts and roles, scheduler and pools, workers, event stream, media
 * store, and export and import (P9; `plan/architecture.md` sections 12,
 * 13, 17 and 18).
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutroom/server' as const;

export { createServerApp } from './app/index.js';
export type { ServerApp, ServerAppOptions } from './app/index.js';
export {
  ACCOUNT_STORE_CORRUPT_CODE,
  ACCOUNT_STORE_LOCK_TIMEOUT_CODE,
  CSRF_FAILED_CODE,
  CSRF_HEADER_NAME,
  FORBIDDEN_CODE,
  INVALID_REQUEST_CODE,
  LOGIN_FAILED_CODE,
  LOGIN_RATE_LIMITED_CODE,
  ROUTE_NOT_FOUND_CODE,
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
  UNAUTHENTICATED_CODE,
  USER_EXISTS_CODE,
  USER_NOT_FOUND_CODE,
  AuthService,
  FileAccountStore,
  InMemoryAccountStore,
  hashPassword,
  sha256Hex,
  toPublicUser,
  verifyPassword,
} from './auth/index.js';
export type {
  AccountStore,
  AuthServiceOptions,
  AuthenticatedSession,
  CreateUserInput,
  LoginResult,
  PublicUser,
  SessionRecord,
  UserRecord,
} from './auth/index.js';
export {
  BoundedEventLog,
  EVENT_LOG_MAX_ENTRIES,
  EVENT_POLL_INTERVAL_MS,
  EventHub,
  INVALID_EVENT_ID_CODE,
  MEMBERSHIP_REFRESH_INTERVAL_MS,
  NOTIFY_CHANNEL,
  PROGRESS_COALESCE_WINDOW_MS,
  SSE_HEARTBEAT_MS,
  StaticProjectMemberships,
  attachEventStream,
  eventReachesViewer,
  formatEventFrame,
  formatResyncFrame,
  parseLastEventId,
} from './events/index.js';
export type {
  AppNotification,
  EventHubOptions,
  EventLogRead,
  EventViewer,
  JobStreamEvent,
  ListenClient,
  NotificationStreamEvent,
  PresenceStreamEvent,
  ProgressStreamEvent,
  ProjectMembershipProvider,
  SseRawResponse,
  StoredStreamEvent,
  StreamEvent,
  StreamEventInput,
  StreamListener,
  SubscribeOptions,
  Subscription,
} from './events/index.js';
export { InMemoryNotificationStore, NotificationService } from './notifications/index.js';
export type {
  NewNotification,
  NotificationServiceOptions,
  NotificationStore,
  NotifyInput,
} from './notifications/index.js';
export {
  DISK_RESERVE_CODE,
  INVALID_MEDIA_REQUEST_CODE,
  MEDIA_NOT_FOUND_CODE,
  MEDIA_STORAGE_FAILED_CODE,
  RANGE_NOT_SATISFIABLE_CODE,
  UPLOAD_SIZE_MISMATCH_CODE,
  InMemoryMediaStore,
  LocalDiskMediaStore,
  assertDiskAdmission,
  isSha256Hex,
  mediaPathFor,
  parseRangeHeader,
  systemDiskSpace,
} from './media/index.js';
export type {
  ByteRange,
  DiskAdmissionInput,
  DiskSpaceProvider,
  MediaMirror,
  MediaObjectRecord,
  MediaStore,
} from './media/index.js';
export {
  LocalDiskStorageBackend,
  S3StorageBackend,
  createLocalAuthExtension,
  createLocalStorageExtension,
  createS3StorageConfigExtension,
  createS3StorageExtension,
  localAuthProvider,
  parseS3ListPage,
  s3StorageFromConfig,
  sha256HexDigest,
  signS3Request,
  storageMirror,
} from './extensions/index.js';
export type { S3StorageOptions, SignedS3Request } from './extensions/index.js';
export {
  CHUNK_CHECKSUM_MISMATCH_CODE,
  UPLOAD_NOT_FOUND_CODE,
  UPLOAD_NOT_RECEIVING_CODE,
  UPLOAD_OFFSET_MISMATCH_CODE,
  InMemoryUploadStore,
  UploadService,
} from './uploads/index.js';
export type {
  ChunkChecksum,
  CreateUploadInput,
  UploadRecord,
  UploadServiceOptions,
  UploadStore,
} from './uploads/index.js';
export { accountMeetsMinimum, roleAtLeast } from './roles/index.js';
export type { RouteMinimumRole } from './roles/index.js';
export { InMemorySyncEventStore } from './sync/index.js';
export type {
  InsertFeedbackEventInput,
  InsertIssueEventInput,
  StoredFeedbackEvent,
  StoredIssueEvent,
  SyncEventStore,
} from './sync/index.js';
export { ROUTES, buildOpenApiDocument } from './routes/index.js';
export type { OpenApiDocument, RouteDefinition } from './routes/index.js';
export {
  DEFAULT_PRESSURE_THRESHOLDS,
  PressureGate,
  SCHEDULER_CONFIG_CODE,
  Scheduler,
  compareQueueJobs,
  computeFairShareDebts,
  computeQueueEtas,
  deriveHeavySlots,
  derivePoolSlots,
  estimateCorrectionFactor,
  estimateJobSeconds,
  isClaimBlockedByPressure,
  isLeaseExpired,
  median,
  parsePressureSomeAvg10,
  pressureBlockReason,
  queueEtaSeconds,
  readPressureSnapshot,
  selectNextQueuedJob,
  sortQueueJobs,
  throwSchedulerConfigError,
} from './scheduler/index.js';
export type {
  BenchEstimateInput,
  EstimateSample,
  JobPool,
  JobState,
  MachineCapacity,
  PressureSnapshot,
  PressureThresholds,
  QueueJobView,
  SchedulerEvent,
  SchedulerOptions,
} from './scheduler/index.js';

export {
  ProgressThrottle,
  WORKER_INVALID_CODE,
  WORKER_MIRROR_CODE,
  WORKER_PROGRESS_INTERVAL_MS,
  Worker,
  WorkerJobPayloadSchema,
  createDatabase,
  createDatabaseJobReleaser,
  createDatabaseRunMirror,
  fallbackPlanHash,
} from './worker/index.js';
export type {
  DatabaseConnection,
  JobReleaser,
  ProgressThrottleOptions,
  ProgressUnit,
  RunMirrorPort,
  RunMirrorRecord,
  WorkerExecutionContext,
  WorkerExecutionResult,
  WorkerJobExecutor,
  WorkerJobOutcome,
  WorkerJobOutcomeKind,
  WorkerJobPayload,
  WorkerJobStreamEvent,
  WorkerNodeOutcome,
  WorkerOptions,
  WorkerProgressEvent,
  WorkerProgressInput,
  WorkerSchedulerPort,
  WorkerStreamEvent,
  WorkerSummary,
} from './worker/index.js';

export {
  HOLD_IDLE_TIMEOUT_SECONDS,
  MAX_AUTO_FIX_ROUNDS,
  NOTE_SCOPES,
  NOTE_TOPICS,
  NoteInputSchema,
  NoteSchema,
  STATION_EVENT_KINDS,
  STATION_NAMES,
  STATION_STATES,
  STATION_TRANSITIONS,
  StationEventKindSchema,
  StationNameSchema,
  StationStateSchema,
  changedOutputKeys,
  directChangeTarget,
  nextStationState,
} from './contracts/index.js';
export {
  DIRECT_CHANGE_CONFLICT_CODE,
  DIRECT_CHANGE_INVALID_CODE,
  EDIT_NOT_FOUND_CODE,
  STATION_HOLD_CONFLICT_CODE,
  STATION_NOT_FOUND_CODE,
  STATION_TRANSITION_CODE,
  InMemoryStationStore,
  StationService,
  applyDirectChangeToSpec,
  canonicalJson,
  computeStationOutputHashes,
  directChangeSummary,
  sha256HexOf,
} from './stations/index.js';
export type {
  AppliedDirectChange,
  ApplyDirectChangeOptions,
  CreateEditStationsInput,
  DirectChangeOutcome,
  DirectChangeRecord,
  StationDraftOptions,
  StationEditRecord,
  StationEventRecord,
  StationRecord,
  StationServiceOptions,
  StationStore,
  StationVersionRecord,
} from './stations/index.js';
export { notifyAgentPauses, pauseReasonText, planAgentPauses } from './agents/pause.js';
export type {
  AgentJobPauseReason,
  AgentPause,
  AgentPauseNotifier,
  AgentPausePlan,
  JobPoolKind,
  PausableJob,
  PauseNotification,
  PausedJob,
} from './agents/pause.js';
export type {
  Actor,
  DirectChange,
  DirectChangeKind,
  Note,
  NoteInput,
  NoteScope,
  NoteTopic,
  StationEvent,
  StationEventKind,
  StationHold,
  StationName,
  StationOutputHashes,
  StationState,
  StationStreamEvent,
} from './contracts/index.js';
export {
  BUNDLE_MAX_EXAMPLES,
  BUNDLE_MAX_FINDINGS,
  BUNDLE_MAX_NOTES,
  BUNDLE_MAX_PART_BYTES,
  BUNDLE_MAX_STILLS,
  buildStationBundleContents,
  parseStationSkillManifest,
  playbookSectionFor,
  readStationSkillText,
} from './agents/bundle.js';
export type {
  BuildStationBundleInput,
  StationBundleContents,
  StationBundleExampleInput,
  StationBundleStillInput,
  StationSkillManifest,
} from './agents/bundle.js';
