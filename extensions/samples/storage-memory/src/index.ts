import { createHash } from 'node:crypto';

import { CutwrightError, STORAGE_OPERATION_CODE, finding } from '@cutwright/extension-api';
import type {
  CutwrightExtension,
  StorageBackend,
  StorageObjectInfo,
  StoragePutOptions,
} from '@cutwright/extension-api';

/**
 * Sample `storage` extension (P14.09d): an in-memory object store that
 * shows the section 19 contract in the smallest possible code. It is a
 * teaching example, not a backend to ship: objects vanish with the
 * process. `put` verifies the promised size and digest before storing
 * anything, so a partial upload leaves no object behind.
 */

/**
 * Creates the in-memory storage backend.
 *
 * @returns A `StorageBackend` keeping objects in a Map.
 */
export function createMemoryStorage(): StorageBackend {
  const objects = new Map<string, Buffer>();
  return {
    name: 'memory-sample',
    async put(
      sha256: string,
      source: AsyncIterable<Uint8Array>,
      options: StoragePutOptions,
    ): Promise<void> {
      const hash = createHash('sha256');
      const parts: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of source) {
        if (options.signal?.aborted === true) {
          throw new CutwrightError(
            finding(STORAGE_OPERATION_CODE, {
              message: `Storage put of ${sha256} was aborted.`,
              data: { sha256 },
            }),
          );
        }
        const buffer = Buffer.from(chunk);
        hash.update(buffer);
        parts.push(buffer);
        bytes += buffer.length;
      }
      if (bytes !== options.bytes || hash.digest('hex') !== sha256) {
        throw new CutwrightError(
          finding(STORAGE_OPERATION_CODE, {
            message: `Storage put of ${sha256} received ${String(bytes)} bytes that do not match the promised digest and size.`,
            hint: 'Send the exact object bytes whose SHA-256 is the object name, with their exact byte count.',
            data: { sha256, promisedBytes: options.bytes, actualBytes: bytes },
          }),
        );
      }
      objects.set(sha256, Buffer.concat(parts));
    },
    get: (sha256, options) => {
      const bytes = objects.get(sha256);
      if (bytes === undefined) {
        return Promise.resolve(undefined);
      }
      const start = options?.start ?? 0;
      const end = options?.end ?? bytes.length;
      const slice = Buffer.from(bytes.subarray(start, end));
      return Promise.resolve(
        (async function* yieldSlice(): AsyncGenerator<Uint8Array> {
          await Promise.resolve();
          yield slice;
        })(),
      );
    },
    has: (sha256) => Promise.resolve(objects.has(sha256)),
    async *list(): AsyncGenerator<StorageObjectInfo> {
      for (const sha256 of [...objects.keys()].sort()) {
        const bytes = objects.get(sha256);
        if (bytes !== undefined) {
          yield { sha256, bytes: bytes.length };
          await Promise.resolve();
        }
      }
    },
    delete: (sha256) => Promise.resolve(objects.delete(sha256)),
  };
}

/**
 * The extension module shape the loader imports.
 */
export const extension: CutwrightExtension = {
  name: '@cutwright/sample-storage-memory',
  points: ['storage'],
  register(api) {
    api.register('storage', createMemoryStorage());
  },
};
