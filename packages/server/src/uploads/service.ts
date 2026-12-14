import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, truncate, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { CutroomError, finding } from '@cutroom/core';

import { assertDiskAdmission, systemDiskSpace } from '../media/admission.js';
import type { DiskSpaceProvider } from '../media/admission.js';
import { MutationQueue, UPLOAD_SIZE_MISMATCH_CODE } from '../media/store.js';
import type { MediaStore } from '../media/store.js';
import type { UploadRecord, UploadStore } from './store.js';

/** Finding code for a tus session no declared upload answers to. */
export const UPLOAD_NOT_FOUND_CODE = 'CR-E9614';

/** Finding code for a chunk sent at an offset other than the confirmed one. */
export const UPLOAD_OFFSET_MISMATCH_CODE = 'CR-E9615';

/** Finding code for a chunk whose checksum disagrees with its bytes. */
export const CHUNK_CHECKSUM_MISMATCH_CODE = 'CR-E9616';

/** Finding code for chunks sent to an upload that is no longer receiving. */
export const UPLOAD_NOT_RECEIVING_CODE = 'CR-E9619';

/** Default MIME for a declared upload whose caller named none. */
const DEFAULT_MIME = 'application/octet-stream';

/**
 * A per-chunk checksum as the tus `Upload-Checksum` header carries it:
 * the algorithm name and the base64 digest of the chunk bytes alone.
 */
export interface ChunkChecksum {
  /** Digest algorithm: tus names sha1; sha256 is accepted beside it. */
  algorithm: 'sha1' | 'sha256';
  /** Base64 digest of the chunk bytes. */
  digestBase64: string;
}

/** Input for {@link UploadService.createUpload}. */
export interface CreateUploadInput {
  /** Edit the upload belongs to. */
  editId: string;
  /** Declaring account id, from the session. */
  userId: string;
  /** Declared total length in bytes; admission is charged against it. */
  bytesExpected: number;
  /** MIME recorded on the finished media object. Default octet-stream. */
  mime?: string;
}

/** Knobs for {@link UploadService}; defaults read the staging filesystem. */
export interface UploadServiceOptions {
  /** Directory holding one `<tusId>.part` staging file per live upload. */
  stagingDir: string;
  /** Free-space reader for admission; defaults to `statfs` on the staging dir. */
  diskSpace?: DiskSpaceProvider;
  /** Bytes that must always stay free. Default 0 (fit-or-refuse only). */
  diskReserveBytes?: number;
  /** Declared output bytes of queued jobs, from the scheduler. Default 0. */
  queuedOutputBytes?: () => Promise<number>;
  /** Clock, injectable so record stamps stay testable. */
  now?: () => Date;
}

/**
 * Builds the not-found error for an unknown tus session.
 *
 * @param tusId - The session id that was asked for.
 * @returns The error to throw at the service boundary.
 */
function uploadNotFound(tusId: string): CutroomError {
  return new CutroomError(
    finding(UPLOAD_NOT_FOUND_CODE, {
      message: `No upload session is stored at ${tusId}.`,
      data: { tusId },
    }),
  );
}

/**
 * Normalizes one chunk (a buffer, or a stream of writes as a socket
 * delivers them) into the async iteration the writer consumes, so a
 * phone-sized original never has to sit whole in memory.
 *
 * @param chunk - The bytes or byte stream to append.
 * @returns An async iterable of byte pieces.
 */
async function* chunkPieces(
  chunk: Uint8Array | AsyncIterable<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  if (chunk instanceof Uint8Array) {
    yield chunk;
    return;
  }
  yield* chunk;
}

/**
 * Declared uploads and their resumable chunks (P9.06): tus semantics
 * over content-addressed staging files. Each confirmed chunk is
 * written at the confirmed offset and only then counted, a checksum
 * failure truncates the staging file back to that offset, and reaching
 * the declared length promotes the file into the media store in the
 * same call, so a completed upload is never observed half-stored.
 */
export class UploadService {
  /** Media store finished uploads promote into. */
  readonly #media: MediaStore;

  /** Upload record persistence. */
  readonly #store: UploadStore;

  /** Staging directory holding one `.part` file per live upload. */
  readonly #stagingDir: string;

  /** Free-space reader for admission. */
  readonly #diskSpace: DiskSpaceProvider;

  /** Bytes that must always stay free. */
  readonly #diskReserveBytes: number;

  /** Declared queued output bytes supplier. */
  readonly #queuedOutputBytes: () => Promise<number>;

  /** Clock for record stamps. */
  readonly #now: () => Date;

  /**
   * MIME per live session, kept beside the records because the
   * `uploads` table carries no mime column: the declaration route is
   * frozen without one, so the service caller (a future metadata
   * header) owns this until a column is decided.
   */
  readonly #mimeByTusId = new Map<string, string>();

  /** Sessions whose media reference this service already released. */
  readonly #detachedTusIds = new Set<string>();

  /**
   * One serialization queue per session: append, finalize and cancel each
   * read the confirmed offset and then write across `await`s, so two
   * in-flight calls for one tusId could interleave writes into one staging
   * file (and a cancel could unlink it under a half-written chunk). Each
   * session's mutations therefore run alone, in arrival order.
   */
  readonly #queues = new Map<string, MutationQueue>();

  /**
   * @param media - The media store finished uploads promote into.
   * @param store - Upload record persistence.
   * @param options - Staging dir, admission knobs and clock.
   */
  constructor(media: MediaStore, store: UploadStore, options: UploadServiceOptions) {
    this.#media = media;
    this.#store = store;
    this.#stagingDir = options.stagingDir;
    this.#diskSpace = options.diskSpace ?? systemDiskSpace(options.stagingDir);
    this.#diskReserveBytes = options.diskReserveBytes ?? 0;
    this.#queuedOutputBytes =
      options.queuedOutputBytes ?? ((): Promise<number> => Promise.resolve(0));
    this.#now = options.now ?? ((): Date => new Date());
  }

  /** Absolute staging path of one session's part file. */
  #stagingPath(tusId: string): string {
    return join(this.#stagingDir, `${tusId}.part`);
  }

  /**
   * The serialization queue of one session, created on first use:
   * {@link appendChunk}, {@link finalizeUpload} and {@link cancelUpload}
   * run through it so one session's file is touched by one call at a time.
   *
   * @param tusId - The session id the mutation belongs to.
   * @returns That session's queue.
   */
  #queueFor(tusId: string): MutationQueue {
    const existing = this.#queues.get(tusId);
    if (existing !== undefined) {
      return existing;
    }
    const queue = new MutationQueue();
    this.#queues.set(tusId, queue);
    return queue;
  }

  /**
   * Declares one upload after admission: the declared length must fit
   * above the disk reserve counting queued jobs' declared outputs, or
   * nothing is recorded and no staging file appears (P9.06).
   *
   * @param input - Edit, user, declared length and optional MIME.
   * @returns The stored record, ready for its first chunk.
   * @throws {CutroomError} `CR-E9613` when admission refuses it.
   */
  async createUpload(input: CreateUploadInput): Promise<UploadRecord> {
    // The staging directory first: the default free-space reader stats
    // its filesystem, which needs the directory to exist.
    await mkdir(this.#stagingDir, { recursive: true });
    const [freeBytes, queuedOutputBytes] = await Promise.all([
      this.#diskSpace.freeBytes(),
      this.#queuedOutputBytes(),
    ]);
    assertDiskAdmission({
      freeBytes,
      reserveBytes: this.#diskReserveBytes,
      incomingBytes: input.bytesExpected,
      queuedOutputBytes,
    });
    const tusId = randomUUID();
    const record: UploadRecord = {
      id: randomUUID(),
      editId: input.editId,
      userId: input.userId,
      tusId,
      bytesExpected: input.bytesExpected,
      bytesReceived: 0,
      mediaSha256: null,
      state: 'receiving',
      createdAt: this.#now(),
    };
    await writeFile(this.#stagingPath(tusId), Buffer.alloc(0));
    this.#mimeByTusId.set(tusId, input.mime ?? DEFAULT_MIME);
    return this.#store.create(record);
  }

  /**
   * Finds one upload by tus session id.
   *
   * @param tusId - The session id from the tus URL.
   * @returns The stored record.
   * @throws {CutroomError} `CR-E9614` when the session is unknown.
   */
  async getUpload(tusId: string): Promise<UploadRecord> {
    const record = await this.#store.getByTusId(tusId);
    if (record === undefined) {
      throw uploadNotFound(tusId);
    }
    return record;
  }

  /**
   * The confirmed offset of one session: what a resumed client sends
   * its next chunk at (the tus HEAD answer).
   *
   * @param tusId - The session id from the tus URL.
   * @returns Confirmed bytes written so far.
   * @throws {CutroomError} `CR-E9614` when the session is unknown.
   */
  async getOffset(tusId: string): Promise<number> {
    return (await this.getUpload(tusId)).bytesReceived;
  }

  /**
   * Appends one chunk at the confirmed offset, verifying its checksum
   * against the bytes as they land. The staging file is truncated back
   * to the confirmed offset on any failure, so a refused chunk leaves
   * the upload exactly where the client last saw it. Reaching the
   * declared length promotes the upload into the media store.
   *
   * @param tusId - The session id from the tus URL.
   * @param offset - Offset the caller believes is confirmed.
   * @param chunk - Chunk bytes, or a stream of byte pieces.
   * @param checksum - Optional per-chunk checksum to verify.
   * @returns The updated record (complete when the length is reached).
   * @throws {CutroomError} `CR-E9614` unknown session, `CR-E9619` not
   *   receiving, `CR-E9615` wrong offset, `CR-E9617` crosses the
   *   declared length, `CR-E9616` checksum mismatch.
   */
  async appendChunk(
    tusId: string,
    offset: number,
    chunk: Uint8Array | AsyncIterable<Uint8Array>,
    checksum?: ChunkChecksum,
  ): Promise<UploadRecord> {
    // Every check below reads state the previous call may have changed, so
    // the whole read-check-write sequence runs inside the session's queue:
    // an overlapping chunk waits, then sees the moved offset as CR-E9615.
    return this.#queueFor(tusId).run(() => this.#appendChunkLocked(tusId, offset, chunk, checksum));
  }

  /**
   * {@link appendChunk} behind the session's queue: the state, offset and
   * length checks and the write happen with no other mutation in flight.
   *
   * @param tusId - The session id from the tus URL.
   * @param offset - Offset the caller believes is confirmed.
   * @param chunk - Chunk bytes, or a stream of byte pieces.
   * @param checksum - Optional per-chunk checksum to verify.
   * @returns The updated record (complete when the length is reached).
   */
  async #appendChunkLocked(
    tusId: string,
    offset: number,
    chunk: Uint8Array | AsyncIterable<Uint8Array>,
    checksum?: ChunkChecksum,
  ): Promise<UploadRecord> {
    const record = await this.getUpload(tusId);
    if (record.state !== 'receiving') {
      throw new CutroomError(
        finding(UPLOAD_NOT_RECEIVING_CODE, {
          message: `Upload ${tusId} is ${record.state} and takes no more chunks.`,
          data: { tusId, state: record.state },
        }),
      );
    }
    if (offset !== record.bytesReceived) {
      throw new CutroomError(
        finding(UPLOAD_OFFSET_MISMATCH_CODE, {
          message: `Offset ${String(offset)} does not match the confirmed offset ${String(record.bytesReceived)}.`,
          data: { tusId, expectedOffset: record.bytesReceived, offeredOffset: offset },
        }),
      );
    }
    const stagingPath = this.#stagingPath(tusId);
    const handle = await open(stagingPath, 'r+');
    const hash = checksum === undefined ? undefined : createHash(checksum.algorithm);
    let written = 0;
    try {
      for await (const piece of chunkPieces(chunk)) {
        if (offset + written + piece.length > record.bytesExpected) {
          await handle.truncate(offset);
          throw new CutroomError(
            finding(UPLOAD_SIZE_MISMATCH_CODE, {
              message: `Chunk crosses the declared length of ${String(record.bytesExpected)} bytes.`,
              data: { tusId, bytesExpected: record.bytesExpected, offset },
            }),
          );
        }
        await handle.write(piece, 0, piece.length, offset + written);
        hash?.update(piece);
        written += piece.length;
      }
    } catch (error) {
      // A refused or interrupted chunk must not move the confirmed
      // offset: cut the staging file back before the error travels.
      await handle.truncate(offset).catch(() => undefined);
      await handle.close().catch(() => undefined);
      throw error;
    }
    if (checksum !== undefined && hash !== undefined) {
      await handle.close();
      if (hash.digest('base64') !== checksum.digestBase64) {
        await truncate(stagingPath, offset);
        throw new CutroomError(
          finding(CHUNK_CHECKSUM_MISMATCH_CODE, {
            message: 'The chunk checksum does not match the bytes received; nothing was written.',
            data: { tusId, algorithm: checksum.algorithm, offset },
          }),
        );
      }
    } else {
      await handle.close();
    }
    const bytesReceived = offset + written;
    const updated =
      (await this.#store.update(tusId, { bytesReceived })) ?? (await this.getUpload(tusId));
    if (bytesReceived === record.bytesExpected) {
      return this.#finalizeLocked(tusId, updated);
    }
    return updated;
  }

  /**
   * Promotes a fully received upload into the media store and marks it
   * complete. A shortened staging file (bytes lost under the service)
   * fails the upload instead of storing a truncated original. For an
   * upload that is already complete, re-applying completion through the
   * store resumes any completion hook a failed first attempt missed.
   *
   * @param tusId - The session id from the tus URL.
   * @returns The completed record.
   * @throws {CutroomError} `CR-E9614` unknown session or `CR-E9617`
   *   when the received bytes do not reach the declared length.
   */
  async finalizeUpload(tusId: string): Promise<UploadRecord> {
    return this.#queueFor(tusId).run(async () => {
      const record = await this.getUpload(tusId);
      if (record.state === 'complete') {
        // Re-applying completion through the store re-runs any completion
        // hook (intake, P9.07) that a failed first attempt may have
        // missed after the upload became complete: a plain store just
        // reapplies the same state, while the intake wrapper resumes
        // its idempotent run. Returning the record directly here would
        // strand that upload's intake forever.
        return (
          (await this.#store.update(tusId, {
            state: 'complete',
            mediaSha256: record.mediaSha256,
          })) ?? record
        );
      }
      if (record.bytesReceived !== record.bytesExpected) {
        throw new CutroomError(
          finding(UPLOAD_SIZE_MISMATCH_CODE, {
            message: `Upload ${tusId} received ${String(record.bytesReceived)} of ${String(record.bytesExpected)} bytes.`,
            data: {
              tusId,
              bytesExpected: record.bytesExpected,
              bytesReceived: record.bytesReceived,
            },
          }),
        );
      }
      return this.#finalizeLocked(tusId, record);
    });
  }

  /**
   * The promotion itself: hash and move the staging file into the
   * media store, then record the hash and the completed state. The
   * media store counts this upload's one reference. Callers hold the
   * session's queue, so no chunk or cancel runs while this moves the file.
   *
   * @param tusId - The session id from the tus URL.
   * @param record - The fully received record.
   * @returns The completed record.
   */
  async #finalizeLocked(tusId: string, record: UploadRecord): Promise<UploadRecord> {
    const mime = this.#mimeByTusId.get(tusId) ?? DEFAULT_MIME;
    const object = await this.#media.putFile(this.#stagingPath(tusId), record.bytesExpected, mime);
    this.#mimeByTusId.delete(tusId);
    return (
      (await this.#store.update(tusId, { state: 'complete', mediaSha256: object.sha256 })) ??
      (await this.getUpload(tusId))
    );
  }

  /**
   * Cancels one live upload (the tus termination extension): its
   * staging file is removed and later chunks are refused. Cancelling
   * a completed upload is refused, because its media already exists;
   * cancelling twice is a quiet no-op.
   *
   * @param tusId - The session id from the tus URL.
   * @returns The cancelled record.
   * @throws {CutroomError} `CR-E9614` unknown session, `CR-E9619` when complete.
   */
  async cancelUpload(tusId: string): Promise<UploadRecord> {
    // Cancelling behind the session's queue means a chunk already past its
    // checks finishes first; the cancel then unlinks a whole file, never a
    // half-written one, and the next append sees `cancelled`.
    return this.#queueFor(tusId).run(async () => {
      const record = await this.getUpload(tusId);
      if (record.state === 'cancelled') {
        return record;
      }
      if (record.state === 'complete') {
        throw new CutroomError(
          finding(UPLOAD_NOT_RECEIVING_CODE, {
            message: `Upload ${tusId} is complete and cannot be cancelled.`,
            data: { tusId, state: record.state },
          }),
        );
      }
      await unlink(this.#stagingPath(tusId)).catch(() => undefined);
      this.#mimeByTusId.delete(tusId);
      return (
        (await this.#store.update(tusId, { state: 'cancelled' })) ?? (await this.getUpload(tusId))
      );
    });
  }

  /**
   * Drops this upload's media reference (the edit version that held it
   * is gone). Detaching twice releases once, so a repeated cleanup
   * pass cannot delete an object other uploads still reference.
   *
   * @param tusId - The session id from the tus URL.
   * @throws {CutroomError} `CR-E9614` when the session is unknown.
   */
  async detachMedia(tusId: string): Promise<void> {
    const record = await this.getUpload(tusId);
    if (record.mediaSha256 === null || this.#detachedTusIds.has(tusId)) {
      return;
    }
    this.#detachedTusIds.add(tusId);
    await this.#media.release(record.mediaSha256);
  }
}
