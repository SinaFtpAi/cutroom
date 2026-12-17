import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, stat, truncate, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { CutwrightError, finding } from '@cutwright/core';

import {
  assertDiskAdmission,
  directoriesShareFilesystem,
  systemDiskSpace,
} from '../media/admission.js';
import type { DiskSpaceProvider } from '../media/admission.js';
import { MutationQueue, UPLOAD_SIZE_MISMATCH_CODE, hashStagedFile } from '../media/store.js';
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
 * The shape every tus session id has: creation mints them with
 * `randomUUID`, so anything else can never name a stored session and is
 * refused before it can hold any per-session state (P9.06).
 */
const TUS_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Whether a value is one of this service's tus session ids.
 *
 * @param value - The candidate id from the request URL.
 * @returns True when it has the UUID shape creation mints.
 */
function isTusId(value: string): boolean {
  return TUS_ID_PATTERN.test(value);
}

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
  /**
   * Media root the store writes finished objects under. Unset when the
   * store keeps objects in memory (dev and tests), where no second copy
   * lands on disk and admission charges the staged file alone.
   */
  mediaRoot?: string;
  /** Free-space reader for admission; defaults to `statfs` on the staging dir. */
  diskSpace?: DiskSpaceProvider;
  /**
   * Free-space reader for the media root when it sits on another
   * filesystem; defaults to `statfs` there.
   */
  mediaDiskSpace?: DiskSpaceProvider;
  /** Bytes that must always stay free. Default 0 (fit-or-refuse only). */
  diskReserveBytes?: number;
  /** Declared output bytes of queued jobs, from the scheduler. Default 0. */
  queuedOutputBytes?: () => Promise<number>;
  /** Clock, injectable so record stamps stay testable. */
  now?: () => Date;
  /**
   * Whether two directories share one filesystem; defaults to comparing
   * the device ids `stat` reports. Injectable so tests can pin both the
   * one-volume and the two-volume admission branch.
   */
  sameFilesystem?: (first: string, second: string) => Promise<boolean>;
}

/**
 * Builds the not-found error for an unknown tus session.
 *
 * @param tusId - The session id that was asked for.
 * @returns The error to throw at the service boundary.
 */
function uploadNotFound(tusId: string): CutwrightError {
  return new CutwrightError(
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

  /** Media root finished objects are promoted into, when it is on disk. */
  readonly #mediaRoot: string | undefined;

  /** Free-space reader for admission. */
  readonly #diskSpace: DiskSpaceProvider;

  /** Free-space reader for the media root, when it is configured. */
  readonly #mediaDiskSpace: DiskSpaceProvider | undefined;

  /** Whether two directories share one filesystem. */
  readonly #sameFilesystem: (first: string, second: string) => Promise<boolean>;

  /** Bytes that must always stay free. */
  readonly #diskReserveBytes: number;

  /** Declared queued output bytes supplier. */
  readonly #queuedOutputBytes: () => Promise<number>;

  /** Clock for record stamps. */
  readonly #now: () => Date;

  /**
   * One admission decision at a time across the whole service: free
   * space and the live uploads' remainders are read before a record is
   * written, so two concurrent declarations that each fit alone must not
   * both pass (P9.06). Per-session chunk queues live in {@link #queues}.
   */
  readonly #admissionQueue = new MutationQueue();

  /**
   * MIME per live session, kept beside the records because the
   * `uploads` table carries no mime column: the declaration route is
   * frozen without one, so the service caller (a future metadata
   * header) owns this until a column is decided.
   */
  readonly #mimeByTusId = new Map<string, string>();

  /**
   * Sessions whose media reference this service already released. The
   * marker is what makes a repeated cleanup pass a no-op instead of a
   * second release that could delete an object other uploads reference,
   * so it stays for a completed session; only real session ids can add
   * one, one per detached upload, never a client-chosen string (P9.06).
   */
  readonly #detachedTusIds = new Set<string>();

  /**
   * One serialization queue per session: append, finalize and cancel each
   * read the confirmed offset and then write across `await`s, so two
   * in-flight calls for one tusId could interleave writes into one staging
   * file (and a cancel could unlink it under a half-written chunk). Each
   * session's mutations therefore run alone, in arrival order. Entries
   * exist only for sessions that passed the id and existence check, and
   * are dropped once the session is terminal and its queue is idle.
   */
  readonly #queues = new Map<string, MutationQueue>();

  /**
   * @param media - The media store finished uploads promote into.
   * @param store - Upload record persistence.
   * @param options - Staging dir, media root, admission knobs and clock.
   */
  constructor(media: MediaStore, store: UploadStore, options: UploadServiceOptions) {
    this.#media = media;
    this.#store = store;
    this.#stagingDir = options.stagingDir;
    this.#mediaRoot = options.mediaRoot;
    this.#diskSpace = options.diskSpace ?? systemDiskSpace(options.stagingDir);
    this.#mediaDiskSpace =
      options.mediaRoot === undefined
        ? undefined
        : (options.mediaDiskSpace ?? systemDiskSpace(options.mediaRoot));
    this.#sameFilesystem = options.sameFilesystem ?? directoriesShareFilesystem;
    this.#diskReserveBytes = options.diskReserveBytes ?? 0;
    this.#queuedOutputBytes =
      options.queuedOutputBytes ?? ((): Promise<number> => Promise.resolve(0));
    this.#now = options.now ?? ((): Date => new Date());
  }

  /**
   * How many tus sessions currently hold a mutation queue. A finished or
   * cancelled session drops its entry (P9.06), so a count that keeps
   * rising without live uploads is a leak; the health report (P9.10) and
   * the leak regression test both read it.
   */
  get queuedSessionCount(): number {
    return this.#queues.size;
  }

  /** Absolute staging path of one session's part file. */
  #stagingPath(tusId: string): string {
    return join(this.#stagingDir, `${tusId}.part`);
  }

  /**
   * The serialization queue of one session, created on first use:
   * {@link appendChunk}, {@link finalizeUpload} and {@link cancelUpload}
   * run through it so one session's file is touched by one call at a time.
   * The id shape and the record are checked before anything is stored, so
   * a request naming an arbitrary or forged id cannot grow the map
   * (P9.06): an unknown session answers `CR-E9614` and holds no state.
   *
   * @param tusId - The session id the mutation belongs to.
   * @returns That session's queue.
   * @throws {CutwrightError} `CR-E9614` when no live session has this id.
   */
  async #queueFor(tusId: string): Promise<MutationQueue> {
    if (!isTusId(tusId)) {
      throw uploadNotFound(tusId);
    }
    await this.getUpload(tusId);
    const existing = this.#queues.get(tusId);
    if (existing !== undefined) {
      return existing;
    }
    const queue = new MutationQueue();
    this.#queues.set(tusId, queue);
    return queue;
  }

  /**
   * Runs one session mutation behind the session's queue, then drops the
   * queue when the returned record is terminal and nothing else is
   * queued: a factory runs for weeks, so finished uploads must not keep
   * one queue each (P9.06).
   *
   * @param tusId - The session id the mutation belongs to.
   * @param operation - The mutation to run alone.
   * @returns Whatever the mutation returns.
   */
  async #runQueued(tusId: string, operation: () => Promise<UploadRecord>): Promise<UploadRecord> {
    const queue = await this.#queueFor(tusId);
    let settled: UploadRecord | undefined;
    try {
      settled = await queue.run(operation);
      return settled;
    } finally {
      // Both reads happen with no `await` between them, so no other call
      // can enqueue on this queue and then lose it from under its feet.
      if (settled !== undefined && settled.state !== 'receiving' && queue.pending === 0) {
        this.#queues.delete(tusId);
      }
    }
  }

  /**
   * Declares one upload after admission: the declared length must fit
   * above the disk reserve counting queued jobs' declared outputs, the
   * remainders of uploads still receiving, and (when staging and the
   * media root share a filesystem) the second copy promotion writes, or
   * nothing is recorded and no staging file appears (P9.06). Declarations
   * are serialized, so two concurrent ones cannot both spend the same
   * free space.
   *
   * @param input - Edit, user, declared length and optional MIME.
   * @returns The stored record, ready for its first chunk.
   * @throws {CutwrightError} `CR-E9613` when admission refuses it.
   */
  async createUpload(input: CreateUploadInput): Promise<UploadRecord> {
    return this.#admissionQueue.run(() => this.#createUploadAdmitted(input));
  }

  /**
   * {@link createUpload} with the service's admission queue held: the
   * space and live-remainder reads, the check, the staging file and the
   * record all happen before the next declaration reads anything, so the
   * second declaration sees the first one's charge.
   *
   * @param input - Edit, user, declared length and optional MIME.
   * @returns The stored record, ready for its first chunk.
   * @throws {CutwrightError} `CR-E9613` when admission refuses it.
   */
  async #createUploadAdmitted(input: CreateUploadInput): Promise<UploadRecord> {
    // Both directories first: the default free-space readers stat their
    // filesystems, which needs the directories to exist.
    await mkdir(this.#stagingDir, { recursive: true });
    if (this.#mediaRoot !== undefined) {
      await mkdir(this.#mediaRoot, { recursive: true });
    }
    const [receivingRemainderBytes, queuedOutputBytes] = await Promise.all([
      this.#receivingRemainderBytes(),
      this.#queuedOutputBytes(),
    ]);
    await this.#assertAdmission(input.bytesExpected, receivingRemainderBytes, queuedOutputBytes);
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
   * Bytes the uploads still receiving have declared but not yet written:
   * each will land on the staging filesystem, so admission charges them
   * beside the new declaration. Without this, two declarations that fit
   * alone could together cross the reserve.
   *
   * @returns The summed remaining bytes of every receiving upload.
   */
  async #receivingRemainderBytes(): Promise<number> {
    let remaining = 0;
    for (const record of await this.#store.listReceiving()) {
      remaining += Math.max(0, record.bytesExpected - record.bytesReceived);
    }
    return remaining;
  }

  /**
   * Refuses one declaration that would cross the reserve on any
   * filesystem it writes to. Promotion copies the staged original beside
   * its content address before the staged file goes, so when both paths
   * share a volume the declaration is charged twice there; on two volumes
   * each volume is charged its own copy. Queued outputs are charged where
   * they will be written: the media root (or the shared volume).
   *
   * @param bytesExpected - The declared length.
   * @param receivingRemainderBytes - Remaining bytes of live uploads.
   * @param queuedOutputBytes - Declared output bytes of queued jobs.
   * @throws {CutwrightError} `CR-E9613` when a filesystem's budget is crossed.
   */
  async #assertAdmission(
    bytesExpected: number,
    receivingRemainderBytes: number,
    queuedOutputBytes: number,
  ): Promise<void> {
    const stagingFree = await this.#diskSpace.freeBytes();
    const mediaRoot = this.#mediaRoot;
    if (mediaRoot === undefined) {
      // In-memory store: the staged file is the only copy on disk.
      assertDiskAdmission({
        freeBytes: stagingFree,
        reserveBytes: this.#diskReserveBytes,
        incomingBytes: bytesExpected,
        queuedOutputBytes: receivingRemainderBytes + queuedOutputBytes,
      });
      return;
    }
    if (await this.#sameFilesystem(this.#stagingDir, mediaRoot)) {
      assertDiskAdmission({
        freeBytes: stagingFree,
        reserveBytes: this.#diskReserveBytes,
        incomingBytes: bytesExpected * 2,
        queuedOutputBytes: receivingRemainderBytes + queuedOutputBytes,
      });
      return;
    }
    assertDiskAdmission({
      freeBytes: stagingFree,
      reserveBytes: this.#diskReserveBytes,
      incomingBytes: bytesExpected,
      queuedOutputBytes: receivingRemainderBytes,
    });
    const mediaFree = await (this.#mediaDiskSpace ?? systemDiskSpace(mediaRoot)).freeBytes();
    assertDiskAdmission({
      freeBytes: mediaFree,
      reserveBytes: this.#diskReserveBytes,
      incomingBytes: bytesExpected,
      queuedOutputBytes,
    });
  }

  /**
   * Finds one upload by tus session id.
   *
   * @param tusId - The session id from the tus URL.
   * @returns The stored record.
   * @throws {CutwrightError} `CR-E9614` when the session is unknown.
   */
  async getUpload(tusId: string): Promise<UploadRecord> {
    const record = await this.#store.getByTusId(tusId);
    if (record === undefined) {
      throw uploadNotFound(tusId);
    }
    return record;
  }

  /**
   * Finds one upload for a caller who must own it: a tus session id is a
   * capability, so an operator who learns or guesses another operator's
   * session id must not read its offset, append bytes or terminate it.
   * Admins keep access for support. A session owned by someone else
   * answers the same `CR-E9614` as an unknown one, so the answer never
   * confirms that another account's session exists (P9.06).
   *
   * @param tusId - The session id from the tus URL.
   * @param caller - The signed-in account's id and admin flag.
   * @returns The stored record, once ownership is proven.
   * @throws {CutwrightError} `CR-E9614` when the session is unknown or
   *   belongs to another account and the caller is not an admin.
   */
  async getOwnedUpload(
    tusId: string,
    caller: { id: string; isAdmin: boolean },
  ): Promise<UploadRecord> {
    const record = await this.getUpload(tusId);
    if (record.userId !== caller.id && !caller.isAdmin) {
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
   * @throws {CutwrightError} `CR-E9614` when the session is unknown.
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
   * @throws {CutwrightError} `CR-E9614` unknown session, `CR-E9619` not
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
    return this.#runQueued(tusId, () => this.#appendChunkLocked(tusId, offset, chunk, checksum));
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
      throw new CutwrightError(
        finding(UPLOAD_NOT_RECEIVING_CODE, {
          message: `Upload ${tusId} is ${record.state} and takes no more chunks.`,
          data: { tusId, state: record.state },
        }),
      );
    }
    if (offset !== record.bytesReceived) {
      throw new CutwrightError(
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
          throw new CutwrightError(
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
        throw new CutwrightError(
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
   * @throws {CutwrightError} `CR-E9614` unknown session or `CR-E9617`
   *   when the received bytes do not reach the declared length.
   */
  async finalizeUpload(tusId: string): Promise<UploadRecord> {
    return this.#runQueued(tusId, async () => {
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
        throw new CutwrightError(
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
    const stagingPath = this.#stagingPath(tusId);
    // A retry after the media commit deleted the staged file but before
    // the upload record committed finds the hash already recorded; if
    // the object is there, finish marking the record complete without
    // counting a second reference.
    if (record.mediaSha256 !== null) {
      const stagedExists = await stat(stagingPath).then(
        () => true,
        () => false,
      );
      if (!stagedExists) {
        if ((await this.#media.get(record.mediaSha256)) !== undefined) {
          this.#mimeByTusId.delete(tusId);
          return (
            (await this.#store.update(tusId, {
              state: 'complete',
              mediaSha256: record.mediaSha256,
            })) ?? (await this.getUpload(tusId))
          );
        }
      }
    }
    let hashed: { sha256: string; bytes: number };
    try {
      hashed = await hashStagedFile(stagingPath);
    } catch (error) {
      throw new CutwrightError(
        finding(UPLOAD_SIZE_MISMATCH_CODE, {
          message: `The staged file at ${stagingPath} cannot be read for finalization.`,
          data: { tusId },
        }),
        { cause: error },
      );
    }
    if (hashed.bytes !== record.bytesExpected) {
      await unlink(stagingPath).catch(() => undefined);
      throw new CutwrightError(
        finding(UPLOAD_SIZE_MISMATCH_CODE, {
          message: `The staged file holds ${String(hashed.bytes)} bytes, not the declared ${String(record.bytesExpected)}.`,
          data: {
            tusId,
            expectedBytes: record.bytesExpected,
            actualBytes: hashed.bytes,
            sha256: hashed.sha256,
          },
        }),
      );
    }
    // Persist the intended hash before promotion consumes the staged
    // file: if the process exits after the media index commit but
    // before the complete update, the restart sweep can finish this
    // upload as complete instead of failing it with its media stored.
    const withIntent =
      record.mediaSha256 === hashed.sha256
        ? record
        : ((await this.#store.update(tusId, { mediaSha256: hashed.sha256 })) ?? record);
    const object = await this.#media.putFile(stagingPath, withIntent.bytesExpected, mime, {
      precomputedHash: hashed,
      referenceId: tusId,
    });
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
   * @throws {CutwrightError} `CR-E9614` unknown session, `CR-E9619` when complete.
   */
  async cancelUpload(tusId: string): Promise<UploadRecord> {
    // Cancelling behind the session's queue means a chunk already past its
    // checks finishes first; the cancel then unlinks a whole file, never a
    // half-written one, and the next append sees `cancelled`.
    return this.#runQueued(tusId, async () => {
      const record = await this.getUpload(tusId);
      if (record.state === 'cancelled') {
        return record;
      }
      if (record.state === 'complete') {
        throw new CutwrightError(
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
   * @throws {CutwrightError} `CR-E9614` when the session is unknown.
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
