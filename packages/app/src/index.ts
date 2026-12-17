/**
 * Stable name of the `@cutwright/app` package: the factory web app (P10;
 * `plan/architecture.md` section 2, was `preview/` before D-27).
 *
 * The app is a browser bundle that talks to the server API only, so it
 * may import `@cutwright/schema` (API types) and no other Cutwright package;
 * `eslint.config.js` enforces that. Exported so workspace wiring and smoke
 * tests can verify this package loaded.
 *
 * Task P10.01 adds the shell behind this entry: message catalogues,
 * the theme system, the typed API client, the resuming event stream
 * client, the connection store, the session state machine and the
 * router. The React shell itself is `src/app/App.tsx`, mounted by
 * `src/app/main.tsx` and kept out of this entry so Node-side tests
 * never pull in a browser bundle.
 */
export const packageName = '@cutwright/app' as const;

export {
  APP_LANGUAGES,
  catalogues,
  englishMessages,
  findMissingKeys,
  formatDate,
  formatNumber,
  isAppLanguage,
  languageDirection,
  languageLocale,
  persianMessages,
  resolveLanguage,
  translate,
} from './i18n/messages.js';
export type { AppLanguage, MessageKey } from './i18n/messages.js';
export {
  ThemeFontsSchema,
  ThemeLogoSchema,
  ThemeSchema,
  ThemeTokensSchema,
  defaultTheme,
  parseThemeOverrides,
  resolveTheme,
  themeCssVariables,
} from './theme/theme.js';
export type {
  Theme,
  ThemeFontOverrides,
  ThemeFonts,
  ThemeLogo,
  ThemeLogoOverrides,
  ThemeOverrides,
  ThemeTokenOverrides,
  ThemeTokens,
} from './theme/theme.js';
export { ApiError, CLIENT_FAILURE_CODE, createApiClient } from './api/client.js';
export type {
  ApiClient,
  ApiClientOptions,
  ApiResponseLike,
  FetchLike,
  InboxItem,
  InstanceConfig,
  SessionUserResult,
} from './api/client.js';
export {
  ApiFindingLocationSchema,
  ApiFindingSchema,
  CLIENT_FAILURE_KEYS,
  displayFindings,
  toDisplayFinding,
} from './api/findings.js';
export type { ApiFinding, ClientFailureKind, DisplayFinding } from './api/findings.js';
export {
  createEventStreamClient,
  nextBackoffMs,
  parseServerSentEventBlock,
} from './events/stream.js';
export type { EventStreamClient, EventStreamOptions, ServerSentEvent } from './events/stream.js';
export { createConnectionStore } from './connection/connection.js';
export type { ConnectionState, ConnectionStore } from './connection/connection.js';
export {
  SESSION_STORAGE_KEY,
  clearSession,
  loadSession,
  saveSession,
  sessionReducer,
} from './session/session.js';
export type {
  KeyValueStorage,
  SessionAction,
  SessionState,
  SessionUser,
} from './session/session.js';
export { matchRoute, parsePathname, resolveRoute } from './router/router.js';
export type { ResolvedRoute, ShellRoute } from './router/router.js';
export type {
  AddProjectMemberInput,
  CreateEditInput,
  CreateProjectInput,
  EditState,
  EditSummary,
  FormatKind,
  FormatSummary,
  ProjectDetail,
  ProjectMember,
  ProjectSummary,
  RegisterUploadInput,
  RegisteredUpload,
  StationSummary,
  UpdateProjectInput,
} from './api/client.js';
export {
  formatDurationSeconds,
  orderInboxItems,
  priorityRank,
  reviewEstimateText,
  waitingText,
} from './inbox/inbox.js';
export {
  canAddMembers,
  canEditProject,
  isDeadlineOverdue,
  memberInputError,
  priorityLabelKey,
  projectInputError,
  roleLabelKey,
  sortProjectsByPriority,
} from './projects/projects.js';
export {
  currentStation,
  editStateLabelKey,
  formatKindLabelKey,
  formatLabel,
  queueText,
  sortStationsByOrdinal,
  stationNameLabelKey,
  stationStateLabelKey,
  validateNewEditInput,
} from './edits/edits.js';
export type { NewEditField, NewEditInput, NewEditInputError } from './edits/edits.js';
export {
  UPLOAD_CHUNK_BYTES,
  UploadAbortedError,
  browserUploadTransport,
  clearUploadRecord,
  formatUploadSpeed,
  loadUploadRecord,
  planChunkRanges,
  saveUploadRecord,
  uploadFileResumable,
  uploadFingerprint,
  uploadPercent,
  uploadStorageKey,
} from './upload/upload.js';
export type {
  ChunkRange,
  ResumableUploadOptions,
  ResumableUploadResult,
  UploadFileInfo,
  UploadProgress,
  UploadRecord,
  UploadTransport,
} from './upload/upload.js';
export { RoughCutChapters, formatChapterTimestamp } from './stations/rough-cut/chapters.js';
export type { RoughCutChapter, RoughCutChaptersProps } from './stations/rough-cut/chapters.js';
export { FinalThumbnail } from './stations/final/thumbnail.js';
export type { FinalThumbnailProps } from './stations/final/thumbnail.js';
