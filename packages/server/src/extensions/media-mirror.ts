import type { StorageBackend } from '@cutwright/core';

import type { MediaMirror } from '../media/store.js';

/**
 * Bridges a section 19 {@link StorageBackend} to the media store's
 * mirror seam (P9.06, P14.09b): the media store keeps the primary copy
 * and calls the mirror after accepting an original, so an S3 or local
 * storage backend becomes the backup of every original by wiring one
 * line. A mirror failure surfaces as the store's `CR-E9618` and the
 * staged upload stays retryable, exactly as a dead endpoint should.
 */

/**
 * Adapts one storage backend to a media mirror.
 *
 * @param backend - The backend receiving every original.
 * @returns The mirror the media store stores with.
 */
export function storageMirror(backend: StorageBackend): MediaMirror {
  return {
    name: backend.name,
    mirror: async (record, readBytes) => {
      const bytes = await readBytes();
      const source = async function* singleChunk(): AsyncGenerator<Uint8Array> {
        await Promise.resolve();
        yield bytes;
      };
      await backend.put(record.sha256, source(), { bytes: record.bytes });
    },
  };
}
