import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

import { z } from 'zod';

import { CutwrightError, finding } from '@cutwright/core';
import { ActorSchema, PresetSchema, StationNameSchema } from '@cutwright/schema';

import { EXPORT_IO_CODE } from './codes.js';
import { filesystemErrorCode } from './fs-errors.js';
import { PATH_SAFE_SLUG_PATTERN } from './slug.js';
import type { VersionStore } from './store.js';
import type { EditExportMeta, FormatRecord, FormatVersionRecord } from './types.js';
import type { StationEditRecord, StationVersionRecord } from '../stations/index.js';

/** Format kinds of section 11; kept local because schema exports only STATION_KINDS. */
const FormatKindSchema = z.enum(['reel', 'story', 'youtube']);

/** Path-safe creator or edit slug stored in version metadata. */
const PathSafeSlugSchema = z
  .string()
  .regex(PATH_SAFE_SLUG_PATTERN, 'must be a single lowercase path-safe segment');

/** Serialized edit record schema (section 11 `edits` plus the station view). */
const EditRecordSchema = z.strictObject({
  id: z.string().min(1),
  projectId: z.string().min(1),
  title: z.string(),
  kind: FormatKindSchema,
  fps: z.number().positive(),
  latestVersionId: z.string().min(1).nullable(),
  createdAt: z.string().min(1),
});

/** Serialized edit version schema (section 11 `edit_versions`). */
const EditVersionSchema = z.strictObject({
  id: z.string().min(1),
  editId: z.string().min(1),
  parentId: z.string().min(1).nullable(),
  specSha256: z.string().regex(/^[0-9a-f]{64}$/),
  spec: z.record(z.string(), z.unknown()),
  author: ActorSchema,
  reason: z.string(),
  createdAt: z.string().min(1),
});

/** Serialized format row schema. */
const FormatSchema = z.strictObject({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  creatorId: z.string().min(1),
  kind: FormatKindSchema,
  currentVersionId: z.string().min(1).nullable(),
  creatorSlug: PathSafeSlugSchema,
  workspaceName: z.string().min(1),
  createdAt: z.string().min(1),
});

/** Serialized format version row schema. */
const FormatVersionSchema = z.strictObject({
  id: z.string().min(1),
  formatId: z.string().min(1),
  parentId: z.string().min(1).nullable(),
  preset: PresetSchema,
  playbook: z.string(),
  rubric: z.string(),
  golden: z.string().optional(),
  stations: z.array(StationNameSchema),
  author: ActorSchema,
  reason: z.string(),
  createdAt: z.string().min(1),
});

/** Serialized edit export metadata schema. */
const EditMetaSchema = z.strictObject({
  editId: z.string().min(1),
  formatId: z.string().min(1).nullable(),
  creatorSlug: PathSafeSlugSchema,
  slug: PathSafeSlugSchema,
  number: z.number().int().nonnegative(),
});

/** The complete JSON state of one version data file. */
const FileStateSchema = z.strictObject({
  edits: z.array(EditRecordSchema),
  versions: z.array(EditVersionSchema),
  formats: z.array(FormatSchema),
  formatVersions: z.array(FormatVersionSchema),
  editMeta: z.array(EditMetaSchema),
});

/** Parsed JSON state of the version data file. */
type FileState = z.output<typeof FileStateSchema>;

/**
 * The empty state a missing file reads as, so the first CLI write needs
 * no setup step.
 *
 * @returns Fresh empty state.
 */
function emptyState(): FileState {
  return { edits: [], versions: [], formats: [], formatVersions: [], editMeta: [] };
}

/**
 * Builds the finding for an unreadable, corrupt or unwritable data file.
 *
 * @param filePath - Data file path.
 * @param detail - What failed.
 * @param cause - Underlying error.
 * @returns The CutwrightError.
 */
function dataFileError(filePath: string, detail: string, cause?: unknown): CutwrightError {
  const built = finding(EXPORT_IO_CODE, {
    message: `The version data file at ${filePath} ${detail}.`,
    hint: `Fix or remove the version data file at ${filePath}, then run the command again.`,
    data: { filePath },
  });
  return cause === undefined ? new CutwrightError(built) : new CutwrightError(built, { cause });
}

/**
 * Formats zod validation issues into one short detail string for a data
 * file finding.
 *
 * @param error - Zod validation error.
 * @returns Semicolon-joined issue descriptions.
 */
function describeIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 3)
    .map((issue) => [...issue.path.map(String), issue.message].join(' '))
    .join('; ');
}

/**
 * JSON-file version store for the dev seam shared by `cutwright pull`,
 * `cutwright push`, `cutwright export` and tests: one small file rewritten
 * atomically on every mutation. The PostgreSQL query layer replaces this
 * store when it lands, the same seam `FileAccountStore` uses for accounts.
 */
export class FileVersionStore implements VersionStore {
  /** Per-path mutation queues shared by every instance in this process. */
  static readonly #queues = new Map<string, Promise<void>>();

  /** Absolute path of the JSON data file. */
  readonly #filePath: string;

  /**
   * @param filePath - Path of the JSON data file to read and rewrite.
   */
  constructor(filePath: string) {
    this.#filePath = resolve(filePath);
  }

  /**
   * Reads and validates the whole file; a missing file reads as empty.
   *
   * @returns The parsed state.
   */
  async #read(): Promise<FileState> {
    let text: string;
    try {
      text = await readFile(this.#filePath, 'utf8');
    } catch (error) {
      if (filesystemErrorCode(error) === 'ENOENT') {
        return emptyState();
      }
      throw dataFileError(this.#filePath, 'could not be read', error);
    }
    let json: unknown;
    try {
      json = JSON.parse(text) as unknown;
    } catch (error) {
      throw dataFileError(this.#filePath, 'is not valid JSON', error);
    }
    const parsed = FileStateSchema.safeParse(json);
    if (!parsed.success) {
      throw dataFileError(
        this.#filePath,
        `has an invalid shape (${describeIssues(parsed.error)})`,
        parsed.error,
      );
    }
    return parsed.data;
  }

  /**
   * Rewrites the whole file through a sibling temp file and a rename so
   * an interrupted write never leaves half a store (C4).
   *
   * @param state - Complete state to persist.
   */
  async #write(state: FileState): Promise<void> {
    await mkdir(dirname(this.#filePath), { recursive: true });
    const tempPath = `${this.#filePath}.${String(process.pid)}.${randomUUID()}.tmp`;
    try {
      await writeFile(tempPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
      await rename(tempPath, this.#filePath);
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw dataFileError(this.#filePath, 'could not be written', error);
    }
  }

  /**
   * Runs one read or read-modify-write serialized per resolved path in
   * this process, so concurrent CLI calls in tests cannot overwrite each
   * other. Cross-process atomicity waits for the PostgreSQL store.
   *
   * @param mutate - Whether to write the state back after the task.
   * @param task - Work over the loaded state.
   * @returns The task result.
   */
  async #withState<T>(mutate: boolean, task: (state: FileState) => T): Promise<T> {
    const previous = FileVersionStore.#queues.get(this.#filePath) ?? Promise.resolve();
    const run = previous.then(async () => {
      const state = await this.#read();
      const result = task(state);
      if (mutate) {
        await this.#write(state);
      }
      return result;
    });
    const tail: Promise<void> = run.then(
      () => undefined,
      () => undefined,
    );
    FileVersionStore.#queues.set(this.#filePath, tail);
    try {
      return await run;
    } finally {
      if (FileVersionStore.#queues.get(this.#filePath) === tail) {
        FileVersionStore.#queues.delete(this.#filePath);
      }
    }
  }

  /** Stores one edit record. */
  saveEdit(record: StationEditRecord): Promise<StationEditRecord> {
    return this.#withState(true, (state) => {
      state.edits = state.edits.filter((edit) => edit.id !== record.id);
      state.edits.push(record);
      return structuredClone(record);
    });
  }

  /** Finds one edit by id. */
  getEdit(editId: string): Promise<StationEditRecord | undefined> {
    return this.#withState(false, (state) => {
      const found = state.edits.find((edit) => edit.id === editId);
      return found === undefined ? undefined : structuredClone(found);
    });
  }

  /** Lists every edit record. */
  listEdits(): Promise<StationEditRecord[]> {
    return this.#withState(false, (state) => state.edits.map((edit) => structuredClone(edit)));
  }

  /** Stores one edit version at the end of its edit's chain. */
  saveVersion(record: StationVersionRecord): Promise<StationVersionRecord> {
    return this.#withState(true, (state) => {
      state.versions.push(record);
      return structuredClone(record);
    });
  }

  /** Finds one edit version by id. */
  getVersion(versionId: string): Promise<StationVersionRecord | undefined> {
    return this.#withState(false, (state) => {
      const found = state.versions.find((version) => version.id === versionId);
      return found === undefined ? undefined : structuredClone(found);
    });
  }

  /** Lists one edit's versions in write order. */
  listVersionsForEdit(editId: string): Promise<StationVersionRecord[]> {
    return this.#withState(false, (state) =>
      state.versions
        .filter((version) => version.editId === editId)
        .map((version) => structuredClone(version)),
    );
  }

  /** Stores one format row after validating its export slugs. */
  async saveFormat(record: FormatRecord): Promise<FormatRecord> {
    const parsed = FormatSchema.safeParse(record);
    if (!parsed.success) {
      throw dataFileError(
        this.#filePath,
        `refused an invalid format record (${describeIssues(parsed.error)})`,
        parsed.error,
      );
    }
    return this.#withState(true, (state) => {
      state.formats = state.formats.filter((format) => format.id !== record.id);
      state.formats.push(record);
      return structuredClone(record);
    });
  }

  /** Finds one format by id. */
  getFormat(formatId: string): Promise<FormatRecord | undefined> {
    return this.#withState(false, (state) => {
      const found = state.formats.find((format) => format.id === formatId);
      return found === undefined ? undefined : structuredClone(found);
    });
  }

  /** Lists every format row. */
  listFormats(): Promise<FormatRecord[]> {
    return this.#withState(false, (state) =>
      state.formats.map((format) => structuredClone(format)),
    );
  }

  /** Stores one format version at the end of its format's chain. */
  saveFormatVersion(record: FormatVersionRecord): Promise<FormatVersionRecord> {
    return this.#withState(true, (state) => {
      state.formatVersions.push(record);
      return structuredClone(record);
    });
  }

  /** Finds one format version by id. */
  getFormatVersion(versionId: string): Promise<FormatVersionRecord | undefined> {
    return this.#withState(false, (state) => {
      const found = state.formatVersions.find((version) => version.id === versionId);
      return found === undefined ? undefined : structuredClone(found);
    });
  }

  /** Lists one format's versions in write order. */
  listFormatVersions(formatId: string): Promise<FormatVersionRecord[]> {
    return this.#withState(false, (state) =>
      state.formatVersions
        .filter((version) => version.formatId === formatId)
        .map((version) => structuredClone(version)),
    );
  }

  /** Stores one edit's export metadata after validating its export slugs. */
  async saveEditMeta(record: EditExportMeta): Promise<EditExportMeta> {
    const parsed = EditMetaSchema.safeParse(record);
    if (!parsed.success) {
      throw dataFileError(
        this.#filePath,
        `refused an invalid edit metadata record (${describeIssues(parsed.error)})`,
        parsed.error,
      );
    }
    return this.#withState(true, (state) => {
      state.editMeta = state.editMeta.filter((meta) => meta.editId !== record.editId);
      state.editMeta.push(record);
      return structuredClone(record);
    });
  }

  /** Finds one edit's export metadata. */
  getEditMeta(editId: string): Promise<EditExportMeta | undefined> {
    return this.#withState(false, (state) => {
      const found = state.editMeta.find((meta) => meta.editId === editId);
      return found === undefined ? undefined : structuredClone(found);
    });
  }

  /** Lists every edit's export metadata. */
  listEditMeta(): Promise<EditExportMeta[]> {
    return this.#withState(false, (state) => state.editMeta.map((meta) => structuredClone(meta)));
  }
}
