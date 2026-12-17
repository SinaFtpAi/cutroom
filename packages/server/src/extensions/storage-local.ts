import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { CutwrightError, STORAGE_OPERATION_CODE, finding } from '@cutwright/core';
import type {
  CutwrightExtension,
  StorageBackend,
  StorageGetOptions,
  StorageObjectInfo,
  StoragePutOptions,
} from '@cutwright/core';

import { isSha256Hex, mediaPathFor } from '../media/store.js';

/**
 * The built-in local-disk storage backend (`plan/architecture.md`
 * section 19, P14.09b): content-addressed objects under one root at the
 * same `sha256/aa/bb/<hash>` layout the media store uses, written
 * through a temp sibling and renamed into place so an interrupted put
 * never leaves a half object under its final name (C4).
 */

/**
 * Builds the storage-failure error for one backend operation, keeping
 * the root cause attached for `--debug` while the finding names the
 * operation and hash (never a secret or a credential).
 *
 * @param operation - The failed operation (`put`, `get`, ...).
 * @param sha256 - The object hash involved, when there is one.
 * @param cause - The underlying error.
 * @returns The error to throw at the storage boundary.
 */
export function storageOperationFailed(
  operation: string,
  sha256: string | undefined,
  cause: unknown,
): CutwrightError {
  return new CutwrightError(
    finding(STORAGE_OPERATION_CODE, {
      message: `Storage ${operation} failed${sha256 === undefined ? '' : ` for object ${sha256}`}.`,
      hint: 'Check the storage disk or endpoint named in the finding for space and permission errors, then retry.',
      data: sha256 === undefined ? { operation } : { operation, sha256 },
    }),
    { cause },
  );
}

/**
 * Validates one content address at the storage boundary: only a
 * 64 character lowercase hex digest may name an object, so a crafted
 * hash can never escape the storage root as a path.
 *
 * @param sha256 - The candidate hash.
 * @param operation - The operation asking, for the error message.
 * @throws {CutwrightError} `CR-E9903` for a malformed hash.
 */
export function assertObjectHash(sha256: string, operation: string): void {
  if (!isSha256Hex(sha256)) {
    throw new CutwrightError(
      finding(STORAGE_OPERATION_CODE, {
        message: `Storage ${operation} needs a 64 character lowercase SHA-256 hex digest.`,
        hint: 'Pass the SHA-256 hex digest of the object bytes as its name.',
        data: { operation, sha256 },
      }),
    );
  }
}

/**
 * Validates one half-open get range against the promised object size.
 *
 * @param start - First byte asked for (default 0).
 * @param endExclusive - One past the last byte (default the size).
 * @param bytes - The object size.
 * @param sha256 - The object hash, for the error data.
 * @throws {CutwrightError} `CR-E9903` when the range falls outside.
 */
export function assertGetRange(
  start: number,
  endExclusive: number,
  bytes: number,
  sha256: string,
): void {
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(endExclusive) ||
    start < 0 ||
    endExclusive < start ||
    endExclusive > bytes
  ) {
    throw new CutwrightError(
      finding(STORAGE_OPERATION_CODE, {
        message: `Storage get range ${String(start)} to ${String(endExclusive)} is outside the ${String(bytes)} byte object ${sha256}.`,
        hint: 'Ask for a byte range inside the object, for example start 0 and end 1000 for a 1000 byte object.',
        data: { sha256, bytes, start, endExclusive },
      }),
    );
  }
}

/**
 * A content-addressed object store on local disk (the built-in storage
 * backend of section 19). `put` hashes while streaming to a temp file,
 * verifies the byte count and digest the caller promised, then renames
 * into the content address; any mismatch or abort leaves no object.
 */
export class LocalDiskStorageBackend implements StorageBackend {
  /** Backend name for logs and the health page. */
  readonly name = 'local';

  /** Absolute storage root directory. */
  readonly #root: string;

  /**
   * @param root - Storage root directory (created on first put).
   */
  constructor(root: string) {
    this.#root = root;
  }

  /**
   * Absolute path of one hash under the root.
   *
   * @param sha256 - A validated SHA-256 hex digest.
   * @returns The absolute object path.
   */
  #absolute(sha256: string): string {
    return join(this.#root, mediaPathFor(sha256));
  }

  /**
   * Stores one object atomically after verifying size and digest.
   *
   * @param sha256 - The object's SHA-256 hex digest (its only name).
   * @param source - The object bytes as a stream.
   * @param options - Exact byte count and abort signal.
   * @throws {CutwrightError} `CR-E9903` on mismatch, abort or IO failure.
   */
  async put(
    sha256: string,
    source: AsyncIterable<Uint8Array>,
    options: StoragePutOptions,
  ): Promise<void> {
    assertObjectHash(sha256, 'put');
    const hash = createHash('sha256');
    let bytes = 0;
    const tempPath = join(this.#root, `.incoming-${randomUUID()}.tmp`);
    const target = this.#absolute(sha256);
    try {
      await mkdir(dirname(target), { recursive: true });
      const writeStream = createWriteStream(tempPath);
      for await (const chunk of source) {
        if (options.signal?.aborted === true) {
          throw options.signal.reason instanceof Error
            ? options.signal.reason
            : new Error('storage put aborted');
        }
        const buffer = Buffer.from(chunk);
        hash.update(buffer);
        bytes += buffer.length;
        if (!writeStream.write(buffer)) {
          await new Promise<void>((resolve) => writeStream.once('drain', resolve));
        }
      }
      await new Promise<void>((resolve, reject) => {
        writeStream.end((error?: Error | null) => {
          if (error !== undefined && error !== null) {
            reject(error);
          } else {
            resolve();
          }
        });
      });
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw storageOperationFailed('put', sha256, error);
    }
    const digestMatches = hash.digest('hex') === sha256;
    if (bytes !== options.bytes || !digestMatches) {
      await unlink(tempPath).catch(() => undefined);
      throw new CutwrightError(
        finding(STORAGE_OPERATION_CODE, {
          message: `Storage put for ${sha256} got ${String(bytes)} bytes with a different digest than promised.`,
          hint: 'Send the exact object bytes whose SHA-256 is the object name, with their exact byte count.',
          data: { sha256, promisedBytes: options.bytes, actualBytes: bytes },
        }),
      );
    }
    try {
      await rename(tempPath, target);
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw storageOperationFailed('put', sha256, error);
    }
  }

  /**
   * Reads one object, or one half-open range of it.
   *
   * @param sha256 - The object hash.
   * @param options - Optional range and abort signal.
   * @returns The byte stream, or undefined when no object has that hash.
   * @throws {CutwrightError} `CR-E9903` for a bad range or a read failure.
   */
  async get(
    sha256: string,
    options: StorageGetOptions = {},
  ): Promise<AsyncIterable<Uint8Array> | undefined> {
    assertObjectHash(sha256, 'get');
    const target = this.#absolute(sha256);
    let bytes: number;
    try {
      ({ size: bytes } = await stat(target));
    } catch (error) {
      if ((error as { code?: unknown }).code === 'ENOENT') {
        return undefined;
      }
      throw storageOperationFailed('get', sha256, error);
    }
    const start = options.start ?? 0;
    const endExclusive = options.end ?? bytes;
    assertGetRange(start, endExclusive, bytes, sha256);
    if (endExclusive === start) {
      const empty = async function* emptyBytes(): AsyncGenerator<Uint8Array> {
        await Promise.resolve();
      };
      return empty();
    }
    return createReadStream(target, { start, end: endExclusive - 1 }) as AsyncIterable<Uint8Array>;
  }

  /**
   * Whether one object is stored.
   *
   * @param sha256 - The object hash.
   * @returns True when the object file exists.
   * @throws {CutwrightError} `CR-E9903` for a malformed hash.
   */
  async has(sha256: string): Promise<boolean> {
    assertObjectHash(sha256, 'has');
    try {
      await stat(this.#absolute(sha256));
      return true;
    } catch (error) {
      if ((error as { code?: unknown }).code === 'ENOENT') {
        return false;
      }
      throw storageOperationFailed('has', sha256, error);
    }
  }

  /**
   * Lists every stored object under the sharded root, sorted by hash.
   *
   * @param options - Abort signal.
   * @returns The objects as an async iterable.
   */
  async *list(options?: { signal?: AbortSignal }): AsyncGenerator<StorageObjectInfo> {
    const shardRoot = join(this.#root, 'sha256');
    let firstLevel: string[];
    try {
      firstLevel = await readdir(shardRoot);
    } catch (error) {
      if ((error as { code?: unknown }).code === 'ENOENT') {
        return;
      }
      throw storageOperationFailed('list', undefined, error);
    }
    const infos: StorageObjectInfo[] = [];
    for (const shardA of firstLevel.sort()) {
      if (options?.signal?.aborted === true) {
        return;
      }
      const secondLevel = await readdir(join(shardRoot, shardA)).catch(() => [] as string[]);
      for (const shardB of secondLevel.sort()) {
        const files = await readdir(join(shardRoot, shardA, shardB)).catch(() => [] as string[]);
        for (const file of files.sort()) {
          if (isSha256Hex(file)) {
            const info = await stat(join(shardRoot, shardA, shardB, file)).catch(() => undefined);
            if (info !== undefined) {
              infos.push({ sha256: file, bytes: info.size });
            }
          }
        }
      }
    }
    for (const info of infos.sort((left, right) => left.sha256.localeCompare(right.sha256))) {
      yield info;
      await Promise.resolve();
    }
  }

  /**
   * Removes one object.
   *
   * @param sha256 - The object hash.
   * @returns True when an object was removed.
   * @throws {CutwrightError} `CR-E9903` for a malformed hash or IO failure.
   */
  async delete(sha256: string): Promise<boolean> {
    assertObjectHash(sha256, 'delete');
    try {
      await unlink(this.#absolute(sha256));
      return true;
    } catch (error) {
      if ((error as { code?: unknown }).code === 'ENOENT') {
        return false;
      }
      throw storageOperationFailed('delete', sha256, error);
    }
  }
}

/**
 * Builds the extension that registers the local-disk storage backend.
 *
 * @param root - Storage root directory.
 * @returns The `@cutwright/storage-local` extension shape.
 */
export function createLocalStorageExtension(root: string): CutwrightExtension {
  return {
    name: '@cutwright/storage-local',
    points: ['storage'],
    register(api) {
      api.register('storage', new LocalDiskStorageBackend(root));
    },
  };
}
