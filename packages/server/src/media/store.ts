import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { CutroomError, finding } from '@cutroom/core';

import { RANGE_NOT_SATISFIABLE_CODE } from './range.js';

/** Finding code for a media hash no stored object answers to. */
export const MEDIA_NOT_FOUND_CODE = 'CR-E9610';

/** Finding code for a staged or finished size that disagrees with its declaration. */
export const UPLOAD_SIZE_MISMATCH_CODE = 'CR-E9617';

/** Finding code for a disk or mirror failure while storing media. */
export const MEDIA_STORAGE_FAILED_CODE = 'CR-E9618';

/**
 * One stored media object (the `media_objects` row of
 * `plan/architecture.md` section 11): its content hash is its name, so
 * the same bytes stored twice are one object with two references.
 */
export interface MediaObjectRecord {
  /** SHA-256 hex of the object bytes; also its address under the root. */
  sha256: string;
  /** Object size in bytes. */
  bytes: number;
  /** MIME type recorded when the object was first stored. */
  mime: string;
  /** Path relative to the media root: `sha256/aa/bb/<hash>`. */
  path: string;
  /** Live references (completed uploads, edit versions, chunks). */
  refCount: number;
  /** When the object was first stored. */
  createdAt: Date;
}

/**
 * One more place an original is mirrored to after the primary store
 * accepts it (P9.06: local disk only until P14.09 adds the storage
 * interface; Studio's S3 backup joins there). A mirror that fails does
 * not lose the original: the store surfaces `CR-E9618`, keeps the
 * primary copy and leaves the staged file in place, so storing the same
 * bytes again re-mirrors the existing object without counting a second
 * reference.
 */
export interface MediaMirror {
  /** Backend name, for messages (`s3-backup`, a drive label, ...). */
  name: string;
  /**
   * Copies one stored object to this backend.
   *
   * @param record - The stored record, mirroring included.
   * @param readBytes - Reads the object's bytes from the primary store.
   */
  mirror(record: MediaObjectRecord, readBytes: () => Promise<Uint8Array>): Promise<void>;
}

/**
 * The content-addressed media store the upload and playback paths
 * share. Implementations hand out records, byte ranges and streams;
 * PostgreSQL rows (`media_objects`) replace the in-memory indexes when
 * the `packages/db` queries land, exactly as the account store did in
 * P9.03, while the bytes stay on the backends below.
 */
export interface MediaStore {
  /** Stores bytes, deduplicating by hash and counting one more reference. */
  putBytes(bytes: Uint8Array, mime: string): Promise<MediaObjectRecord>;
  /**
   * Promotes a staged upload file into the store by hashing it; the
   * staged file is consumed once the object is stored and mirrored, so
   * a failed mirror leaves it for a retry.
   */
  putFile(stagedPath: string, expectedBytes: number, mime: string): Promise<MediaObjectRecord>;
  /** Finds one object by hash, or undefined when nothing is stored there. */
  get(sha256: string): Promise<MediaObjectRecord | undefined>;
  /** Counts one more live reference to a stored object. */
  acquire(sha256: string): Promise<MediaObjectRecord>;
  /** Drops one reference; at zero the object (and its bytes) is deleted. */
  release(sha256: string): Promise<void>;
  /** Reads one half-open byte range into memory (small ranges, tests). */
  readRange(sha256: string, start: number, endExclusive: number): Promise<Uint8Array>;
  /** Opens one half-open byte range as a stream (playback). */
  openRange(sha256: string, start: number, endExclusive: number): Promise<Readable>;
  /** Total bytes of distinct objects, duplicates counted once. */
  totalBytes(): Promise<number>;
}

/**
 * Whether a value is a SHA-256 hex digest (64 lowercase hex characters):
 * the only shape a media address may take, checked at every boundary so
 * a crafted hash can never escape the media root as a path.
 *
 * @param value - The candidate hash.
 * @returns True when the value is a digest.
 */
export function isSha256Hex(value: string): boolean {
  return /^[0-9a-f]{64}$/.test(value);
}

/**
 * The path of one hash under a media root: two-level sharding
 * (`sha256/aa/bb/<hash>`) keeps any one directory far below the entry
 * counts filesystems slow down on, millions of objects in.
 *
 * @param sha256 - A validated SHA-256 hex digest.
 * @returns The root-relative path, with forward slashes.
 */
export function mediaPathFor(sha256: string): string {
  return `sha256/${sha256.slice(0, 2)}/${sha256.slice(2, 4)}/${sha256}`;
}

/**
 * Builds the not-found error for a hash with no stored object.
 *
 * @param sha256 - The hash that was asked for.
 * @returns The error to throw at the store boundary.
 */
function mediaNotFound(sha256: string): CutroomError {
  return new CutroomError(
    finding(MEDIA_NOT_FOUND_CODE, {
      message: `No media object is stored at ${sha256}.`,
      data: { sha256 },
    }),
  );
}

/**
 * Builds the storage-failure error for a disk or mirror problem,
 * keeping the root cause attached for `--debug` while the finding
 * itself names the place (C4).
 *
 * @param place - Where storing failed, in plain words.
 * @param cause - The underlying error.
 * @returns The error to throw at the store boundary.
 */
function storageFailed(place: string, cause: unknown): CutroomError {
  return new CutroomError(
    finding(MEDIA_STORAGE_FAILED_CODE, {
      message: `Storing media failed: ${place}.`,
      hint: `Check the media disk at ${place} for space and permission errors, then retry.`,
    }),
    { cause },
  );
}

/**
 * Validates one half-open range against an object size.
 *
 * @param sha256 - The object asked for, for the finding data.
 * @param bytes - The object size in bytes.
 * @param start - First byte asked for.
 * @param endExclusive - One past the last byte asked for.
 * @throws {CutroomError} `CR-E9611` when the range falls outside the object.
 */
function assertRangeInside(
  sha256: string,
  bytes: number,
  start: number,
  endExclusive: number,
): void {
  if (start < 0 || endExclusive < start || endExclusive > bytes) {
    throw new CutroomError(
      finding(RANGE_NOT_SATISFIABLE_CODE, {
        message: `Range ${String(start)}-${String(endExclusive)} is outside the ${String(bytes)} byte object.`,
        data: { sha256, bytes, start, endExclusive },
      }),
    );
  }
}

/**
 * Hashes one file while counting its bytes.
 *
 * @param filePath - The file to hash.
 * @returns Its SHA-256 hex and size in bytes.
 */
async function hashFile(filePath: string): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(filePath) as AsyncIterable<Buffer>) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { sha256: hash.digest('hex'), bytes };
}

/**
 * Runs store mutations one at a time in this process, so two uploads of
 * the same bytes cannot both pass the exists check and double-write
 * (or double-count) one object. Cross-process races stay impossible
 * for the counts because identical bytes rename to identical content.
 * The upload service also keeps one queue per tus session (P9.06), so
 * that one session's chunk writes, finalize and cancel never interleave.
 */
export class MutationQueue {
  /** The tail of the queued mutations. */
  #tail: Promise<void> = Promise.resolve();

  /** Mutations queued or running right now. */
  #pending = 0;

  /**
   * How many mutations are queued or running right now. The upload
   * service reads this after a session's mutation to drop the session's
   * queue once it is idle and finished (P9.06), so the per-session map
   * cannot grow without a bound.
   */
  get pending(): number {
    return this.#pending;
  }

  /**
   * Runs one mutation after every earlier one finishes.
   *
   * @param operation - The mutation to run alone.
   * @returns Whatever the mutation returns.
   */
  run<T>(operation: () => Promise<T>): Promise<T> {
    this.#pending += 1;
    // The count falls inside the mutation, before its result resolves,
    // so a caller that awaits `run` and then reads `pending` never sees
    // its own finished mutation still counted.
    const counted = async (): Promise<T> => {
      try {
        return await operation();
      } finally {
        this.#pending -= 1;
      }
    };
    const result = this.#tail.then(counted, counted);
    this.#tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

/**
 * Mirrors one freshly stored object to every configured backend,
 * collecting failures instead of stopping at the first: the caller
 * learns every backend that needs attention, and the primary copy is
 * already safe by the time this runs. Callers mirror before counting
 * the reference a store call adds, so a failure leaves the count where
 * the client last saw it and a retry re-mirrors without leaking one.
 *
 * @param mirrors - The configured mirror backends.
 * @param record - The record just stored.
 * @param readBytes - Reads the object bytes from the primary store.
 * @throws {CutroomError} `CR-E9618` naming every failed backend.
 */
async function mirrorObject(
  mirrors: readonly MediaMirror[],
  record: MediaObjectRecord,
  readBytes: () => Promise<Uint8Array>,
): Promise<void> {
  const failures: string[] = [];
  let firstCause: unknown;
  for (const mirror of mirrors) {
    try {
      await mirror.mirror(record, readBytes);
    } catch (error) {
      failures.push(mirror.name);
      firstCause ??= error;
    }
  }
  if (failures.length > 0) {
    throw storageFailed(
      `the original is stored but mirroring to ${failures.join(', ')} failed`,
      firstCause,
    );
  }
}

/**
 * Process-local media store keeping bytes in memory: the dev server
 * and tests default. Objects vanish with the process, which is exactly
 * right for a fixture and wrong for a factory, so production passes a
 * media root and gets {@link LocalDiskMediaStore}.
 */
export class InMemoryMediaStore implements MediaStore {
  /** Records by hash. */
  readonly #records = new Map<string, MediaObjectRecord>();

  /** Object bytes by hash. */
  readonly #bytesByHash = new Map<string, Buffer>();

  /** Serializes refcount mutations, as in the disk store. */
  readonly #queue = new MutationQueue();

  /** Clock for record stamps. */
  readonly #now: () => Date;

  /** Mirror backends receiving every newly stored object. */
  readonly #mirrors: readonly MediaMirror[];

  /**
   * @param options - Injectable clock and mirror backends.
   */
  constructor(options: { now?: () => Date; mirrors?: readonly MediaMirror[] } = {}) {
    this.#now = options.now ?? ((): Date => new Date());
    this.#mirrors = options.mirrors ?? [];
  }

  /** Stores bytes in memory, deduplicating by hash. */
  putBytes(bytes: Uint8Array, mime: string): Promise<MediaObjectRecord> {
    return this.#queue.run(async () => {
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const existing = this.#records.get(sha256);
      if (existing !== undefined) {
        // Mirror before counting the new reference: a retry after a failed
        // mirror re-mirrors the existing object without adding a count the
        // caller never received.
        await mirrorObject(this.#mirrors, existing, () =>
          Promise.resolve(Buffer.from(this.#bytesOf(sha256))),
        );
        const updated = { ...existing, refCount: existing.refCount + 1 };
        this.#records.set(sha256, updated);
        return updated;
      }
      const copy = Buffer.from(bytes);
      const record: MediaObjectRecord = {
        sha256,
        bytes: copy.length,
        mime,
        path: mediaPathFor(sha256),
        refCount: 1,
        createdAt: this.#now(),
      };
      this.#records.set(sha256, record);
      this.#bytesByHash.set(sha256, copy);
      try {
        await mirrorObject(this.#mirrors, record, () => Promise.resolve(Buffer.from(copy)));
      } catch (error) {
        // The primary copy landed but no reference was counted: forget the
        // record so a retry stores the same bytes again instead of leaking
        // one reference per failed attempt.
        this.#records.delete(sha256);
        this.#bytesByHash.delete(sha256);
        throw error;
      }
      return record;
    });
  }

  /**
   * The stored bytes of one hash, for a mirror read.
   *
   * @param sha256 - The object hash.
   * @returns Its bytes.
   * @throws {CutroomError} `CR-E9610` when the object is not stored.
   */
  #bytesOf(sha256: string): Buffer {
    const bytes = this.#bytesByHash.get(sha256);
    if (bytes === undefined) {
      throw mediaNotFound(sha256);
    }
    return bytes;
  }

  /** Reads the staged file (the memory store has no staging area of its own). */
  async putFile(
    stagedPath: string,
    expectedBytes: number,
    mime: string,
  ): Promise<MediaObjectRecord> {
    const { bytes } = await hashFile(stagedPath);
    if (bytes !== expectedBytes) {
      throw new CutroomError(
        finding(UPLOAD_SIZE_MISMATCH_CODE, {
          message: `The staged file holds ${String(bytes)} bytes, not the declared ${String(expectedBytes)}.`,
          data: { expectedBytes, actualBytes: bytes },
        }),
      );
    }
    const parts: Buffer[] = [];
    for await (const chunk of createReadStream(stagedPath) as AsyncIterable<Buffer>) {
      parts.push(chunk);
    }
    const record = await this.putBytes(Buffer.concat(parts), mime);
    await unlink(stagedPath).catch(() => undefined);
    return record;
  }

  /** Finds one record by hash. */
  get(sha256: string): Promise<MediaObjectRecord | undefined> {
    return Promise.resolve(this.#records.get(sha256));
  }

  /** Counts one more reference. */
  acquire(sha256: string): Promise<MediaObjectRecord> {
    return this.#queue.run(() => {
      const existing = this.#records.get(sha256);
      if (existing === undefined) {
        return Promise.reject(mediaNotFound(sha256));
      }
      const updated = { ...existing, refCount: existing.refCount + 1 };
      this.#records.set(sha256, updated);
      return Promise.resolve(updated);
    });
  }

  /** Drops one reference, deleting the object at zero. */
  release(sha256: string): Promise<void> {
    return this.#queue.run(() => {
      const existing = this.#records.get(sha256);
      if (existing === undefined) {
        return Promise.reject(mediaNotFound(sha256));
      }
      if (existing.refCount <= 1) {
        this.#records.delete(sha256);
        this.#bytesByHash.delete(sha256);
      } else {
        this.#records.set(sha256, { ...existing, refCount: existing.refCount - 1 });
      }
      return Promise.resolve();
    });
  }

  /** Reads one range from the stored bytes. */
  async readRange(sha256: string, start: number, endExclusive: number): Promise<Uint8Array> {
    return collect(await this.openRange(sha256, start, endExclusive));
  }

  /** Opens one range of the stored bytes as a stream. */
  openRange(sha256: string, start: number, endExclusive: number): Promise<Readable> {
    return Promise.resolve().then(() => {
      const record = this.#records.get(sha256);
      const bytes = this.#bytesByHash.get(sha256);
      if (record === undefined || bytes === undefined) {
        throw mediaNotFound(sha256);
      }
      assertRangeInside(sha256, record.bytes, start, endExclusive);
      return Readable.from([Buffer.from(bytes.subarray(start, endExclusive))]);
    });
  }

  /** Sums the distinct object sizes. */
  totalBytes(): Promise<number> {
    let total = 0;
    for (const record of this.#records.values()) {
      total += record.bytes;
    }
    return Promise.resolve(total);
  }
}

/**
 * Drains one byte stream into a single buffer.
 *
 * @param stream - The stream to drain.
 * @returns Every byte it produced.
 */
async function collect(stream: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of stream) {
    parts.push(Buffer.from(part));
  }
  return Buffer.concat(parts);
}

/**
 * The local-disk content-addressed store (P9.06): objects live at
 * `<root>/sha256/aa/bb/<hash>` (the section 11 `path` column), written
 * through a temp sibling and renamed into place so an interrupted
 * write never leaves a half object under its final name (C4). Records
 * sit in memory until the `media_objects` queries land in
 * `packages/db`; the files on disk are the durable half either way.
 */
export class LocalDiskMediaStore implements MediaStore {
  /** Absolute media root directory. */
  readonly #root: string;

  /** Records by hash, rebuilt from disk objects as they are stored. */
  readonly #records = new Map<string, MediaObjectRecord>();

  /** Serializes refcount mutations in this process. */
  readonly #queue = new MutationQueue();

  /** Clock for record stamps. */
  readonly #now: () => Date;

  /** Mirror backends receiving every newly stored object. */
  readonly #mirrors: readonly MediaMirror[];

  /**
   * @param root - Media root directory (created on first store).
   * @param options - Injectable clock and mirror backends.
   */
  constructor(root: string, options: { now?: () => Date; mirrors?: readonly MediaMirror[] } = {}) {
    this.#root = root;
    this.#now = options.now ?? ((): Date => new Date());
    this.#mirrors = options.mirrors ?? [];
  }

  /** Absolute path of one hash under the root. */
  #absolute(sha256: string): string {
    return join(this.#root, mediaPathFor(sha256));
  }

  /** Stores bytes by way of a temp file, then one atomic rename. */
  putBytes(bytes: Uint8Array, mime: string): Promise<MediaObjectRecord> {
    return this.#queue.run(async () => {
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const existing = this.#records.get(sha256);
      if (existing !== undefined) {
        // Mirror before counting the new reference: a retry after a failed
        // mirror re-mirrors the existing object without adding a count the
        // caller never received.
        await mirrorObject(this.#mirrors, existing, () =>
          this.readRange(sha256, 0, existing.bytes),
        );
        const updated = { ...existing, refCount: existing.refCount + 1 };
        this.#records.set(sha256, updated);
        return updated;
      }
      const record = await this.#placeObject(sha256, bytes.length, mime, async (tempPath) => {
        await pipeline(Readable.from([Buffer.from(bytes)]), createWriteStream(tempPath));
      });
      try {
        await mirrorObject(this.#mirrors, record, () =>
          this.readRange(record.sha256, 0, record.bytes),
        );
      } catch (error) {
        // The bytes are at their content address but no reference was
        // counted: forget the record so a retry first-stores the same bytes
        // instead of leaking one reference per failed attempt.
        this.#records.delete(sha256);
        throw error;
      }
      return record;
    });
  }

  /**
   * Promotes a staged file: hashes it streaming (an original is far
   * too large to hold), copies it beside its content address, mirrors
   * it, then renames. A copy, not a rename of the staged file, because
   * staging and the media root may be different filesystems. The staged
   * file is unlinked only after the mirror accepts the object, so a
   * failed mirror leaves it for the upload's retried finalize.
   */
  putFile(stagedPath: string, expectedBytes: number, mime: string): Promise<MediaObjectRecord> {
    return this.#queue.run(async () => {
      let hashed: { sha256: string; bytes: number };
      try {
        hashed = await hashFile(stagedPath);
      } catch (error) {
        throw storageFailed(`reading the staged file at ${stagedPath}`, error);
      }
      if (hashed.bytes !== expectedBytes) {
        await unlink(stagedPath).catch(() => undefined);
        throw new CutroomError(
          finding(UPLOAD_SIZE_MISMATCH_CODE, {
            message: `The staged file holds ${String(hashed.bytes)} bytes, not the declared ${String(expectedBytes)}.`,
            data: { expectedBytes, actualBytes: hashed.bytes, sha256: hashed.sha256 },
          }),
        );
      }
      const existing = this.#records.get(hashed.sha256);
      if (existing !== undefined) {
        // A retried finalize after a failed mirror lands here: re-mirror the
        // object, and only then consume the staged file and count this
        // upload's one reference.
        await mirrorObject(this.#mirrors, existing, () =>
          this.readRange(existing.sha256, 0, existing.bytes),
        );
        await unlink(stagedPath).catch(() => undefined);
        const updated = { ...existing, refCount: existing.refCount + 1 };
        this.#records.set(hashed.sha256, updated);
        return updated;
      }
      const record = await this.#placeObject(
        hashed.sha256,
        hashed.bytes,
        mime,
        async (tempPath) => {
          await pipeline(createReadStream(stagedPath), createWriteStream(tempPath));
        },
      );
      try {
        await mirrorObject(this.#mirrors, record, () =>
          this.readRange(record.sha256, 0, record.bytes),
        );
      } catch (error) {
        // The primary copy landed but no reference was counted: forget the
        // record and keep the staged file, so the retried finalize stores
        // the same bytes again instead of leaking a reference.
        this.#records.delete(hashed.sha256);
        throw error;
      }
      await unlink(stagedPath).catch(() => undefined);
      return record;
    });
  }

  /**
   * Places one object's bytes at its content address through a temp
   * sibling, then registers the record. The rename is the commit: a
   * crash before it leaves only the temp file, which the next store of
   * the same bytes overwrites or ignores.
   *
   * @param sha256 - The object hash.
   * @param bytes - The object size in bytes.
   * @param mime - MIME recorded for the object.
   * @param writeTemp - Writes the object bytes to the temp path.
   * @returns The stored record.
   */
  async #placeObject(
    sha256: string,
    bytes: number,
    mime: string,
    writeTemp: (tempPath: string) => Promise<void>,
  ): Promise<MediaObjectRecord> {
    const target = this.#absolute(sha256);
    const tempPath = join(this.#root, `.incoming-${randomUUID()}.tmp`);
    try {
      await mkdir(dirname(target), { recursive: true });
      await writeTemp(tempPath);
      await rename(tempPath, target);
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw storageFailed(`writing the object at ${target}`, error);
    }
    const record: MediaObjectRecord = {
      sha256,
      bytes,
      mime,
      path: mediaPathFor(sha256),
      refCount: 1,
      createdAt: this.#now(),
    };
    this.#records.set(sha256, record);
    return record;
  }

  /** Finds one record by hash. */
  get(sha256: string): Promise<MediaObjectRecord | undefined> {
    return Promise.resolve(this.#records.get(sha256));
  }

  /** Counts one more reference. */
  acquire(sha256: string): Promise<MediaObjectRecord> {
    return this.#queue.run(() => {
      const existing = this.#records.get(sha256);
      if (existing === undefined) {
        return Promise.reject(mediaNotFound(sha256));
      }
      const updated = { ...existing, refCount: existing.refCount + 1 };
      this.#records.set(sha256, updated);
      return Promise.resolve(updated);
    });
  }

  /** Drops one reference, deleting record and file at zero. */
  release(sha256: string): Promise<void> {
    return this.#queue.run(async () => {
      const existing = this.#records.get(sha256);
      if (existing === undefined) {
        throw mediaNotFound(sha256);
      }
      if (existing.refCount > 1) {
        this.#records.set(sha256, { ...existing, refCount: existing.refCount - 1 });
        return;
      }
      this.#records.delete(sha256);
      await unlink(this.#absolute(sha256)).catch((error: unknown) => {
        // A file already gone is the goal state; anything else is real.
        if ((error as { code?: unknown }).code !== 'ENOENT') {
          throw storageFailed(`deleting the object at ${this.#absolute(sha256)}`, error);
        }
      });
    });
  }

  /** Reads one range from the object file. */
  async readRange(sha256: string, start: number, endExclusive: number): Promise<Uint8Array> {
    return collect(await this.openRange(sha256, start, endExclusive));
  }

  /** Opens one range of the object file as a stream. */
  openRange(sha256: string, start: number, endExclusive: number): Promise<Readable> {
    return Promise.resolve().then(() => {
      const record = this.#records.get(sha256);
      if (record === undefined) {
        throw mediaNotFound(sha256);
      }
      assertRangeInside(sha256, record.bytes, start, endExclusive);
      if (endExclusive === start) {
        return Readable.from([]);
      }
      return createReadStream(this.#absolute(sha256), { start, end: endExclusive - 1 });
    });
  }

  /** Sums the distinct object sizes. */
  totalBytes(): Promise<number> {
    let total = 0;
    for (const record of this.#records.values()) {
      total += record.bytes;
    }
    return Promise.resolve(total);
  }
}
