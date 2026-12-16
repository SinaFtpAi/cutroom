import type { EditExportMeta, FormatRecord, FormatVersionRecord } from './types.js';
import type { StationEditRecord, StationVersionRecord } from '../stations/index.js';

/**
 * The edit and edit-version methods the version service needs: the
 * station store already satisfies this shape, so both services share
 * one edit version chain with no adapter (`P9.09` store precedent).
 */
export interface EditVersionStorePort {
  /** Stores one edit record (create or update). */
  saveEdit(record: StationEditRecord): Promise<StationEditRecord>;
  /** Finds one edit by id. */
  getEdit(editId: string): Promise<StationEditRecord | undefined>;
  /** Lists every edit record. */
  listEdits(): Promise<StationEditRecord[]>;
  /** Stores one edit version. */
  saveVersion(record: StationVersionRecord): Promise<StationVersionRecord>;
  /** Finds one edit version by id. */
  getVersion(versionId: string): Promise<StationVersionRecord | undefined>;
  /** Lists one edit's versions in write order. */
  listVersionsForEdit(editId: string): Promise<StationVersionRecord[]>;
}

/**
 * Format, format-version and edit-location persistence the version
 * service needs. The in-memory default replaces the PostgreSQL query
 * layer once it lands; `FileVersionStore` persists the same shapes for
 * the CLI pull/push/export commands in the dev seam.
 */
export interface VersionMetadataStore {
  /** Stores one format row (create or update). */
  saveFormat(record: FormatRecord): Promise<FormatRecord>;
  /** Finds one format by id. */
  getFormat(formatId: string): Promise<FormatRecord | undefined>;
  /** Lists every format row. */
  listFormats(): Promise<FormatRecord[]>;
  /** Stores one format version row. */
  saveFormatVersion(record: FormatVersionRecord): Promise<FormatVersionRecord>;
  /** Finds one format version by id. */
  getFormatVersion(versionId: string): Promise<FormatVersionRecord | undefined>;
  /** Lists one format's versions in write order. */
  listFormatVersions(formatId: string): Promise<FormatVersionRecord[]>;
  /** Stores one edit's export location metadata. */
  saveEditMeta(record: EditExportMeta): Promise<EditExportMeta>;
  /** Finds one edit's export location metadata. */
  getEditMeta(editId: string): Promise<EditExportMeta | undefined>;
  /** Lists every edit's export location metadata. */
  listEditMeta(): Promise<EditExportMeta[]>;
}

/**
 * The complete store seam of {@link VersionService}: edit versions from
 * the station port plus formats, format versions and edit metadata.
 */
export interface VersionStore extends EditVersionStorePort, VersionMetadataStore {}

/**
 * Deep-copies one stored value so callers cannot mutate history through
 * a returned record.
 *
 * @param value - Value to copy.
 * @returns The copy.
 */
function clone<T>(value: T): T {
  return structuredClone(value);
}

/**
 * Process-local version store for tests and the dev server, matching the
 * `InMemoryStationStore` precedent until PostgreSQL queries land.
 */
export class InMemoryVersionStore implements VersionStore {
  /** Edits by id. */
  readonly #edits = new Map<string, StationEditRecord>();
  /** Versions by edit id, in write order. */
  readonly #versions = new Map<string, StationVersionRecord[]>();
  /** Formats by id. */
  readonly #formats = new Map<string, FormatRecord>();
  /** Format versions by format id, in write order. */
  readonly #formatVersions = new Map<string, FormatVersionRecord[]>();
  /** Edit export metadata by edit id. */
  readonly #editMeta = new Map<string, EditExportMeta>();

  /** Stores one edit record. */
  saveEdit(record: StationEditRecord): Promise<StationEditRecord> {
    this.#edits.set(record.id, clone(record));
    return Promise.resolve(clone(record));
  }

  /** Finds one edit by id. */
  getEdit(editId: string): Promise<StationEditRecord | undefined> {
    const found = this.#edits.get(editId);
    return Promise.resolve(found === undefined ? undefined : clone(found));
  }

  /** Lists every edit record. */
  listEdits(): Promise<StationEditRecord[]> {
    return Promise.resolve(clone([...this.#edits.values()]));
  }

  /** Stores one edit version at the end of its edit's chain. */
  saveVersion(record: StationVersionRecord): Promise<StationVersionRecord> {
    const versions = this.#versions.get(record.editId) ?? [];
    versions.push(clone(record));
    this.#versions.set(record.editId, versions);
    return Promise.resolve(clone(record));
  }

  /** Finds one edit version by id. */
  getVersion(versionId: string): Promise<StationVersionRecord | undefined> {
    for (const versions of this.#versions.values()) {
      const found = versions.find((version) => version.id === versionId);
      if (found !== undefined) {
        return Promise.resolve(clone(found));
      }
    }
    return Promise.resolve(undefined);
  }

  /** Lists one edit's versions in write order. */
  listVersionsForEdit(editId: string): Promise<StationVersionRecord[]> {
    return Promise.resolve(clone(this.#versions.get(editId) ?? []));
  }

  /** Stores one format row. */
  saveFormat(record: FormatRecord): Promise<FormatRecord> {
    this.#formats.set(record.id, clone(record));
    return Promise.resolve(clone(record));
  }

  /** Finds one format by id. */
  getFormat(formatId: string): Promise<FormatRecord | undefined> {
    const found = this.#formats.get(formatId);
    return Promise.resolve(found === undefined ? undefined : clone(found));
  }

  /** Lists every format row. */
  listFormats(): Promise<FormatRecord[]> {
    return Promise.resolve(clone([...this.#formats.values()]));
  }

  /** Stores one format version at the end of its format's chain. */
  saveFormatVersion(record: FormatVersionRecord): Promise<FormatVersionRecord> {
    const versions = this.#formatVersions.get(record.formatId) ?? [];
    versions.push(clone(record));
    this.#formatVersions.set(record.formatId, versions);
    return Promise.resolve(clone(record));
  }

  /** Finds one format version by id. */
  getFormatVersion(versionId: string): Promise<FormatVersionRecord | undefined> {
    for (const versions of this.#formatVersions.values()) {
      const found = versions.find((version) => version.id === versionId);
      if (found !== undefined) {
        return Promise.resolve(clone(found));
      }
    }
    return Promise.resolve(undefined);
  }

  /** Lists one format's versions in write order. */
  listFormatVersions(formatId: string): Promise<FormatVersionRecord[]> {
    return Promise.resolve(clone(this.#formatVersions.get(formatId) ?? []));
  }

  /** Stores one edit's export metadata. */
  saveEditMeta(record: EditExportMeta): Promise<EditExportMeta> {
    this.#editMeta.set(record.editId, clone(record));
    return Promise.resolve(clone(record));
  }

  /** Finds one edit's export metadata. */
  getEditMeta(editId: string): Promise<EditExportMeta | undefined> {
    const found = this.#editMeta.get(editId);
    return Promise.resolve(found === undefined ? undefined : clone(found));
  }

  /** Lists every edit's export metadata. */
  listEditMeta(): Promise<EditExportMeta[]> {
    return Promise.resolve(clone([...this.#editMeta.values()]));
  }
}
