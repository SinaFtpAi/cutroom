import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { CutwrightError, finding } from '@cutwright/core';

import { MEDIA_STORAGE_FAILED_CODE } from '../media/store.js';

/**
 * One declared upload (the `uploads` row of `plan/architecture.md`
 * section 11): the edit it belongs to, who declared it, its tus session
 * id, how far the bytes have come, and the media object it completed
 * into. `bytesReceived` only ever moves forward by confirmed chunks,
 * which is what makes a resumed upload safe to trust.
 */
export interface UploadRecord {
  /** Stable upload id (UUID), returned by the declaration route. */
  id: string;
  /** Owning edit id, as declared. */
  editId: string;
  /** Declaring account id, from the session. */
  userId: string;
  /** tus session id (UUID); the tus URL carries it. */
  tusId: string;
  /** Declared total length in bytes; chunks may never cross it. */
  bytesExpected: number;
  /** Confirmed bytes written to the staging file so far. */
  bytesReceived: number;
  /**
   * Media hash once complete, or the staged copy's hash while a
   * promotion is being finalized (crash recovery, fix round).
   */
  mediaSha256: string | null;
  /** Lifecycle: receiving, complete, failed or cancelled. */
  state: 'receiving' | 'complete' | 'failed' | 'cancelled';
  /** When the upload was declared. */
  createdAt: Date;
}

/**
 * The upload persistence the upload service needs.
 *
 * The PostgreSQL `uploads` table replaces these in-memory indexes when
 * the `packages/db` queries land, exactly as the account store did in
 * P9.03; the staging files stay beside the media root either way.
 */
export interface UploadStore {
  /** Stores one declared upload. */
  create(record: UploadRecord): Promise<UploadRecord>;
  /** Finds one upload by its tus session id. */
  getByTusId(tusId: string): Promise<UploadRecord | undefined>;
  /** Finds one upload by its id. */
  getById(id: string): Promise<UploadRecord | undefined>;
  /** Lists the uploads declared for one edit, in declaration order. */
  listForEdit(editId: string): Promise<UploadRecord[]>;
  /**
   * Lists every upload still receiving bytes, across edits. Admission
   * charges their declared remainder against the free-space budget
   * (P9.06), so two large declarations that fit alone cannot both be
   * admitted while neither has finished.
   */
  listReceiving(): Promise<UploadRecord[]>;
  /**
   * Applies one confirmed-progress patch to an upload: bytes received,
   * completion, or a terminal state. Returns the updated record, or
   * undefined when the session is gone.
   */
  update(
    tusId: string,
    patch: Partial<Pick<UploadRecord, 'bytesReceived' | 'mediaSha256' | 'state'>>,
  ): Promise<UploadRecord | undefined>;
}

/**
 * Process-local upload store for tests and the dev server: records die
 * with the process, while their staging files are removed by the
 * service on completion or cancellation.
 */
export class InMemoryUploadStore implements UploadStore {
  /** Records by tus session id, in declaration order. */
  readonly #byTusId = new Map<string, UploadRecord>();

  /** Stores one record. */
  create(record: UploadRecord): Promise<UploadRecord> {
    this.#byTusId.set(record.tusId, record);
    return Promise.resolve(record);
  }

  /** Finds one record by tus session id. */
  getByTusId(tusId: string): Promise<UploadRecord | undefined> {
    return Promise.resolve(this.#byTusId.get(tusId));
  }

  /** Finds one record by id, scanning because ids are the rare lookup. */
  getById(id: string): Promise<UploadRecord | undefined> {
    for (const record of this.#byTusId.values()) {
      if (record.id === id) {
        return Promise.resolve(record);
      }
    }
    return Promise.resolve(undefined);
  }

  /** Lists one edit's records in declaration order. */
  listForEdit(editId: string): Promise<UploadRecord[]> {
    const records = [...this.#byTusId.values()].filter((record) => record.editId === editId);
    return Promise.resolve(records);
  }

  /** Lists every record still receiving, in declaration order. */
  listReceiving(): Promise<UploadRecord[]> {
    const records = [...this.#byTusId.values()].filter((record) => record.state === 'receiving');
    return Promise.resolve(records);
  }

  /** Applies one patch, returning the updated record. */
  update(
    tusId: string,
    patch: Partial<Pick<UploadRecord, 'bytesReceived' | 'mediaSha256' | 'state'>>,
  ): Promise<UploadRecord | undefined> {
    const existing = this.#byTusId.get(tusId);
    if (existing === undefined) {
      return Promise.resolve(undefined);
    }
    const updated = { ...existing, ...patch };
    this.#byTusId.set(tusId, updated);
    return Promise.resolve(updated);
  }
}

/** Upload record states the file store accepts from its own JSON file. */
const UPLOAD_STATES: ReadonlySet<string> = new Set([
  'receiving',
  'complete',
  'failed',
  'cancelled',
]);

/**
 * Reads the `code` property of a Node filesystem error, when present.
 *
 * @param error - The caught error.
 * @returns The error code such as `ENOENT`, or undefined.
 */
function filesystemErrorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  const code: unknown = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Builds the storage-failure finding for an upload records file that
 * cannot be read or parsed. The sweep is skipped so staged `.part`
 * bytes stay intact for recovery instead of being deleted against an
 * empty in-memory record set.
 *
 * @param filePath - Path of the upload records file that failed.
 * @param detail - What failed, without a trailing period.
 * @param cause - The underlying read or parse error.
 * @returns The error to throw at the store boundary.
 */
function uploadStoreFileError(filePath: string, detail: string, cause?: unknown): CutwrightError {
  const built = finding(MEDIA_STORAGE_FAILED_CODE, {
    message: `The upload records file at ${filePath} ${detail}; staged uploads were left untouched.`,
    hint: `Repair or restore the upload records file at ${filePath}, then restart the server; staged .part files were not swept.`,
    data: { filePath },
  });
  return cause === undefined ? new CutwrightError(built) : new CutwrightError(built, { cause });
}

/**
 * File-backed upload store for a disk media root (fix round): records
 * persist in one JSON file beside the staging files, rewritten
 * atomically on every create and update, so a server restart keeps
 * in-flight tus sessions resumable instead of stranding their staged
 * `.part` files with no record. On first load, a `receiving` record
 * whose staged file is gone is marked `failed` (its bytes can never
 * be resumed), and staged files no record claims are removed, so
 * restarts sweep what older processes left behind. A missing records
 * file (ENOENT) starts empty; a corrupt or unreadable file throws
 * `CR-E9618` and skips the sweep so staged bytes are never deleted
 * against an empty record set.
 */
export class FileUploadStore implements UploadStore {
  /** Absolute path of the JSON records file. */
  readonly #filePath: string;

  /** Staging directory holding `<tusId>.part` files, when known. */
  readonly #stagingDir: string | undefined;

  /** Records by tus session id, in declaration order. */
  readonly #byTusId = new Map<string, UploadRecord>();

  /** Lazy load, shared by every first use after construction. */
  #loaded: Promise<void> | undefined;

  /** Serializes record-file writes, so two persists cannot rename out of order. */
  #persistChain: Promise<void> = Promise.resolve();

  /**
   * @param filePath - JSON file holding the records (created on first write).
   * @param options - Staging directory for the orphan sweep on load.
   */
  constructor(filePath: string, options: { stagingDir?: string } = {}) {
    this.#filePath = filePath;
    this.#stagingDir = options.stagingDir;
  }

  /** Loads the records file once, then sweeps orphaned staged files. */
  async #ensureLoaded(): Promise<void> {
    this.#loaded ??= this.#load();
    await this.#loaded;
  }

  /**
   * Reads the records file once, then sweeps orphaned staged files.
   * Only a missing file starts empty; a read or parse failure throws
   * `CR-E9618` before the sweep runs, so corrupt state never deletes
   * resumable staged uploads.
   *
   * @throws {CutwrightError} `CR-E9618` when the file is unreadable, not
   *   valid JSON, or not the expected JSON array.
   */
  async #load(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.#filePath, 'utf8');
    } catch (error) {
      if (filesystemErrorCode(error) === 'ENOENT') {
        // First run or removed index: no records exist yet, so any
        // staged files are orphans and the normal sweep applies.
        await this.#sweepStagingDir();
        return;
      }
      throw uploadStoreFileError(this.#filePath, 'could not be read', error);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch (error) {
      throw uploadStoreFileError(this.#filePath, 'is not valid JSON', error);
    }
    if (!Array.isArray(parsed)) {
      throw uploadStoreFileError(this.#filePath, 'does not hold a JSON array of upload records');
    }
    for (const candidate of parsed) {
      const record = reviveUploadRecord(candidate);
      if (record !== undefined) {
        this.#byTusId.set(record.tusId, record);
      }
    }
    await this.#sweepStagingDir();
  }

  /**
   * Reconciles records with the staging files after a restart: a
   * receiving upload whose `.part` file vanished can never resume, so
   * it is marked failed, except when the record already holds its full
   * intended hash and length: its promotion committed the media and
   * deleted the staged copy just before a crash, so it is completed
   * instead of failed. A `.part` file no record claims (or a terminal
   * record left behind) is deleted. All of this runs before the first
   * serve read, while no upload is in flight in this process.
   */
  async #sweepStagingDir(): Promise<void> {
    if (this.#stagingDir === undefined) {
      return;
    }
    let entries: string[];
    try {
      entries = await readdir(this.#stagingDir);
    } catch {
      return;
    }
    const present = new Set(
      entries.filter((entry) => entry.endsWith('.part')).map((entry) => entry.slice(0, -5)),
    );
    let changed = false;
    for (const [tusId, record] of this.#byTusId) {
      if (record.state === 'receiving' && !present.has(tusId)) {
        const completedPromotion =
          record.bytesReceived === record.bytesExpected && record.mediaSha256 !== null;
        this.#byTusId.set(tusId, {
          ...record,
          state: completedPromotion ? 'complete' : 'failed',
        });
        changed = true;
      }
    }
    for (const tusId of present) {
      const record = this.#byTusId.get(tusId);
      if (record?.state !== 'receiving') {
        await unlink(join(this.#stagingDir, `${tusId}.part`)).catch(() => undefined);
      }
    }
    if (changed) {
      await this.#persist();
    }
  }

  /**
   * Queues one atomic rewrite of the records file (temp sibling, then
   * rename) behind every earlier write: parallel uploads must not
   * finish their renames in the opposite order, or the older snapshot
   * would land last and resurrect stale offsets after a restart.
   * The snapshot is taken when the queued write runs, so it always
   * carries the newest map state.
   */
  #persist(): Promise<void> {
    const run = this.#persistChain.then(() => this.#writeRecordsFile());
    this.#persistChain = run.catch(() => undefined);
    return run;
  }

  /** Writes the current records snapshot to the temp sibling and renames it in. */
  async #writeRecordsFile(): Promise<void> {
    const records = [...this.#byTusId.values()].map((record) => ({
      ...record,
      createdAt: record.createdAt.toISOString(),
    }));
    const tempPath = `${this.#filePath}.${randomUUID()}.tmp`;
    try {
      await mkdir(dirname(this.#filePath), { recursive: true });
      await writeFile(tempPath, `${JSON.stringify(records, null, 2)}\n`, 'utf8');
      await rename(tempPath, this.#filePath);
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }
  }

  /** Stores one record and persists it before returning. */
  async create(record: UploadRecord): Promise<UploadRecord> {
    await this.#ensureLoaded();
    this.#byTusId.set(record.tusId, record);
    await this.#persist();
    return record;
  }

  /** Finds one record by tus session id. */
  async getByTusId(tusId: string): Promise<UploadRecord | undefined> {
    await this.#ensureLoaded();
    return this.#byTusId.get(tusId);
  }

  /** Finds one record by id, scanning because ids are the rare lookup. */
  async getById(id: string): Promise<UploadRecord | undefined> {
    await this.#ensureLoaded();
    for (const record of this.#byTusId.values()) {
      if (record.id === id) {
        return record;
      }
    }
    return undefined;
  }

  /** Lists one edit's records in declaration order. */
  async listForEdit(editId: string): Promise<UploadRecord[]> {
    await this.#ensureLoaded();
    return [...this.#byTusId.values()].filter((record) => record.editId === editId);
  }

  /** Lists every record still receiving, in declaration order. */
  async listReceiving(): Promise<UploadRecord[]> {
    await this.#ensureLoaded();
    return [...this.#byTusId.values()].filter((record) => record.state === 'receiving');
  }

  /** Applies one patch, persists it, and returns the updated record. */
  async update(
    tusId: string,
    patch: Partial<Pick<UploadRecord, 'bytesReceived' | 'mediaSha256' | 'state'>>,
  ): Promise<UploadRecord | undefined> {
    await this.#ensureLoaded();
    const existing = this.#byTusId.get(tusId);
    if (existing === undefined) {
      return undefined;
    }
    const updated = { ...existing, ...patch };
    this.#byTusId.set(tusId, updated);
    await this.#persist();
    return updated;
  }
}

/**
 * Validates one parsed JSON row back into an upload record, reviving
 * `createdAt` into a Date. A malformed row is dropped rather than
 * trusted, because every field here steers file paths and admission.
 *
 * @param candidate - One parsed row from the records file.
 * @returns The record, or undefined when the row is not one.
 */
function reviveUploadRecord(candidate: unknown): UploadRecord | undefined {
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
    return undefined;
  }
  const row = candidate as Record<string, unknown>;
  const { id, editId, userId, tusId, state } = row;
  if (
    typeof id !== 'string' ||
    id === '' ||
    typeof editId !== 'string' ||
    editId === '' ||
    typeof userId !== 'string' ||
    userId === '' ||
    typeof tusId !== 'string' ||
    tusId === '' ||
    typeof state !== 'string' ||
    !UPLOAD_STATES.has(state)
  ) {
    return undefined;
  }
  const bytesExpected = row.bytesExpected;
  const bytesReceived = row.bytesReceived;
  if (
    typeof bytesExpected !== 'number' ||
    !Number.isInteger(bytesExpected) ||
    bytesExpected < 0 ||
    typeof bytesReceived !== 'number' ||
    !Number.isInteger(bytesReceived) ||
    bytesReceived < 0
  ) {
    return undefined;
  }
  const mediaSha256 = row.mediaSha256;
  if (mediaSha256 !== null && typeof mediaSha256 !== 'string') {
    return undefined;
  }
  const createdAt = typeof row.createdAt === 'string' ? new Date(row.createdAt) : new Date();
  return {
    id,
    editId,
    userId,
    tusId,
    bytesExpected,
    bytesReceived,
    mediaSha256: mediaSha256 ?? null,
    state: state as UploadRecord['state'],
    createdAt: Number.isNaN(createdAt.getTime()) ? new Date() : createdAt,
  };
}
