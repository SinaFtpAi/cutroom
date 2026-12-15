/**
 * The formats module (task P10.14): the formats list page, the format
 * page with its hand editor, version history, diff and undo, the pure
 * format rules and the typed formats API client. Integration
 * re-exports these from the package entry when it wires the format
 * routes.
 */
export { createFormatsApiClient } from './api.js';
export type { FormatsApi, FormatsApiClientOptions } from './api.js';
export { diffValues } from './diff.js';
export { FormatContent } from './FormatContent.js';
export type { FormatContentProps } from './FormatContent.js';
export { FormatEditor } from './FormatEditor.js';
export type { FormatEditorProps } from './FormatEditor.js';
export { FormatPage } from './FormatPage.js';
export type { FormatPageProps } from './FormatPage.js';
export { FormatsPage } from './FormatsPage.js';
export type { FormatsPageProps } from './FormatsPage.js';
export {
  applyVersion,
  buildUndoDraft,
  canEditFormat,
  diffFormatVersions,
  draftFromVersion,
  effectiveVersionStations,
  emptyVersionDraft,
  formatDiffValue,
  formatDraftSourceKey,
  formatPath,
  formatVersionAuthorText,
  formatsPath,
  latestFormatVersion,
  parentVersion,
  presetSummary,
  sortFormats,
  toggleStation,
  validateVersionDraft,
  versionHistory,
  versionLabel,
  versionNumber,
} from './formats.js';
export {
  findMissingFormatsKeys,
  formatsCatalogues,
  formatsEnglishMessages,
  formatsPersianMessages,
  translateFormats,
} from './messages.js';
export type { FormatsMessageKey } from './messages.js';
export type {
  FormatVersionChange,
  FormatVersionDiff,
  FormatVersionDraft,
  FormatVersionEntry,
  FormatVersionView,
  FormatView,
  PresetSummary,
} from './types.js';
export { VersionHistory } from './VersionHistory.js';
export type { VersionHistoryProps } from './VersionHistory.js';
