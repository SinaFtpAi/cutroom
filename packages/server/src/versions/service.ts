import { randomUUID } from 'node:crypto';

import { CutwrightError, canonicalJson, finding } from '@cutwright/core';
import { isActor, resolveStationNames } from '@cutwright/schema';
import type { Actor, Preset, StationKind, StationName } from '@cutwright/schema';

import { EDIT_NOT_FOUND_CODE } from '../stations/codes.js';
import { sha256HexOf } from '../stations/hashes.js';
import type { StationEditRecord, StationVersionRecord } from '../stations/index.js';
import {
  FORMAT_NOT_FOUND_CODE,
  STALE_VERSION_CODE,
  VERSION_INVALID_CODE,
  VERSION_NOT_FOUND_CODE,
} from './codes.js';
import { diffSpecs } from './diff.js';
import { isPathSafeSlug, slugifyTitle } from './slug.js';
import { InMemoryVersionStore } from './store.js';
import type { EditVersionStorePort, VersionMetadataStore, VersionStore } from './store.js';
import type { EditExportMeta, FormatRecord, FormatVersionRecord, VersionDiff } from './types.js';

/** Input of {@link VersionService.createEdit}. */
export interface CreateEditInput {
  /** Stable edit id (UUID). */
  editId: string;
  /** Owning project id (the station line's event audience). */
  projectId: string;
  /** Human title of the edit. */
  title: string;
  /** Edit kind. */
  kind: StationKind;
  /** Frame rate; defaults to 30. */
  fps?: number | undefined;
  /** First edit spec (validated against EditSchema at the boundary). */
  spec: Readonly<Record<string, unknown>>;
  /** Who wrote the first version. */
  author: Actor;
  /** One line saying why this edit exists. */
  reason: string;
  /** Format the edit belongs to, when known. */
  formatId?: string | null | undefined;
  /** Path-safe creator slug; defaults to `default`. */
  creatorSlug?: string | undefined;
  /** Path-safe edit slug; defaults to a slug of the title. */
  slug?: string | undefined;
  /** Edit number in its creator and kind; defaults to 1. */
  number?: number | undefined;
}

/** Input of {@link VersionService.appendEditVersion}. */
export interface AppendEditVersionInput {
  /** Edit to append to. */
  editId: string;
  /** New full spec. */
  spec: Readonly<Record<string, unknown>>;
  /** Who wrote this version. */
  author: Actor;
  /** One line saying why this version exists. */
  reason: string;
  /**
   * Base version the writer edited; when present and not the current
   * head, the write is refused as stale (`CR-E9631`), the push rule.
   */
  baseVersionId?: string | undefined;
}

/** Input of {@link VersionService.createFormat}. */
export interface CreateFormatInput {
  /** Owning workspace id. */
  workspaceId: string;
  /** Owning creator id. */
  creatorId: string;
  /** Format kind. */
  kind: StationKind;
  /** Path-safe creator slug; defaults to the creator id. */
  creatorSlug?: string | undefined;
  /** Workspace name for exported `cutwright.workspace.yaml`; defaults to `cutwright`. */
  workspaceName?: string | undefined;
}

/** Input of {@link VersionService.publishFormatVersion}. */
export interface PublishFormatVersionInput {
  /** Full preset of the version. */
  preset: Preset;
  /** Why this version exists (required, non-empty). */
  reason: string;
  /** Who publishes it: person, agent run, server or import. */
  actor: Actor;
  /** Playbook text; defaults to empty. */
  playbook?: string | undefined;
  /** Judge rubric text; defaults to empty. */
  rubric?: string | undefined;
  /** Golden set YAML text; defaults to empty. */
  golden?: string | undefined;
  /** Station line; defaults to the preset's list or the kind default. */
  stations?: readonly StationName[] | undefined;
}

/** Knobs for {@link VersionService}; all have safe defaults. */
export interface VersionServiceOptions {
  /** One store for both edit versions and format metadata. */
  store?: VersionStore | undefined;
  /** Edit/version store override, such as the shared station store. */
  editStore?: EditVersionStorePort | undefined;
  /** Format and metadata store override. */
  metadataStore?: VersionMetadataStore | undefined;
  /** Clock, injectable for deterministic version stamps. */
  now?: (() => Date) | undefined;
  /** Id factory, injectable for deterministic ids in tests. */
  idFactory?: (() => string) | undefined;
}

/**
 * Versions, formats, diffs and undo (`factory.md` section 2, F-106):
 * every write to an edit or a format becomes a new version row carrying
 * its parent, author and reason, never an edit in place. Edit versions
 * share the station line's store so direct changes, revisions and pushes
 * live in one chain; format versions keep the same parent chain.
 */
export class VersionService {
  /** Edit and edit-version persistence. */
  readonly #editStore: EditVersionStorePort;
  /** Format, format-version and edit-location persistence. */
  readonly #metaStore: VersionMetadataStore;
  /** Clock for version stamps. */
  readonly #now: () => Date;
  /** Id factory for new versions and formats. */
  readonly #idFactory: () => string;
  /** Per-key mutation chains, so two writes to one chain never race. */
  readonly #locks = new Map<string, Promise<void>>();

  /**
   * @param options - Store, clock and id-factory knobs.
   */
  constructor(options: VersionServiceOptions = {}) {
    const shared = options.store ?? new InMemoryVersionStore();
    this.#editStore = options.editStore ?? shared;
    this.#metaStore = options.metadataStore ?? shared;
    this.#now = options.now ?? ((): Date => new Date());
    this.#idFactory = options.idFactory ?? ((): string => randomUUID());
  }

  /** Current time as an ISO 8601 stamp. */
  #nowIso(): string {
    return this.#now().toISOString();
  }

  /**
   * Serializes one mutation chain (one edit or one format), so a stale
   * base check and its append cannot interleave.
   *
   * @param key - Chain key.
   * @param task - Mutation to run alone for the key.
   * @returns The task result.
   */
  async #withLock<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(key) ?? Promise.resolve();
    const run = previous.then(task, task);
    const tail: Promise<void> = run.then(
      () => undefined,
      () => undefined,
    );
    this.#locks.set(key, tail);
    try {
      return await run;
    } finally {
      if (this.#locks.get(key) === tail) {
        this.#locks.delete(key);
      }
    }
  }

  /**
   * Builds the invalid-version finding.
   *
   * @param message - What is wrong.
   * @param hint - How to fix it.
   * @param data - Optional context.
   * @returns The CutwrightError.
   */
  #invalid(message: string, hint: string, data?: Record<string, unknown>): CutwrightError {
    return new CutwrightError(
      finding(VERSION_INVALID_CODE, { message, hint, ...(data !== undefined ? { data } : {}) }),
    );
  }

  /**
   * Validates a writer actor and a non-empty reason at the service boundary.
   *
   * @param actor - Claimed author.
   * @param reason - Claimed reason.
   * @returns The trimmed reason.
   */
  #validateWrite(actor: Actor, reason: string): string {
    if (!isActor(actor)) {
      throw this.#invalid(
        `Author ${String(actor)} is not user:<id>, agent:<run id>, server or import.`,
        'Pass a valid actor, such as the signed-in user or the importing process.',
      );
    }
    const trimmed = reason.trim();
    if (trimmed === '') {
      throw this.#invalid(
        'A version needs a one-line reason.',
        'Pass a non-empty reason saying why this version exists.',
      );
    }
    return trimmed;
  }

  /**
   * Validates one path segment (creator slug or edit slug) at the service
   * boundary, so export and pull paths can never leave their root.
   *
   * @param field - Field name for the finding.
   * @param value - Candidate slug.
   * @param data - Context such as the edit or format id.
   * @returns The validated slug.
   */
  #validateSlug(
    field: 'creatorSlug' | 'slug',
    value: string,
    data: Record<string, unknown>,
  ): string {
    if (!isPathSafeSlug(value)) {
      throw this.#invalid(
        `The ${field} ${JSON.stringify(value)} is not a single path-safe segment.`,
        'Use lowercase letters, digits and single hyphens, such as demo or launch-reel, never . or ..',
        { ...data, field, value },
      );
    }
    return value;
  }

  /**
   * Loads one edit record or throws `CR-E9624`.
   *
   * @param editId - Edit id.
   * @returns The edit record.
   */
  async requireEdit(editId: string): Promise<StationEditRecord> {
    const edit = await this.#editStore.getEdit(editId);
    if (edit === undefined) {
      throw new CutwrightError(
        finding(EDIT_NOT_FOUND_CODE, {
          message: `No edit with id ${editId} exists.`,
          hint: 'Check the edit id against the edit list, then retry with a known edit id.',
          data: { editId },
        }),
      );
    }
    return edit;
  }

  /**
   * Loads one edit or returns undefined.
   *
   * @param editId - Edit id.
   * @returns The edit record, when present.
   */
  getEdit(editId: string): Promise<StationEditRecord | undefined> {
    return this.#editStore.getEdit(editId);
  }

  /**
   * Loads one edit version or throws `CR-E9630`.
   *
   * @param versionId - Version id.
   * @returns The version record.
   */
  async requireEditVersion(versionId: string): Promise<StationVersionRecord> {
    const version = await this.#editStore.getVersion(versionId);
    if (version === undefined) {
      throw new CutwrightError(
        finding(VERSION_NOT_FOUND_CODE, {
          message: `No edit version with id ${versionId} exists.`,
          hint: 'List the edit versions and retry with a known version id.',
          data: { versionId },
        }),
      );
    }
    return version;
  }

  /**
   * Reads one edit version by id.
   *
   * @param versionId - Version id.
   * @returns The version record.
   */
  getEditVersion(versionId: string): Promise<StationVersionRecord> {
    return this.requireEditVersion(versionId);
  }

  /**
   * Loads one format or throws `CR-E9633`.
   *
   * @param formatId - Format id.
   * @returns The format record.
   */
  async requireFormat(formatId: string): Promise<FormatRecord> {
    const format = await this.#metaStore.getFormat(formatId);
    if (format === undefined) {
      throw new CutwrightError(
        finding(FORMAT_NOT_FOUND_CODE, {
          message: `No format with id ${formatId} exists.`,
          hint: 'List formats with GET /api/formats and retry with a known format id.',
          data: { formatId },
        }),
      );
    }
    return format;
  }

  /**
   * Reads one format by id.
   *
   * @param formatId - Format id.
   * @returns The format record.
   */
  getFormat(formatId: string): Promise<FormatRecord> {
    return this.requireFormat(formatId);
  }

  /**
   * Loads one format version or throws `CR-E9630`.
   *
   * @param versionId - Format version id.
   * @returns The format version record.
   */
  async requireFormatVersion(versionId: string): Promise<FormatVersionRecord> {
    const version = await this.#metaStore.getFormatVersion(versionId);
    if (version === undefined) {
      throw new CutwrightError(
        finding(VERSION_NOT_FOUND_CODE, {
          message: `No format version with id ${versionId} exists.`,
          hint: 'List the format versions and retry with a known version id.',
          data: { versionId },
        }),
      );
    }
    return version;
  }

  /**
   * Reads one format version by id.
   *
   * @param versionId - Format version id.
   * @returns The format version record.
   */
  getFormatVersion(versionId: string): Promise<FormatVersionRecord> {
    return this.requireFormatVersion(versionId);
  }

  /**
   * Stores one edit version and advances the edit head to it.
   *
   * @param edit - Owning edit record.
   * @param spec - Full spec to store.
   * @param parentId - Parent version id, or null for the first.
   * @param author - Who wrote it.
   * @param reason - Trimmed reason.
   * @returns The stored version.
   */
  async #storeEditVersion(
    edit: StationEditRecord,
    spec: Readonly<Record<string, unknown>>,
    parentId: string | null,
    author: Actor,
    reason: string,
  ): Promise<StationVersionRecord> {
    const version: StationVersionRecord = {
      id: this.#idFactory(),
      editId: edit.id,
      parentId,
      specSha256: sha256HexOf(canonicalJson(spec)),
      spec: structuredClone(spec),
      author,
      reason,
      createdAt: this.#nowIso(),
    };
    const saved = await this.#editStore.saveVersion(version);
    edit.latestVersionId = saved.id;
    await this.#editStore.saveEdit(edit);
    return saved;
  }

  /**
   * Creates one edit with its first version and export location metadata.
   * P9.11 creates edits through the project routes; this is the version
   * line's own entry for export, import and tests until the PostgreSQL
   * queries of section 11 replace the in-memory store.
   *
   * @param input - Edit, first spec and location data.
   * @returns The stored edit record with its head pointing at version 1.
   */
  async createEdit(input: CreateEditInput): Promise<StationEditRecord> {
    const reason = this.#validateWrite(input.author, input.reason);
    const fps = input.fps ?? 30;
    if (!Number.isFinite(fps) || fps <= 0) {
      throw this.#invalid(
        `Frame rate ${String(fps)} cannot seed an edit.`,
        'Pass a positive frame rate such as 30.',
        { editId: input.editId },
      );
    }
    const creatorSlug = this.#validateSlug('creatorSlug', input.creatorSlug ?? 'default', {
      editId: input.editId,
    });
    const slug = this.#validateSlug('slug', input.slug ?? slugifyTitle(input.title), {
      editId: input.editId,
    });
    if ((await this.#editStore.getEdit(input.editId)) !== undefined) {
      throw this.#invalid(
        `Edit ${input.editId} already has a version history.`,
        'Append a new version instead of creating the edit again.',
        { editId: input.editId },
      );
    }
    const edit: StationEditRecord = {
      id: input.editId,
      projectId: input.projectId,
      title: input.title,
      kind: input.kind,
      fps,
      latestVersionId: null,
      createdAt: this.#nowIso(),
    };
    await this.#editStore.saveEdit(edit);
    await this.#storeEditVersion(edit, input.spec, null, input.author, reason);
    await this.#metaStore.saveEditMeta({
      editId: input.editId,
      formatId: input.formatId ?? null,
      creatorSlug,
      slug,
      number: input.number ?? 1,
    });
    return (await this.#editStore.getEdit(input.editId)) ?? edit;
  }

  /**
   * Lists every edit record in creation order.
   *
   * @returns The edit records.
   */
  async listEdits(): Promise<StationEditRecord[]> {
    const edits = await this.#editStore.listEdits();
    return edits.sort((left, right) => {
      if (left.createdAt !== right.createdAt) {
        return left.createdAt < right.createdAt ? -1 : 1;
      }
      if (left.id === right.id) {
        return 0;
      }
      return left.id < right.id ? -1 : 1;
    });
  }

  /**
   * Lists one edit's versions in write order.
   *
   * @param editId - Owning edit id.
   * @returns The version records.
   */
  async listEditVersions(editId: string): Promise<StationVersionRecord[]> {
    await this.requireEdit(editId);
    return this.#editStore.listVersionsForEdit(editId);
  }

  /**
   * Loads the newest version of one edit.
   *
   * @param editId - Owning edit id.
   * @returns The head version.
   */
  async latestVersion(editId: string): Promise<StationVersionRecord> {
    const edit = await this.requireEdit(editId);
    if (edit.latestVersionId === null) {
      throw new CutwrightError(
        finding(EDIT_NOT_FOUND_CODE, {
          message: `Edit ${editId} has no spec version yet.`,
          hint: 'Seed the edit with its first spec version first.',
          data: { editId },
        }),
      );
    }
    return this.requireEditVersion(edit.latestVersionId);
  }

  /**
   * Appends one edit version (a push or direct service write) after
   * checking its base version: a base that is not the current head is
   * refused with `CR-E9631` before anything is written.
   *
   * @param input - Edit, spec, author, reason and optional base version.
   * @returns The stored version.
   */
  async appendEditVersion(input: AppendEditVersionInput): Promise<StationVersionRecord> {
    const reason = this.#validateWrite(input.author, input.reason);
    return this.#withLock(`edit:${input.editId}`, async () => {
      const edit = await this.requireEdit(input.editId);
      const latestId = edit.latestVersionId;
      if (input.baseVersionId !== undefined && input.baseVersionId !== latestId) {
        throw new CutwrightError(
          finding(STALE_VERSION_CODE, {
            message: `Push base version ${input.baseVersionId} is not the latest version ${latestId ?? '(none)'} of edit ${input.editId}.`,
            hint: 'Pull the edit again, reapply your changes, then push the new base.',
            data: {
              editId: input.editId,
              baseVersionId: input.baseVersionId,
              latestVersionId: latestId,
            },
          }),
        );
      }
      return this.#storeEditVersion(edit, input.spec, latestId, input.author, reason);
    });
  }

  /**
   * Undoes one edit version by writing a new head version equal to its
   * parent's spec; history is never deleted. Undoing the root version
   * (no parent) is refused with `CR-E9632`.
   *
   * @param versionId - Version whose parent spec is restored.
   * @param actor - Who undoes it.
   * @param reason - Optional reason; defaults to naming the parent.
   * @returns The new head version.
   */
  async undoEditVersion(
    versionId: string,
    actor: Actor,
    reason?: string,
  ): Promise<StationVersionRecord> {
    if (!isActor(actor)) {
      throw this.#invalid(
        `Author ${String(actor)} is not a valid actor.`,
        'Pass a valid actor, such as user:<id>.',
      );
    }
    const target = await this.requireEditVersion(versionId);
    const explicitReason = reason?.trim() ?? '';
    return this.#withLock(`edit:${target.editId}`, async () => {
      const fresh = await this.requireEditVersion(versionId);
      if (fresh.parentId === null) {
        throw this.#invalid(
          `Version ${versionId} is the first version and has no parent to restore.`,
          'Undo a later version, or write a new version with the spec you want.',
          { versionId },
        );
      }
      const parent = await this.requireEditVersion(fresh.parentId);
      const edit = await this.requireEdit(fresh.editId);
      const reasonText = explicitReason !== '' ? explicitReason : `Undo to version ${parent.id}.`;
      return this.#storeEditVersion(edit, parent.spec, edit.latestVersionId, actor, reasonText);
    });
  }

  /**
   * Compares any two edit versions of the same edit.
   *
   * @param fromVersionId - Earlier version id.
   * @param toVersionId - Later version id.
   * @returns The deterministic diff.
   */
  async diffVersions(fromVersionId: string, toVersionId: string): Promise<VersionDiff> {
    const from = await this.requireEditVersion(fromVersionId);
    const to = await this.requireEditVersion(toVersionId);
    if (from.editId !== to.editId) {
      throw this.#invalid(
        `Versions ${fromVersionId} and ${toVersionId} belong to different edits.`,
        'Compare two versions of the same edit.',
        { fromVersionId, toVersionId },
      );
    }
    return {
      editId: from.editId,
      fromVersionId: from.id,
      toVersionId: to.id,
      fromSha256: from.specSha256,
      toSha256: to.specSha256,
      changes: diffSpecs(from.spec, to.spec),
    };
  }

  /**
   * Creates one format row; its first version arrives with
   * {@link publishFormatVersion}.
   *
   * @param input - Owning workspace, creator, kind and export slugs.
   * @returns The stored format.
   */
  async createFormat(input: CreateFormatInput): Promise<FormatRecord> {
    const creatorSlug = this.#validateSlug('creatorSlug', input.creatorSlug ?? input.creatorId, {
      creatorId: input.creatorId,
    });
    const record: FormatRecord = {
      id: this.#idFactory(),
      workspaceId: input.workspaceId,
      creatorId: input.creatorId,
      kind: input.kind,
      currentVersionId: null,
      creatorSlug,
      workspaceName: input.workspaceName ?? 'cutwright',
      createdAt: this.#nowIso(),
    };
    return this.#metaStore.saveFormat(record);
  }

  /**
   * Lists every format in creation order.
   *
   * @returns The format records.
   */
  async listFormats(): Promise<FormatRecord[]> {
    const formats = await this.#metaStore.listFormats();
    return formats.sort((left, right) => {
      if (left.createdAt !== right.createdAt) {
        return left.createdAt < right.createdAt ? -1 : 1;
      }
      if (left.id === right.id) {
        return 0;
      }
      return left.id < right.id ? -1 : 1;
    });
  }

  /**
   * Publishes a new format version as the new head: parent is the
   * previous current version, author and reason are required.
   *
   * @param formatId - Owning format id.
   * @param input - Preset, reason, author and optional word fields.
   * @returns The stored format version.
   */
  async publishFormatVersion(
    formatId: string,
    input: PublishFormatVersionInput,
  ): Promise<FormatVersionRecord> {
    const reason = this.#validateWrite(input.actor, input.reason);
    return this.#withLock(`format:${formatId}`, async () => {
      const format = await this.requireFormat(formatId);
      const version: FormatVersionRecord = {
        id: this.#idFactory(),
        formatId,
        parentId: format.currentVersionId,
        preset: structuredClone(input.preset),
        playbook: input.playbook ?? '',
        rubric: input.rubric ?? '',
        golden: input.golden ?? '',
        stations: [...(input.stations ?? resolveStationNames(input.preset.stations, format.kind))],
        author: input.actor,
        reason,
        createdAt: this.#nowIso(),
      };
      const saved = await this.#metaStore.saveFormatVersion(version);
      format.currentVersionId = saved.id;
      await this.#metaStore.saveFormat(format);
      return saved;
    });
  }

  /**
   * Lists one format's versions in write order.
   *
   * @param formatId - Owning format id.
   * @returns The version records.
   */
  async listFormatVersions(formatId: string): Promise<FormatVersionRecord[]> {
    await this.requireFormat(formatId);
    return this.#metaStore.listFormatVersions(formatId);
  }

  /**
   * Undoes one format version by appending a new head equal to its
   * parent, never deleting history; the root version cannot be undone.
   *
   * @param versionId - Format version whose parent is restored.
   * @param actor - Who undoes it.
   * @param reason - Optional reason; defaults to naming the parent.
   * @returns The new head format version.
   */
  async undoFormatVersion(
    versionId: string,
    actor: Actor,
    reason?: string,
  ): Promise<FormatVersionRecord> {
    if (!isActor(actor)) {
      throw this.#invalid(
        `Author ${String(actor)} is not a valid actor.`,
        'Pass a valid actor, such as user:<id>.',
      );
    }
    const target = await this.requireFormatVersion(versionId);
    const explicitReason = reason?.trim() ?? '';
    return this.#withLock(`format:${target.formatId}`, async () => {
      const fresh = await this.requireFormatVersion(versionId);
      if (fresh.parentId === null) {
        throw this.#invalid(
          `Format version ${versionId} is the first version and has no parent to restore.`,
          'Undo a later version, or publish a new format version.',
          { versionId },
        );
      }
      const parent = await this.requireFormatVersion(fresh.parentId);
      const format = await this.requireFormat(fresh.formatId);
      const version: FormatVersionRecord = {
        id: this.#idFactory(),
        formatId: fresh.formatId,
        parentId: format.currentVersionId,
        preset: structuredClone(parent.preset),
        playbook: parent.playbook,
        rubric: parent.rubric,
        ...(parent.golden === undefined ? {} : { golden: parent.golden }),
        stations: [...parent.stations],
        author: actor,
        reason: explicitReason !== '' ? explicitReason : `Undo to version ${parent.id}.`,
        createdAt: this.#nowIso(),
      };
      const saved = await this.#metaStore.saveFormatVersion(version);
      format.currentVersionId = saved.id;
      await this.#metaStore.saveFormat(format);
      return saved;
    });
  }

  /**
   * Reads one edit's export location metadata, when registered.
   *
   * @param editId - Edit id.
   * @returns The metadata, or undefined.
   */
  getEditMeta(editId: string): Promise<EditExportMeta | undefined> {
    return this.#metaStore.getEditMeta(editId);
  }

  /**
   * Reads one edit's export location metadata, falling back to the
   * default layout for edits without a metadata row (such as edits
   * created through the station entry path).
   *
   * @param edit - Edit whose export location is needed.
   * @returns The stored metadata or the fallback default row.
   */
  async getEditExportMeta(edit: StationEditRecord): Promise<EditExportMeta> {
    const stored = await this.#metaStore.getEditMeta(edit.id);
    if (stored !== undefined) {
      return stored;
    }
    return {
      editId: edit.id,
      formatId: null,
      creatorSlug: 'default',
      slug: slugifyTitle(edit.title),
      number: 1,
    };
  }

  /**
   * Lists every edit's export location metadata.
   *
   * @returns The metadata rows.
   */
  listEditMeta(): Promise<EditExportMeta[]> {
    return this.#metaStore.listEditMeta();
  }
}
