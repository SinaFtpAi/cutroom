/**
 * Version history, diffs, undo and format versions (P9.13, F-106).
 * Edit versions share the station line's store so every write (create,
 * direct change, revision, push, undo) is one versioned chain; format
 * versions carry the same parent, author and reason rules.
 */
export { VersionService } from './service.js';
export type {
  AppendEditVersionInput,
  CreateEditInput,
  CreateFormatInput,
  PublishFormatVersionInput,
  VersionServiceOptions,
} from './service.js';
export { InMemoryVersionStore } from './store.js';
export type { EditVersionStorePort, VersionMetadataStore, VersionStore } from './store.js';
export { FileVersionStore } from './file-store.js';
export { diffSpecs } from './diff.js';
export { editFolderName, kindFolderFor, parseEditFolderName, slugifyTitle } from './slug.js';
export {
  EXPORT_IO_CODE,
  FORMAT_NOT_FOUND_CODE,
  GIT_MIRROR_CODE,
  PULL_FOLDER_CODE,
  STALE_VERSION_CODE,
  VERSION_INVALID_CODE,
  VERSION_NOT_FOUND_CODE,
} from './codes.js';
export type {
  EditExportMeta,
  EditRecord,
  EditVersionRecord,
  FormatRecord,
  FormatVersionRecord,
  VersionChange,
  VersionDiff,
} from './types.js';
