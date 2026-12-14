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
export { ROUTES, buildOpenApiDocument } from './routes/index.js';
export type { OpenApiDocument, RouteDefinition } from './routes/index.js';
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
