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
  /** Media hash once complete, null while receiving. */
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
