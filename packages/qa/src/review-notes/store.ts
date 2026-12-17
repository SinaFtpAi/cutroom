/**
 * Persistent review notes store for one edit folder: atomic JSON writes,
 * frame map storage and cross-process locking around every mutation.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

import {
  corruptError,
  delay,
  errorCode,
  parseReviewFrameMap,
  parseReviewNotesDocument,
  reviewError,
} from './boundary.js';
import {
  createReviewFrameMap,
  emptyReviewNotesDocument,
  evaluateApprovalInvalidation,
  hashVideoFile,
  lookupFrameBySeconds,
  ownRecordValue,
  parseTimestampToSeconds,
  setOwnRecordValue,
} from './document.js';
import { isReviewLockStale, readReviewLockSnapshot, removeLockIfUnchanged } from './lock.js';
import {
  appendNote,
  reconcileVariantNotes,
  segmentFingerprintsFor,
  validateCropInput,
  validateSegmentsInput,
  validateSourceFingerprintsInput,
} from './store-support.js';
import type { ImportedNoteExtras } from './store-support.js';
import {
  DEFAULT_ACTOR,
  LOCK_HEARTBEAT_MS,
  LOCK_RETRY_MS,
  LOCK_WAIT_MS,
  REVIEW_CORRUPT_CODE,
  REVIEW_FRAME_MAPS_DIRNAME,
  REVIEW_INPUT_CODE,
  REVIEW_IO_CODE,
  REVIEW_NOTES_FILENAME,
} from './types.js';
import type {
  AddReviewNoteInput,
  ApprovalOptions,
  ImportTimestampsOptions,
  NoteTransitionOptions,
  RegisterReviewDraftInput,
  ReviewApproval,
  ReviewApprovalCurrentState,
  ReviewApprovalNoteFrame,
  ReviewApprovalStatus,
  ReviewDraftRecord,
  ReviewFrameMap,
  ReviewNote,
  ReviewNoteFilter,
  ReviewNotesDocument,
  ReviewNotesStoreOptions,
  TimestampNoteInput,
} from './types.js';

/**
 * Persistent review notes store for one edit folder: reads and writes
 * `review_notes.json` atomically, stores frame maps beside it, and
 * serializes mutations across processes with a lock file.
 */
export class ReviewNotesStore {
  /** Resolved edit folder holding review_notes.json and frame maps. */
  readonly editDir: string;

  /** Clock seam for timestamps. */
  readonly #now: () => string;

  /** Per-instance queue so operations serialise before the file lock. */
  #queue: Promise<void> = Promise.resolve();

  /** Path of the review notes document. */
  readonly #notesPath: string;

  /** Path of the persistent-exclusive lock file. */
  readonly #lockPath: string;

  /** Path of the short-lived guard serializing stale-lock takeovers. */
  readonly #reclaimPath: string;

  /**
   * Creates a store rooted at one edit folder.
   *
   * @param editDir - Folder holding `review_notes.json` (usually the
   *   edit's `edit/` folder).
   * @param options - Optional clock seam for tests.
   */
  constructor(editDir: string, options: ReviewNotesStoreOptions = {}) {
    this.editDir = resolve(editDir);
    this.#now = options.now ?? (() => new Date().toISOString());
    this.#notesPath = join(this.editDir, REVIEW_NOTES_FILENAME);
    this.#lockPath = join(this.editDir, '.review_notes.lock');
    this.#reclaimPath = join(this.editDir, '.review_notes.lock.reclaim');
  }

  /**
   * Loads the persisted document, or returns an empty one when no
   * `review_notes.json` exists yet.
   *
   * @returns The parsed document.
   * @throws {CutwrightError} CR-E7401 for malformed JSON or shape;
   *   CR-E7404 when the file cannot be read.
   */
  async load(): Promise<ReviewNotesDocument> {
    return this.#loadUnlocked();
  }

  /**
   * Registers one draft and builds its frame map from measured frame
   * hashes (or stores a pre-built map), then reconciles notes of the
   * same variant against the new map.
   *
   * @param input - Draft ids, video, frame map or hashes, and metadata.
   * @returns The stored draft record.
   * @throws {CutwrightError} CR-E7402 for invalid input or a different
   *   video under an existing draft id without overwrite; CR-E7404 for
   *   a file write failure.
   */
  async registerDraft(input: RegisterReviewDraftInput): Promise<ReviewDraftRecord> {
    if (input.draftId.trim() === '' || input.variantId.trim() === '') {
      throw reviewError(
        REVIEW_INPUT_CODE,
        'A draft registration needs a non-empty draft id and variant id.',
        'Pass the draft id and variant id that name the draft.',
        {},
      );
    }
    const videoPath = resolve(input.videoPath);
    const videoSha256 = await hashVideoFile(videoPath);
    let frameMap: ReviewFrameMap;
    if (input.frameMap !== undefined) {
      const parsed = parseReviewFrameMap(input.frameMap, 'frameMap');
      if (
        parsed.draftId !== input.draftId ||
        parsed.variantId !== input.variantId ||
        parsed.fileSha256 !== videoSha256
      ) {
        throw reviewError(
          REVIEW_INPUT_CODE,
          `The supplied frame map does not match draft "${input.draftId}" and its video file.`,
          'Build the frame map from the same video file and pass matching draft and variant ids.',
          { draftId: input.draftId, variantId: input.variantId },
        );
      }
      frameMap = {
        ...parsed,
        videoPath,
        rate: { num: parsed.rate.num, den: parsed.rate.den },
      };
    } else {
      if (input.rate === undefined || input.frameHashes === undefined) {
        throw reviewError(
          REVIEW_INPUT_CODE,
          'Registering a draft needs either a frame map or a rate with frame hashes.',
          'Pass frameMap, or pass rate and frameHashes so the store builds the frame map.',
          { draftId: input.draftId },
        );
      }
      frameMap = createReviewFrameMap({
        draftId: input.draftId,
        variantId: input.variantId,
        videoPath,
        rate: input.rate,
        frameHashes: input.frameHashes,
        fileSha256: videoSha256,
      });
    }
    const segments = validateSegmentsInput(input.segments);
    const sourceFingerprints = validateSourceFingerprintsInput(input.sourceFingerprints);
    const crop = validateCropInput(input.crop);
    return this.#transaction(async (document) => {
      const existing = ownRecordValue(document.drafts, input.draftId);
      if (
        existing !== undefined &&
        existing.fileSha256 !== videoSha256 &&
        input.overwrite !== true
      ) {
        throw reviewError(
          REVIEW_INPUT_CODE,
          `Draft "${input.draftId}" is already registered with a different video fingerprint.`,
          'Use a new draft id for the rebuild, or pass overwrite to replace this draft.',
          { draftId: input.draftId },
        );
      }
      const mapPath = this.#frameMapPath(input.draftId, videoSha256);
      await this.#atomicWriteJson(mapPath, frameMap);
      const frameMapFile = relative(this.editDir, mapPath);
      if (frameMapFile.startsWith('..') || frameMapFile === '') {
        throw reviewError(
          REVIEW_IO_CODE,
          `The frame map path for draft "${input.draftId}" sits outside the edit folder.`,
          'Check the edit folder path is usable, then register the draft again.',
          { draftId: input.draftId, mapPath },
        );
      }
      const now = this.#now();
      const draft: ReviewDraftRecord = {
        draftId: input.draftId,
        variantId: input.variantId,
        videoPath,
        fileSha256: videoSha256,
        frameMapFile,
        sourceFingerprints,
        segments,
        crop,
        registeredAt: now,
      };
      setOwnRecordValue(document.drafts, input.draftId, draft);
      setOwnRecordValue(document.latestDraftByVariant, input.variantId, input.draftId);
      const bodyInfo = segments.body;
      if (bodyInfo?.fingerprint !== undefined) {
        document.currentSharedBody = bodyInfo.fingerprint;
      }
      reconcileVariantNotes(document, input.variantId, frameMap, now);
      return draft;
    });
  }

  /**
   * Adds one frame-anchored note bound to a registered draft's frame
   * map, after confirming the draft video still matches its registered
   * fingerprint.
   *
   * @param input - Draft, frame, text and optional placement metadata.
   * @returns The created note.
   * @throws {CutwrightError} CR-E7402 for unknown draft, changed video,
   *   out-of-range frame, blank text or invalid region; CR-E7401 for a
   *   missing or corrupt frame map.
   */
  async addNote(input: AddReviewNoteInput): Promise<ReviewNote> {
    return this.#transaction(async (document) => {
      const draft = ownRecordValue(document.drafts, input.draftId);
      if (draft === undefined) {
        throw reviewError(
          REVIEW_INPUT_CODE,
          `Draft "${input.draftId}" is not registered in this edit folder.`,
          'Register the draft before adding review notes to it.',
          { draftId: input.draftId },
        );
      }
      await this.#verifyDraftVideo(draft);
      const frameMap = await this.#loadFrameMapForDraft(draft);
      return appendNote(document, draft, frameMap, input, null, this.#now());
    });
  }

  /**
   * Marks one note resolved and appends a history record.
   *
   * @param noteId - Note id such as `N001`.
   * @param options - Actor and optional comment.
   * @returns The updated note.
   * @throws {CutwrightError} CR-E7402 when the note does not exist.
   */
  async resolveNote(noteId: string, options: NoteTransitionOptions = {}): Promise<ReviewNote> {
    return this.#transitionNote(noteId, 'resolved', options);
  }

  /**
   * Reopens one note and appends a history record.
   *
   * @param noteId - Note id such as `N001`.
   * @param options - Actor and optional comment.
   * @returns The updated note.
   * @throws {CutwrightError} CR-E7402 when the note does not exist.
   */
  async reopenNote(noteId: string, options: NoteTransitionOptions = {}): Promise<ReviewNote> {
    return this.#transitionNote(noteId, 'reopened', options);
  }

  /**
   * Lists notes matching an optional variant, status or draft filter.
   *
   * @param filter - Filter fields; omitted fields match everything.
   * @returns Matching notes in creation order.
   */
  async listNotes(filter: ReviewNoteFilter = {}): Promise<ReviewNote[]> {
    const document = await this.load();
    return document.notes.filter((note) => {
      if (filter.variantId !== undefined && note.variantId !== filter.variantId) {
        return false;
      }
      if (filter.status !== undefined && note.status !== filter.status) {
        return false;
      }
      if (filter.draftId !== undefined && note.draftId !== filter.draftId) {
        return false;
      }
      return true;
    });
  }

  /**
   * Records an approval bound to the draft's verified render, source,
   * segment, crop and current note-frame state.
   *
   * @param draftId - Registered draft id.
   * @param options - Reviewer actor.
   * @returns The stored approval.
   * @throws {CutwrightError} CR-E7402 for an unknown draft or a video
   *   that changed on disk; CR-E7401 for a missing frame map.
   */
  async approveDraft(draftId: string, options: ApprovalOptions = {}): Promise<ReviewApproval> {
    return this.#transaction(async (document) => {
      const draft = ownRecordValue(document.drafts, draftId);
      if (draft === undefined) {
        throw reviewError(
          REVIEW_INPUT_CODE,
          `Draft "${draftId}" is not registered.`,
          'Register the draft before approving it.',
          { draftId },
        );
      }
      await this.#verifyDraftVideo(draft);
      const frameMap = await this.#loadFrameMapForDraft(draft);
      const noteFrameEntries: [string, ReviewApprovalNoteFrame][] = [];
      for (const note of document.notes) {
        if (note.variantId !== draft.variantId) {
          continue;
        }
        const frameEntry =
          note.frameIndex >= 0 && note.frameIndex < frameMap.frames.length
            ? frameMap.frames[note.frameIndex]
            : undefined;
        noteFrameEntries.push([
          note.id,
          {
            frameIndex: note.frameIndex,
            contentHash: frameEntry?.contentHash ?? null,
          },
        ]);
      }
      const approval: ReviewApproval = {
        variantId: draft.variantId,
        draftId,
        approvedBy: options.actor ?? DEFAULT_ACTOR,
        approvedAt: this.#now(),
        renderFingerprint: draft.fileSha256,
        sourceFingerprints: { ...draft.sourceFingerprints },
        segmentFingerprints: segmentFingerprintsFor(draft.segments),
        crop: draft.crop === null ? null : { ...draft.crop },
        noteFrames: Object.fromEntries(noteFrameEntries),
      };
      setOwnRecordValue(document.approvals, draft.variantId, approval);
      return approval;
    });
  }

  /**
   * Checks every saved approval against the latest drafts and on-disk
   * renders, including note-frame content hashes.
   *
   * @returns Validity verdict and reasons per variant.
   * @throws {CutwrightError} CR-E7401 when a latest draft's frame map is
   *   missing or corrupt.
   */
  async checkApprovals(): Promise<Record<string, ReviewApprovalStatus>> {
    const document = await this.load();
    const currentVariants: Record<string, ReviewApprovalCurrentState> = {};
    for (const [variantId, draftId] of Object.entries(document.latestDraftByVariant)) {
      const draft = ownRecordValue(document.drafts, draftId);
      if (draft === undefined) {
        continue;
      }
      const frameMap = await this.#loadFrameMapForDraft(draft);
      let renderFingerprint: string | undefined;
      try {
        renderFingerprint = await hashVideoFile(draft.videoPath);
      } catch {
        renderFingerprint = undefined;
      }
      const noteFrameEntries: [string, ReviewApprovalNoteFrame][] = [];
      for (const note of document.notes) {
        if (note.variantId !== variantId) {
          continue;
        }
        const frameEntry =
          note.frameIndex >= 0 && note.frameIndex < frameMap.frames.length
            ? frameMap.frames[note.frameIndex]
            : undefined;
        noteFrameEntries.push([
          note.id,
          {
            frameIndex: note.frameIndex,
            contentHash: frameEntry?.contentHash ?? null,
          },
        ]);
      }
      setOwnRecordValue(currentVariants, variantId, {
        ...(renderFingerprint === undefined
          ? { renderMissing: true }
          : { renderMissing: false, renderFingerprint }),
        sourceFingerprints: { ...draft.sourceFingerprints },
        segmentFingerprints: segmentFingerprintsFor(draft.segments),
        crop: draft.crop === null ? null : { ...draft.crop },
        noteFrames: Object.fromEntries(noteFrameEntries),
      });
    }
    return evaluateApprovalInvalidation(
      document.approvals,
      currentVariants,
      document.currentSharedBody,
    );
  }

  /**
   * Imports legacy timestamp notes by resolving each timestamp onto the
   * draft's frame map and flagging ambiguous spellings or boundaries.
   *
   * @param draftId - Registered draft id.
   * @param entries - Timestamp and text pairs to import.
   * @param options - Optional timeline and author.
   * @returns The created notes in input order.
   * @throws {CutwrightError} CR-E7402 for unknown draft, invalid entry or
   *   unparseable timestamp; CR-E7401 for a missing frame map.
   */
  async importTimestampNotes(
    draftId: string,
    entries: readonly TimestampNoteInput[],
    options: ImportTimestampsOptions = {},
  ): Promise<ReviewNote[]> {
    return this.#transaction(async (document) => {
      const draft = ownRecordValue(document.drafts, draftId);
      if (draft === undefined) {
        throw reviewError(
          REVIEW_INPUT_CODE,
          `Draft "${draftId}" is not registered.`,
          'Register the draft before importing its timestamp notes.',
          { draftId },
        );
      }
      await this.#verifyDraftVideo(draft);
      const frameMap = await this.#loadFrameMapForDraft(draft);
      const fps = frameMap.rate.num / frameMap.rate.den;
      const created: ReviewNote[] = [];
      for (const entry of entries) {
        if (typeof entry.timestamp !== 'string' || typeof entry.text !== 'string') {
          throw reviewError(
            REVIEW_INPUT_CODE,
            'Every timestamp note needs timestamp and text strings.',
            'Pass entries as {"timestamp": "...", "text": "..."}.',
            { draftId },
          );
        }
        const parsed = parseTimestampToSeconds(entry.timestamp, fps);
        const lookup = lookupFrameBySeconds(frameMap, parsed.seconds);
        const reasons = [parsed.ambiguityReason, lookup.ambiguityReason].filter(
          (reason): reason is string => reason !== null,
        );
        const extras: ImportedNoteExtras = {
          migratedFromTimestamp: entry.timestamp,
          ambiguous: parsed.ambiguous || lookup.ambiguous,
          ambiguityReason: reasons.length === 0 ? null : reasons.join('; '),
        };
        const note = appendNote(
          document,
          draft,
          frameMap,
          {
            draftId,
            frameIndex: lookup.frameIndex,
            text: entry.text,
            ...(options.timeline === undefined ? {} : { timeline: options.timeline }),
            ...(options.author === undefined ? {} : { author: options.author }),
          },
          extras,
          this.#now(),
        );
        created.push(note);
      }
      return created;
    });
  }

  /**
   * Appends one status transition to a note and saves the document.
   *
   * @param noteId - Note id.
   * @param newStatus - Target status.
   * @param options - Actor and optional comment.
   * @returns The updated note.
   * @throws {CutwrightError} CR-E7402 when the note does not exist.
   */
  async #transitionNote(
    noteId: string,
    newStatus: 'resolved' | 'reopened',
    options: NoteTransitionOptions,
  ): Promise<ReviewNote> {
    return this.#transaction((document) => {
      const note = document.notes.find((candidate) => candidate.id === noteId);
      if (note === undefined) {
        throw reviewError(
          REVIEW_INPUT_CODE,
          `Review note "${noteId}" was not found.`,
          'Check the note id and try again.',
          { noteId },
        );
      }
      const now = this.#now();
      note.status = newStatus;
      note.updatedAt = now;
      const comment = options.comment;
      note.history.push({
        action: newStatus,
        at: now,
        by: options.actor ?? DEFAULT_ACTOR,
        status: newStatus,
        ...(comment === undefined || comment === '' ? {} : { comment }),
      });
      return note;
    });
  }

  /**
   * Runs one mutation under the in-process queue and exclusive file
   * lock, then saves the document.
   *
   * @param operation - Mutation to apply to the loaded document.
   * @returns The operation's result.
   */
  async #transaction<T>(operation: (document: ReviewNotesDocument) => Promise<T> | T): Promise<T> {
    const next = this.#queue.then(async () => {
      const release = await this.#acquireLock();
      try {
        const document = await this.#loadUnlocked();
        const result = await operation(document);
        await this.#saveUnlocked(document);
        return result;
      } finally {
        await release();
      }
    });
    this.#queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /**
   * Acquires a cross-process lock file with an ownership token, a
   * refreshed lease, safe stale takeover and a wait cap.
   *
   * @returns A release function that removes only its own lock.
   * @throws {CutwrightError} CR-E7404 when the edit folder is unusable or
   *   the lock wait times out.
   */
  async #acquireLock(): Promise<() => Promise<void>> {
    try {
      await mkdir(this.editDir, { recursive: true });
    } catch (error) {
      throw reviewError(
        REVIEW_IO_CODE,
        `Could not create the edit folder for review notes: ${this.editDir}.`,
        'Check the edit folder path is a writable directory.',
        { path: this.editDir },
        error,
      );
    }
    const startedAt = Date.now();
    for (;;) {
      let handle: FileHandle;
      try {
        handle = await open(this.#lockPath, 'wx');
      } catch (error) {
        if (errorCode(error) === 'EEXIST') {
          if (await this.#reclaimStaleLock()) {
            continue;
          }
          if (Date.now() - startedAt > LOCK_WAIT_MS) {
            throw reviewError(
              REVIEW_IO_CODE,
              `Timed out waiting for the review notes lock at ${this.#lockPath}.`,
              'Close the other Cutwright process using this edit, or delete the lock file if no process is running.',
              { path: this.#lockPath },
            );
          }
          await delay(LOCK_RETRY_MS);
          continue;
        }
        throw reviewError(
          REVIEW_IO_CODE,
          `Could not create the review notes lock at ${this.#lockPath}.`,
          'Check the edit folder is writable and has enough free space.',
          { path: this.#lockPath },
          error,
        );
      }
      const token = randomUUID();
      try {
        await handle.writeFile(
          JSON.stringify({ token, pid: process.pid, acquiredAt: Date.now() }),
          'utf8',
        );
      } catch (error) {
        await handle.close().catch(() => undefined);
        await rm(this.#lockPath, { force: true }).catch(() => undefined);
        throw reviewError(
          REVIEW_IO_CODE,
          `Could not write the review notes lock at ${this.#lockPath}.`,
          'Check the edit folder is writable and has enough free space.',
          { path: this.#lockPath },
          error,
        );
      }
      // Heartbeats go through the open handle, so its inode mtime stays
      // fresh for long transactions and a replaced path is never touched.
      const heartbeat = setInterval(() => {
        void handle.utimes(new Date(), new Date()).catch(() => undefined);
      }, LOCK_HEARTBEAT_MS);
      heartbeat.unref();
      let released = false;
      return async () => {
        if (released) {
          return;
        }
        released = true;
        clearInterval(heartbeat);
        await handle.close().catch(() => undefined);
        const snapshot = await readReviewLockSnapshot(this.#lockPath);
        if (snapshot !== null && snapshot.token === token) {
          await removeLockIfUnchanged(this.#lockPath, snapshot, false).catch(() => undefined);
        }
      };
    }
  }

  /**
   * Reclaims a stale lock while holding a short-lived guard, so two
   * waiters that both saw an old lease cannot remove each other's
   * fresh lock.
   *
   * @returns True when a stale lock was removed.
   */
  async #reclaimStaleLock(): Promise<boolean> {
    const guardToken = randomUUID();
    let guardHandle: FileHandle;
    try {
      guardHandle = await open(this.#reclaimPath, 'wx');
    } catch (error) {
      if (errorCode(error) === 'EEXIST') {
        const guardSnapshot = await readReviewLockSnapshot(this.#reclaimPath);
        if (guardSnapshot !== null && isReviewLockStale(guardSnapshot)) {
          await removeLockIfUnchanged(this.#reclaimPath, guardSnapshot, true).catch(
            () => undefined,
          );
        }
      }
      return false;
    }
    try {
      await guardHandle.writeFile(
        JSON.stringify({ token: guardToken, pid: process.pid, acquiredAt: Date.now() }),
        'utf8',
      );
    } catch (error) {
      await guardHandle.close().catch(() => undefined);
      await rm(this.#reclaimPath, { force: true }).catch(() => undefined);
      throw reviewError(
        REVIEW_IO_CODE,
        `Could not write the review notes lock guard at ${this.#reclaimPath}.`,
        'Check the edit folder is writable and has enough free space.',
        { path: this.#reclaimPath },
        error,
      );
    }
    await guardHandle.close().catch(() => undefined);
    try {
      // Re-read under the guard: another waiter may already have
      // replaced the stale lock with its own fresh one.
      const snapshot = await readReviewLockSnapshot(this.#lockPath);
      if (snapshot === null || !isReviewLockStale(snapshot)) {
        return false;
      }
      return await removeLockIfUnchanged(this.#lockPath, snapshot, true);
    } catch {
      return false;
    } finally {
      const guardSnapshot = await readReviewLockSnapshot(this.#reclaimPath);
      if (guardSnapshot !== null && guardSnapshot.token === guardToken) {
        await removeLockIfUnchanged(this.#reclaimPath, guardSnapshot, false).catch(() => undefined);
      }
    }
  }

  /**
   * Loads the document without taking the lock.
   *
   * @returns The parsed document, or an empty one when absent.
   * @throws {CutwrightError} CR-E7401 for corrupt data; CR-E7404 for
   *   read failures other than absence.
   */
  async #loadUnlocked(): Promise<ReviewNotesDocument> {
    let text: string;
    try {
      text = await readFile(this.#notesPath, 'utf8');
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        return emptyReviewNotesDocument();
      }
      throw reviewError(
        REVIEW_IO_CODE,
        `Could not read the review notes file: ${this.#notesPath}.`,
        'Check the file is readable, then run again.',
        { path: this.#notesPath },
        error,
      );
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text) as unknown;
    } catch (error) {
      throw reviewError(
        REVIEW_CORRUPT_CODE,
        `The review notes file at ${this.#notesPath} is not valid JSON.`,
        'Fix or delete review_notes.json, then register the draft again.',
        { path: this.#notesPath },
        error,
      );
    }
    return parseReviewNotesDocument(raw, this.#notesPath);
  }

  /**
   * Saves the document atomically with a same-folder temp file.
   *
   * @param document - Document to write.
   * @throws {CutwrightError} CR-E7404 when the write or rename fails.
   */
  async #saveUnlocked(document: ReviewNotesDocument): Promise<void> {
    await this.#atomicWriteJson(this.#notesPath, document);
  }

  /**
   * Writes one JSON file atomically through a temp sibling and rename.
   *
   * @param targetPath - Final file path.
   * @param payload - JSON value to write.
   * @throws {CutwrightError} CR-E7404 when the folder or file cannot be
   *   written.
   */
  async #atomicWriteJson(targetPath: string, payload: unknown): Promise<void> {
    const directory = dirname(targetPath);
    const tempPath = join(
      directory,
      `.${basename(targetPath)}.${String(process.pid)}.${randomUUID()}.tmp`,
    );
    try {
      await mkdir(directory, { recursive: true });
      await writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      await rename(tempPath, targetPath);
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      throw reviewError(
        REVIEW_IO_CODE,
        `Could not write ${targetPath}.`,
        'Check the edit folder is writable and has enough free space, then run again.',
        { path: targetPath },
        error,
      );
    }
  }

  /**
   * Builds the collision-free frame map path for a draft id and file
   * hash, matching the legacy naming (sanitized id, id hash, file hash
   * prefix).
   *
   * @param draftId - Draft id.
   * @param fileSha256 - Whole-file SHA-256.
   * @returns Absolute frame map path under the frame maps folder.
   */
  #frameMapPath(draftId: string, fileSha256: string): string {
    const safeId = draftId.replace(/[^A-Za-z0-9._-]+/g, '_');
    const idHash = createHash('sha256').update(draftId, 'utf8').digest('hex').slice(0, 8);
    const fileName = `${safeId}_${idHash}_${fileSha256.slice(0, 12)}.json`;
    return join(this.editDir, REVIEW_FRAME_MAPS_DIRNAME, fileName);
  }

  /**
   * Re-verifies that a draft's video still matches its registered SHA-256
   * before a note, approval or import binds to its frame map.
   *
   * @param draft - Registered draft to verify.
   * @throws {CutwrightError} CR-E7402 when the video changed or cannot be read.
   */
  async #verifyDraftVideo(draft: ReviewDraftRecord): Promise<void> {
    const videoSha256 = await hashVideoFile(draft.videoPath);
    if (videoSha256 !== draft.fileSha256) {
      throw reviewError(
        REVIEW_INPUT_CODE,
        `The video file for draft "${draft.draftId}" changed on disk; re-register the draft before continuing.`,
        'Register the rebuilt draft with its new video so notes and approvals bind to the new frame map.',
        {
          draftId: draft.draftId,
          expectedSha256: draft.fileSha256,
          actualSha256: videoSha256,
        },
      );
    }
  }

  /**
   * Loads and cross-checks the stored frame map of one draft.
   *
   * @param draft - Draft record naming the frame map file.
   * @returns The validated frame map.
   * @throws {CutwrightError} CR-E7401 when the map is missing, escapes
   *   the edit folder or contradicts the draft.
   */
  async #loadFrameMapForDraft(draft: ReviewDraftRecord): Promise<ReviewFrameMap> {
    const mapPath = resolve(this.editDir, draft.frameMapFile);
    if (mapPath !== this.editDir && !mapPath.startsWith(`${this.editDir}${sep}`)) {
      throw corruptError(
        this.#notesPath,
        `frameMapFile for draft "${draft.draftId}" escapes the edit folder.`,
      );
    }
    let text: string;
    try {
      text = await readFile(mapPath, 'utf8');
    } catch (error) {
      if (errorCode(error) === 'ENOENT') {
        throw reviewError(
          REVIEW_CORRUPT_CODE,
          `Frame map not found for draft "${draft.draftId}": ${mapPath}.`,
          'Register the draft again so its frame map is rebuilt.',
          { draftId: draft.draftId, path: mapPath },
          error,
        );
      }
      throw reviewError(
        REVIEW_IO_CODE,
        `Could not read the frame map for draft "${draft.draftId}": ${mapPath}.`,
        'Check the frame map file is readable, then run again.',
        { draftId: draft.draftId, path: mapPath },
        error,
      );
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text) as unknown;
    } catch (error) {
      throw reviewError(
        REVIEW_CORRUPT_CODE,
        `The frame map for draft "${draft.draftId}" is not valid JSON.`,
        'Register the draft again so its frame map is rebuilt.',
        { draftId: draft.draftId, path: mapPath },
        error,
      );
    }
    const frameMap = parseReviewFrameMap(raw, mapPath);
    if (
      frameMap.draftId !== draft.draftId ||
      frameMap.variantId !== draft.variantId ||
      frameMap.fileSha256 !== draft.fileSha256
    ) {
      throw corruptError(mapPath, `frame map does not match draft "${draft.draftId}".`);
    }
    return frameMap;
  }
}
