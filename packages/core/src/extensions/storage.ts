/**
 * The `storage` extension point (`plan/architecture.md` section 19): a
 * content-addressed object store used to mirror originals and backups.
 * Built in: local disk, and S3-compatible (generic) from P14.09b.
 * Contract test: round trip, missing object, partial upload.
 */

/** Finding code for a storage backend operation that failed (`CR-E9903`). */
export const STORAGE_OPERATION_CODE = 'CR-E9903';

/**
 * One stored object as a listing returns it.
 */
export interface StorageObjectInfo {
  /** Lowercase hex SHA-256 of the object's bytes; its only name. */
  sha256: string;
  bytes: number;
}

/**
 * Options for {@link StorageBackend.put}.
 */
export interface StoragePutOptions {
  /** Exact byte count the source will yield. */
  bytes: number;
  signal?: AbortSignal;
}

/**
 * Options for {@link StorageBackend.get}: an optional byte range for
 * Range playback (`start` inclusive, `end` exclusive).
 */
export interface StorageGetOptions {
  start?: number;
  end?: number;
  signal?: AbortSignal;
}

/**
 * A content-addressed object store.
 *
 * Every method is keyed by the object's SHA-256, so storing the same bytes
 * twice is one object. `put` must be atomic: when the source ends early,
 * errors, is aborted, or yields bytes whose count or SHA-256 differ from
 * what was promised, it rejects and leaves no object behind (the partial
 * upload case of the contract test).
 */
export interface StorageBackend {
  /** Backend name for logs and the health page, for example `local` or `s3`. */
  readonly name: string;
  put(sha256: string, source: AsyncIterable<Uint8Array>, options: StoragePutOptions): Promise<void>;
  /** The object's bytes, or `undefined` when no object has that hash. */
  get(sha256: string, options?: StorageGetOptions): Promise<AsyncIterable<Uint8Array> | undefined>;
  has(sha256: string): Promise<boolean>;
  list(options?: { signal?: AbortSignal }): AsyncIterable<StorageObjectInfo>;
  /** Removes the object; resolves `false` when it did not exist. */
  delete(sha256: string): Promise<boolean>;
}
