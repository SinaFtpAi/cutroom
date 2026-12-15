import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';

import { CutroomError, finding, frameToSeconds, toFrame } from '@cutroom/core';
import type { Rate } from '@cutroom/core';

/**
 * Review notes (task P6.08): the TypeScript port of Studio's
 * `review_notes.py`, bound to each draft's frame map. A draft's frame
 * map stores one content hash per decoded frame, so a review note at a
 * frame keeps pointing at that frame through a rebuild and is marked
 * stale when the frame's content hash changes or the frame disappears.
 * Approvals bind the reviewer's snapshot of render, source, segment,
 * crop and note-frame hashes; any later change invalidates the approval
 * with a named reason. Legacy timestamp notes import onto the nearest
 * frame and carry their ambiguity reasons.
 *
 * The frame map is built from per-frame content hashes the caller
 * measured under its decoder cap; this module only reads and validates
 * them, so `@cutroom/qa` keeps its single `@cutroom/core` dependency and
 * never spawns media programs itself. The review-pack node copies the
 * resulting notes JSON into the pack; it does not re-measure frames.
 *
 * File-size reason (quality section 1): the frame map, store, approval
 * rules, timestamp parser and boundary parsers share one document shape
 * and one finding vocabulary; splitting them would duplicate the types,
 * validation helpers and error builders across sibling modules.
 */

/** Name of the human-facing review notes file inside the edit folder. */
export const REVIEW_NOTES_FILENAME = 'review_notes.json';

/** Folder under the edit folder that stores per-draft frame maps. */
export const REVIEW_FRAME_MAPS_DIRNAME = 'review_frame_maps';

/**
 * Finding code for an unreadable, missing or malformed review notes or
 * frame map file (`CR-E7401`, registered by P6.08).
 */
export const REVIEW_CORRUPT_CODE = 'CR-E7401' as const;

/**
 * Finding code for an invalid review note, draft, frame, region or
 * timestamp input (`CR-E7402`, registered by P6.08).
 */
export const REVIEW_INPUT_CODE = 'CR-E7402' as const;

/**
 * Finding code for a review pack that could not be written or whose
 * required input was missing (`CR-E7403`, registered by P6.08).
 */
export const REVIEW_PACK_IO_CODE = 'CR-E7403' as const;

/**
 * Finding code for a failed filesystem operation or lock wait on the
 * review notes store (`CR-E7404`, registered by P6.08).
 */
export const REVIEW_IO_CODE = 'CR-E7404' as const;

/** Every finding code this module throws or reports. */
export type ReviewFindingCode =
  | typeof REVIEW_CORRUPT_CODE
  | typeof REVIEW_INPUT_CODE
  | typeof REVIEW_PACK_IO_CODE
  | typeof REVIEW_IO_CODE;

/** Default author recorded when a caller names none (not a person). */
const DEFAULT_ACTOR = 'reviewer';

/** Frame content hashes are lowercase SHA-256 hex digests. */
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

/** Lock lease age after which a holder without heartbeats is stale. */
const LOCK_STALE_MS = 30_000;

/**
 * Lease refresh interval in milliseconds. It stays well below
 * LOCK_STALE_MS so a live transaction hashing a large draft video
 * keeps its lock fresh and is never taken over; the file handle
 * refreshes only its own inode even if the path was replaced.
 */
const LOCK_HEARTBEAT_MS = 5_000;

/** Longest a store waits for another process's lock before failing. */
const LOCK_WAIT_MS = 5_000;

/** Delay between lock attempts in milliseconds. */
const LOCK_RETRY_MS = 10;

/** Valid note statuses from the Studio review notes vocabulary. */
const NOTE_STATUSES = ['open', 'resolved', 'reopened'] as const;

/** Valid stale reasons a reconciled note can carry. */
const STALE_REASONS = ['frame_content_changed', 'frame_missing'] as const;

/**
 * Note lifecycle status: freshly created, answered, or reopened after
 * a reviewer found the answer incomplete.
 */
export type ReviewNoteStatus = (typeof NOTE_STATUSES)[number];

/** Why a note no longer matches its frame's current content. */
export type ReviewStaleReason = (typeof STALE_REASONS)[number];

/**
 * A normalized frame region drawn by a reviewer: fractions in `[0, 1]`
 * so the box survives any player viewport size.
 */
export interface ReviewRegion {
  /** Left edge as a frame fraction. */
  x: number;
  /** Top edge as a frame fraction. */
  y: number;
  /** Width as a frame fraction. */
  width: number;
  /** Height as a frame fraction. */
  height: number;
}

/** A pixel rectangle for crop coordinates, in frame pixels. */
export interface ReviewCrop {
  /** Left edge in pixels. */
  x: number;
  /** Top edge in pixels. */
  y: number;
  /** Crop width in pixels. */
  width: number;
  /** Crop height in pixels. */
  height: number;
}

/** A named segment span inside one draft's frame map. */
export interface ReviewSegment {
  /** First frame of the segment, inclusive. */
  startFrame: number;
  /** First frame after the segment, exclusive. */
  endFrame: number;
  /** Shared-body content fingerprint, when the caller tracks one. */
  fingerprint?: string;
}

/** One decoded frame in a draft's frame map. */
export interface ReviewFrame {
  /** Zero-based decoded frame index. */
  frame: number;
  /** Frame presentation time in seconds at the draft's rate. */
  seconds: number;
  /** SHA-256 content hash of the decoded frame. */
  contentHash: string;
}

/** A draft's frame map: the frame-to-content-hash table notes bind to. */
export interface ReviewFrameMap {
  /** Frame map format version. */
  version: 1;
  /** Draft this map belongs to. */
  draftId: string;
  /** Variant label the draft belongs to. */
  variantId: string;
  /** Video file the map was measured from. */
  videoPath: string;
  /** Frame rate the frame numbers are counted at. */
  rate: Rate;
  /** Number of decoded frames. */
  frameCount: number;
  /** SHA-256 of the whole video file. */
  fileSha256: string;
  /** One entry per decoded frame, in frame order. */
  frames: ReviewFrame[];
}

/** Input to {@link createReviewFrameMap}. */
export interface CreateReviewFrameMapInput {
  /** Draft id the map names. */
  draftId: string;
  /** Variant id the draft names. */
  variantId: string;
  /** Video path the map was measured from. */
  videoPath: string;
  /** Frame rate of the video. */
  rate: Rate;
  /** One decoded-frame content hash per frame, in order. */
  frameHashes: readonly string[];
  /** SHA-256 of the whole video file. */
  fileSha256: string;
}

/** One historical transition on a review note. */
export interface ReviewNoteHistoryEntry {
  /** Action that produced the entry. */
  action: 'created' | 'resolved' | 'reopened';
  /** ISO timestamp of the transition. */
  at: string;
  /** Author who made the transition. */
  by: string;
  /** Note status after the transition. */
  status: ReviewNoteStatus;
  /** Optional reviewer comment attached to the transition. */
  comment?: string;
}

/** One frame-anchored review note stored in `review_notes.json`. */
export interface ReviewNote {
  /** Short id such as `N001`. */
  id: string;
  /** Draft the note was created on. */
  draftId: string;
  /** Variant the note belongs to across rebuilds. */
  variantId: string;
  /** Segment name the note fell into, such as `opening` or `body`. */
  segment: string;
  /** Segment frame range `[startFrame, endFrame)` when known. */
  segmentRange: [number, number] | null;
  /** Zero-based decoded frame the note points at. */
  frameIndex: number;
  /** Frame time in seconds at note creation. */
  seconds: number;
  /** Content hash of the frame the reviewer saw. */
  contentHash: string;
  /** Content hash of the same frame in the latest draft, or null. */
  currentContentHash: string | null;
  /** Line id resolved from the timeline, when known. */
  lineId: string | null;
  /** Shot id resolved from the timeline, when known. */
  shotId: string | null;
  /** Normalized region the reviewer boxed, when any. */
  region: ReviewRegion | null;
  /** Note text. */
  text: string;
  /** Current lifecycle status. */
  status: ReviewNoteStatus;
  /** Whether the latest draft's frame hash or length no longer matches. */
  stale: boolean;
  /** Why the note is stale, or null when fresh. */
  staleReason: ReviewStaleReason | null;
  /** ISO creation time. */
  createdAt: string;
  /** ISO time of the last change. */
  updatedAt: string;
  /** Ordered history of the note. */
  history: ReviewNoteHistoryEntry[];
  /** Original timestamp text for imported legacy notes. */
  migratedFromTimestamp: string | null;
  /** Whether an imported timestamp was ambiguous. */
  ambiguous: boolean;
  /** Ambiguity reasons joined by `; `, or null. */
  ambiguityReason: string | null;
}

/** Registry record of one registered draft. */
export interface ReviewDraftRecord {
  /** Draft id. */
  draftId: string;
  /** Variant label. */
  variantId: string;
  /** Resolved video file path. */
  videoPath: string;
  /** SHA-256 of the video file when registered. */
  fileSha256: string;
  /** Frame map file path relative to the edit folder. */
  frameMapFile: string;
  /** Source fingerprints the approval binds to. */
  sourceFingerprints: Record<string, string>;
  /** Named segment spans the approval binds to. */
  segments: Record<string, ReviewSegment>;
  /** Crop configuration the approval binds to. */
  crop: ReviewCrop | null;
  /** ISO registration time. */
  registeredAt: string;
}

/** One note's frame snapshot inside an approval. */
export interface ReviewApprovalNoteFrame {
  /** Frame index the note pointed at when approved. */
  frameIndex: number;
  /** Frame content hash when approved, or null if the frame was missing. */
  contentHash: string | null;
}

/** A reviewer's approval snapshot for one variant. */
export interface ReviewApproval {
  /** Variant label the approval belongs to. */
  variantId: string;
  /** Draft approved. */
  draftId: string;
  /** Reviewer actor recorded. */
  approvedBy: string;
  /** ISO approval time. */
  approvedAt: string;
  /** Whole-file render SHA-256 approved. */
  renderFingerprint: string;
  /** Source fingerprints approved. */
  sourceFingerprints: Record<string, string>;
  /** Segment fingerprints approved. */
  segmentFingerprints: Record<string, string>;
  /** Crop configuration approved. */
  crop: ReviewCrop | null;
  /** Note-frame snapshot approved. */
  noteFrames: Record<string, ReviewApprovalNoteFrame>;
}

/** Result of checking one approval against current state. */
export interface ReviewApprovalStatus {
  /** True when nothing in the snapshot changed. */
  valid: boolean;
  /** Named invalidation reasons, empty when valid. */
  reasons: string[];
}

/**
 * Current state one approval is compared with in
 * {@link evaluateApprovalInvalidation}.
 */
export interface ReviewApprovalCurrentState {
  /** True when the render file is missing or unreadable. */
  renderMissing?: boolean;
  /** Current whole-file render SHA-256. */
  renderFingerprint?: string;
  /** Current source fingerprints. */
  sourceFingerprints?: Record<string, string>;
  /** Current segment fingerprints. */
  segmentFingerprints?: Record<string, string>;
  /** Current crop configuration. */
  crop?: ReviewCrop | null;
  /** Current note-frame snapshot keyed by note id. */
  noteFrames?: Record<string, ReviewApprovalNoteFrame>;
}

/** The whole `review_notes.json` document. */
export interface ReviewNotesDocument {
  /** Document format version. */
  schemaVersion: 1;
  /** Registered drafts keyed by draft id. */
  drafts: Record<string, ReviewDraftRecord>;
  /** All review notes in creation order. */
  notes: ReviewNote[];
  /** Saved approvals keyed by variant id. */
  approvals: Record<string, ReviewApproval>;
  /** Latest registered draft id per variant. */
  latestDraftByVariant: Record<string, string>;
  /** Latest shared-body fingerprint across variants, when any. */
  currentSharedBody: string | null;
}

/** Options for {@link ReviewNotesStore}. */
export interface ReviewNotesStoreOptions {
  /** Clock seam returning ISO timestamps; defaults to the system clock. */
  now?: () => string;
}

/** Input to {@link ReviewNotesStore.registerDraft}. */
export interface RegisterReviewDraftInput {
  /** Unique draft id. */
  draftId: string;
  /** Variant label such as `A` or `B`. */
  variantId: string;
  /** Video or proxy path the draft represents. */
  videoPath: string;
  /** Frame rate, when the store builds the frame map from hashes. */
  rate?: Rate;
  /** Per-frame content hashes, when the store builds the frame map. */
  frameHashes?: readonly string[];
  /** Pre-built frame map, when the caller already measured it. */
  frameMap?: ReviewFrameMap;
  /** Optional source fingerprints for approval invalidation. */
  sourceFingerprints?: Record<string, string>;
  /** Optional named segment spans for approval invalidation. */
  segments?: Record<string, ReviewSegment>;
  /** Optional crop configuration for approval invalidation. */
  crop?: ReviewCrop | null;
  /** Reuse an existing draft id with a different video fingerprint. */
  overwrite?: boolean;
}

/** Input to {@link ReviewNotesStore.addNote}. */
export interface AddReviewNoteInput {
  /** Registered draft id. */
  draftId: string;
  /** Zero-based decoded frame index. */
  frameIndex: number;
  /** Note text; blank text is refused. */
  text: string;
  /** Variant override; defaults to the draft's variant. */
  variantId?: string;
  /** Explicit segment name; inferred from draft segments when omitted. */
  segment?: string;
  /** Explicit line id; resolved from the timeline when omitted. */
  lineId?: string | null;
  /** Explicit shot id; resolved from the timeline when omitted. */
  shotId?: string | null;
  /** Normalized frame region. */
  region?: ReviewRegion | null;
  /** Parsed timeline or captions JSON used to resolve line and shot. */
  timeline?: unknown;
  /** Author recorded in history. */
  author?: string;
}

/** Options for note resolve/reopen transitions. */
export interface NoteTransitionOptions {
  /** Author recorded in history. */
  actor?: string;
  /** Optional comment attached to the transition. */
  comment?: string;
}

/** Options for {@link ReviewNotesStore.approveDraft}. */
export interface ApprovalOptions {
  /** Reviewer actor recorded on the approval. */
  actor?: string;
}

/** Filter for {@link ReviewNotesStore.listNotes}. */
export interface ReviewNoteFilter {
  /** Keep only notes of this variant. */
  variantId?: string;
  /** Keep only notes with this status. */
  status?: ReviewNoteStatus;
  /** Keep only notes of this draft. */
  draftId?: string;
}

/** One legacy timestamp note to import. */
export interface TimestampNoteInput {
  /** Timestamp text: seconds, `mm:ss.ff` or `hh:mm:ss:ff`. */
  timestamp: string;
  /** Note text. */
  text: string;
}

/** Options for {@link ReviewNotesStore.importTimestampNotes}. */
export interface ImportTimestampsOptions {
  /** Parsed timeline or captions JSON used to resolve line and shot. */
  timeline?: unknown;
  /** Author recorded in history; defaults to `migration`. */
  author?: string;
}

/** Parsed timestamp result from {@link parseTimestampToSeconds}. */
export interface ParsedTimestamp {
  /** Timestamp in seconds. */
  seconds: number;
  /** True when the spelling is ambiguous (centiseconds vs frames). */
  ambiguous: boolean;
  /** Human-readable ambiguity reason, or null. */
  ambiguityReason: string | null;
}

/** Frame lookup result from {@link lookupFrameBySeconds}. */
export interface FrameLookup {
  /** Nearest decoded frame index. */
  frameIndex: number;
  /** True when the time sits near a frame boundary or outside range. */
  ambiguous: boolean;
  /** Human-readable ambiguity reason, or null. */
  ambiguityReason: string | null;
}

/** Resolved timeline location of one frame from {@link resolveLineAndShot}. */
export interface TimelineLocation {
  /** Line or segment id, or null when unmatched. */
  lineId: string | null;
  /** Shot id, or null when unmatched. */
  shotId: string | null;
}

/** Extras carried only by imported timestamp notes. */
interface ImportedNoteExtras {
  /** Original timestamp text. */
  migratedFromTimestamp: string;
  /** Whether the timestamp was ambiguous. */
  ambiguous: boolean;
  /** Joined ambiguity reasons, or null. */
  ambiguityReason: string | null;
}

/**
 * Builds a throwable review finding with the registered code and docs.
 *
 * @param code - One of the `CR-E74xx` review codes.
 * @param message - One sentence naming what is wrong.
 * @param hint - One sentence naming the fix.
 * @param data - Machine-readable context, when any.
 * @param cause - Underlying error, when wrapping one.
 * @returns The CutroomError to throw.
 */
function reviewError(
  code: ReviewFindingCode,
  message: string,
  hint: string,
  data?: Record<string, unknown>,
  cause?: unknown,
): CutroomError {
  const built = finding(code, {
    message,
    hint,
    ...(data === undefined ? {} : { data }),
  });
  return cause === undefined ? new CutroomError(built) : new CutroomError(built, { cause });
}

/**
 * Checks whether one value is a plain JSON object.
 *
 * @param value - Value to inspect.
 * @returns True when it is a non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Reads the `code` property of a caught error, when present.
 *
 * @param error - Caught value.
 * @returns The string code such as `ENOENT`, or undefined.
 */
function errorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = error.code;
    return typeof code === 'string' ? code : undefined;
  }
  return undefined;
}

/**
 * Waits for a short retry delay.
 *
 * @param milliseconds - Delay in milliseconds.
 * @returns A promise resolved after the delay.
 */
function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => {
    setTimeout(resolveDelay, milliseconds);
  });
}

/**
 * Snapshot of one review-notes lock file, used to check its lease and
 * to verify a takeover or release still targets the same bytes.
 */
interface ReviewLockSnapshot {
  /** Raw file contents. */
  raw: string;
  /** Ownership token from the JSON payload when present. */
  token: string | undefined;
  /** Holder pid from the JSON payload when present. */
  pid: number | undefined;
  /** Last heartbeat time as file mtime in milliseconds. */
  mtimeMs: number;
}

/**
 * Reads a lock file's contents, owner fields and mtime. A missing file
 * returns null so callers can retry their exclusive create.
 *
 * @param lockPath - Lock file path.
 * @returns The snapshot, or null when the file is absent or unreadable.
 */
async function readReviewLockSnapshot(lockPath: string): Promise<ReviewLockSnapshot | null> {
  try {
    const info = await stat(lockPath);
    const raw = await readFile(lockPath, 'utf8');
    let token: string | undefined;
    let pid: number | undefined;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (isRecord(parsed)) {
        if (typeof parsed.token === 'string') {
          token = parsed.token;
        }
        if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
          pid = parsed.pid;
        }
      }
    } catch {
      // Legacy or hand-written lock files carry no JSON owner; the
      // lease mtime still decides when they are stale.
    }
    return { raw, token, pid, mtimeMs: info.mtimeMs };
  } catch {
    return null;
  }
}

/**
 * Checks whether a lock process id still exists.
 *
 * @param pid - Process id recorded in a lock payload.
 * @returns True when the process exists (including without signal
 *   permission); false when the kernel reports no such process.
 */
function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === 'EPERM';
  }
}

/**
 * Checks whether a lock snapshot is past its lease or belongs to a
 * dead process.
 *
 * @param snapshot - Lock snapshot to judge.
 * @returns True when the lock can be reclaimed.
 */
function isReviewLockStale(snapshot: ReviewLockSnapshot): boolean {
  if (Date.now() - snapshot.mtimeMs > LOCK_STALE_MS) {
    return true;
  }
  return snapshot.pid !== undefined && !processIsAlive(snapshot.pid);
}

/**
 * Atomically moves a lock file aside, verifies it still matches the
 * snapshot that authorized removal, and only then deletes it. A file
 * replaced between snapshot and rename is linked back without
 * overwriting any newer lock at the path.
 *
 * @param lockPath - Lock path to remove conditionally.
 * @param expected - Snapshot that authorized the removal.
 * @param requireStale - When true, also require the moved file to be
 *   stale at removal time (a holder may have refreshed its lease).
 * @returns True when the matching lock was removed.
 */
async function removeLockIfUnchanged(
  lockPath: string,
  expected: ReviewLockSnapshot,
  requireStale: boolean,
): Promise<boolean> {
  const quarantinePath = `${lockPath}.${String(process.pid)}.${randomUUID()}.old`;
  try {
    await rename(lockPath, quarantinePath);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return false;
    }
    throw error;
  }
  const moved = await readReviewLockSnapshot(quarantinePath);
  const matches =
    moved !== null &&
    moved.raw === expected.raw &&
    moved.token === expected.token &&
    (!requireStale || isReviewLockStale(moved));
  if (matches) {
    await rm(quarantinePath, { force: true }).catch(() => undefined);
    return true;
  }
  // Another process replaced the path after our snapshot: restore its
  // lock without overwriting a newer one that may now exist.
  await link(quarantinePath, lockPath).catch(() => undefined);
  await rm(quarantinePath, { force: true }).catch(() => undefined);
  return false;
}

/**
 * Rounds a number to a fixed number of decimals without trailing zeros.
 *
 * @param value - Number to round.
 * @param digits - Decimal places to keep.
 * @returns The rounded number.
 */
function roundDecimal(value: number, digits: number): number {
  return Number(value.toFixed(digits));
}

/**
 * Builds a corrupt-file error for a parsed boundary value.
 *
 * @param source - File path or label named in the message.
 * @param detail - What is wrong with the value.
 * @returns The `CR-E7401` error.
 */
function corruptError(source: string, detail: string): CutroomError {
  return reviewError(
    REVIEW_CORRUPT_CODE,
    `Review notes or frame map data is invalid in ${source}: ${detail}`,
    'Fix or delete the unreadable review notes or frame map file, then register the draft again.',
    { path: source },
  );
}

/**
 * Requires one value to be an object at a file boundary.
 *
 * @param value - Parsed value.
 * @param source - File path named in errors.
 * @param field - Field name or path.
 * @returns The record.
 */
function requireRecord(value: unknown, source: string, field: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw corruptError(source, `${field} must be an object.`);
  }
  return value;
}

/**
 * Requires one string field at a file boundary.
 *
 * @param record - Owning record.
 * @param field - Field name.
 * @param source - File path named in errors.
 * @returns The string value.
 */
function requireStringField(
  record: Record<string, unknown>,
  field: string,
  source: string,
): string {
  const value = record[field];
  if (typeof value !== 'string') {
    throw corruptError(source, `${field} must be a string.`);
  }
  return value;
}

/**
 * Requires one nullable string field at a file boundary.
 *
 * @param record - Owning record.
 * @param field - Field name.
 * @param source - File path named in errors.
 * @returns The string value or null.
 */
function requireNullableStringField(
  record: Record<string, unknown>,
  field: string,
  source: string,
): string | null {
  const value = record[field];
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    throw corruptError(source, `${field} must be a string or null.`);
  }
  return value;
}

/**
 * Requires one finite number field at a file boundary.
 *
 * @param record - Owning record.
 * @param field - Field name.
 * @param source - File path named in errors.
 * @returns The finite number.
 */
function requireNumberField(
  record: Record<string, unknown>,
  field: string,
  source: string,
): number {
  const value = record[field];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw corruptError(source, `${field} must be a finite number.`);
  }
  return value;
}

/**
 * Requires one integer field at or above a minimum at a file boundary.
 *
 * @param record - Owning record.
 * @param field - Field name.
 * @param source - File path named in errors.
 * @param minimum - Smallest accepted integer.
 * @returns The integer value.
 */
function requireIntegerField(
  record: Record<string, unknown>,
  field: string,
  source: string,
  minimum: number,
): number {
  const value = requireNumberField(record, field, source);
  if (!Number.isInteger(value) || value < minimum) {
    throw corruptError(source, `${field} must be a whole number at least ${String(minimum)}.`);
  }
  return value;
}

/**
 * Requires one boolean field at a file boundary.
 *
 * @param record - Owning record.
 * @param field - Field name.
 * @param source - File path named in errors.
 * @returns The boolean value.
 */
function requireBooleanField(
  record: Record<string, unknown>,
  field: string,
  source: string,
): boolean {
  const value = record[field];
  if (typeof value !== 'boolean') {
    throw corruptError(source, `${field} must be a boolean.`);
  }
  return value;
}

/**
 * Requires one enum string field at a file boundary.
 *
 * @param record - Owning record.
 * @param field - Field name.
 * @param source - File path named in errors.
 * @param allowed - Accepted values.
 * @returns The accepted value.
 */
function requireEnumField<T extends string>(
  record: Record<string, unknown>,
  field: string,
  source: string,
  allowed: readonly T[],
): T {
  const value = record[field];
  if (typeof value === 'string') {
    const found = allowed.find((candidate) => candidate === value);
    if (found !== undefined) {
      return found;
    }
  }
  throw corruptError(source, `${field} must be one of ${allowed.join(', ')}.`);
}

/**
 * Requires one record of string values at a file boundary.
 *
 * @param record - Owning record.
 * @param field - Field name.
 * @param source - File path named in errors.
 * @returns A fresh record with string values.
 */
function requireStringRecord(
  record: Record<string, unknown>,
  field: string,
  source: string,
): Record<string, string> {
  const value = record[field];
  if (!isRecord(value)) {
    throw corruptError(source, `${field} must be an object of strings.`);
  }
  const entries: [string, string][] = [];
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string') {
      throw corruptError(source, `${field}.${key} must be a string.`);
    }
    entries.push([key, item]);
  }
  return Object.fromEntries(entries);
}

/**
 * Validates one content hash text at a file boundary.
 *
 * @param value - Hash text.
 * @param source - File path named in errors.
 * @param field - Field name.
 * @returns The hash text.
 */
function requireHash(value: string, source: string, field: string): string {
  if (!SHA256_PATTERN.test(value)) {
    throw corruptError(source, `${field} must be a lowercase SHA-256 hex digest.`);
  }
  return value;
}

/**
 * Parses one normalized region from a stored file.
 *
 * @param value - Raw region value.
 * @param source - File path named in errors.
 * @param field - Field name.
 * @returns The region.
 */
function parseStoredRegion(value: unknown, source: string, field: string): ReviewRegion {
  const record = requireRecord(value, source, field);
  const region: ReviewRegion = {
    x: requireNumberField(record, 'x', source),
    y: requireNumberField(record, 'y', source),
    width: requireNumberField(record, 'width', source),
    height: requireNumberField(record, 'height', source),
  };
  if (
    region.x < 0 ||
    region.y < 0 ||
    region.width <= 0 ||
    region.height <= 0 ||
    region.x + region.width > 1 + 1e-6 ||
    region.y + region.height > 1 + 1e-6
  ) {
    throw corruptError(source, `${field} is not a valid normalized region.`);
  }
  return region;
}

/**
 * Parses one nullable region from a stored file.
 *
 * @param value - Raw region value.
 * @param source - File path named in errors.
 * @param field - Field name.
 * @returns The region or null.
 */
function parseNullableRegion(value: unknown, source: string, field: string): ReviewRegion | null {
  return value === null ? null : parseStoredRegion(value, source, field);
}

/**
 * Parses one nullable crop from a stored file.
 *
 * @param value - Raw crop value.
 * @param source - File path named in errors.
 * @param field - Field name.
 * @returns The crop or null.
 */
function parseNullableCrop(value: unknown, source: string, field: string): ReviewCrop | null {
  if (value === null) {
    return null;
  }
  const record = requireRecord(value, source, field);
  return {
    x: requireNumberField(record, 'x', source),
    y: requireNumberField(record, 'y', source),
    width: requireNumberField(record, 'width', source),
    height: requireNumberField(record, 'height', source),
  };
}

/**
 * Parses one nullable segment range tuple from a stored file.
 *
 * @param value - Raw range value.
 * @param source - File path named in errors.
 * @param field - Field name.
 * @returns The tuple or null.
 */
function parseSegmentRange(value: unknown, source: string, field: string): [number, number] | null {
  if (value === null) {
    return null;
  }
  if (!Array.isArray(value) || value.length !== 2) {
    throw corruptError(source, `${field} must be a two-number range or null.`);
  }
  const start: unknown = value[0];
  const end: unknown = value[1];
  if (
    typeof start !== 'number' ||
    typeof end !== 'number' ||
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end < start
  ) {
    throw corruptError(source, `${field} must hold whole frame bounds.`);
  }
  return [start, end];
}

/**
 * Parses one stored frame map file.
 *
 * @param raw - Parsed JSON value.
 * @param source - File path named in errors.
 * @returns The validated frame map.
 */
function parseReviewFrameMap(raw: unknown, source: string): ReviewFrameMap {
  const record = requireRecord(raw, source, 'frame map');
  if (record.version !== 1) {
    throw corruptError(source, 'version must be 1.');
  }
  const rateRecord = requireRecord(record.rate, source, 'rate');
  const rate: Rate = {
    num: requireIntegerField(rateRecord, 'num', source, 1),
    den: requireIntegerField(rateRecord, 'den', source, 1),
  };
  const frameCount = requireIntegerField(record, 'frameCount', source, 1);
  const framesRaw = record.frames;
  if (!Array.isArray(framesRaw) || framesRaw.length !== frameCount) {
    throw corruptError(source, 'frames must hold one entry per frame in frameCount.');
  }
  const frames: ReviewFrame[] = [];
  framesRaw.forEach((item, index) => {
    const frameRecord = requireRecord(item, source, `frames[${String(index)}]`);
    const frame = requireIntegerField(frameRecord, 'frame', source, 0);
    if (frame !== index) {
      throw corruptError(source, `frames[${String(index)}].frame must equal ${String(index)}.`);
    }
    const seconds = requireNumberField(frameRecord, 'seconds', source);
    if (seconds < 0) {
      throw corruptError(source, `frames[${String(index)}].seconds must not be negative.`);
    }
    const contentHash = requireHash(
      requireStringField(frameRecord, 'contentHash', source),
      source,
      `frames[${String(index)}].contentHash`,
    );
    frames.push({ frame, seconds, contentHash });
  });
  const fileSha256 = requireHash(
    requireStringField(record, 'fileSha256', source),
    source,
    'fileSha256',
  );
  return {
    version: 1,
    draftId: requireStringField(record, 'draftId', source),
    variantId: requireStringField(record, 'variantId', source),
    videoPath: requireStringField(record, 'videoPath', source),
    rate,
    frameCount,
    fileSha256,
    frames,
  };
}

/**
 * Parses one stored history entry.
 *
 * @param raw - Raw history entry.
 * @param source - File path named in errors.
 * @param field - Field name.
 * @returns The history entry.
 */
function parseHistoryEntry(raw: unknown, source: string, field: string): ReviewNoteHistoryEntry {
  const record = requireRecord(raw, source, field);
  const action = requireEnumField(record, 'action', source, [
    'created',
    'resolved',
    'reopened',
  ] as const);
  const status = requireEnumField(record, 'status', source, NOTE_STATUSES);
  const comment = record.comment;
  if (comment !== undefined && typeof comment !== 'string') {
    throw corruptError(source, `${field}.comment must be a string when present.`);
  }
  return {
    action,
    at: requireStringField(record, 'at', source),
    by: requireStringField(record, 'by', source),
    status,
    ...(comment === undefined ? {} : { comment }),
  };
}

/**
 * Parses one stored note.
 *
 * @param raw - Raw note object.
 * @param source - File path named in errors.
 * @param index - Position in the notes array.
 * @returns The validated note.
 */
function parseNote(raw: unknown, source: string, index: number): ReviewNote {
  const field = `notes[${String(index)}]`;
  const record = requireRecord(raw, source, field);
  const historyRaw = record.history;
  if (!Array.isArray(historyRaw)) {
    throw corruptError(source, `${field}.history must be an array.`);
  }
  const history = historyRaw.map((entry, entryIndex) =>
    parseHistoryEntry(entry, source, `${field}.history[${String(entryIndex)}]`),
  );
  return {
    id: requireStringField(record, 'id', source),
    draftId: requireStringField(record, 'draftId', source),
    variantId: requireStringField(record, 'variantId', source),
    segment: requireStringField(record, 'segment', source),
    segmentRange: parseSegmentRange(record.segmentRange, source, `${field}.segmentRange`),
    frameIndex: requireIntegerField(record, 'frameIndex', source, 0),
    seconds: requireNumberField(record, 'seconds', source),
    contentHash: requireHash(
      requireStringField(record, 'contentHash', source),
      source,
      `${field}.contentHash`,
    ),
    currentContentHash:
      record.currentContentHash === null
        ? null
        : requireHash(
            requireStringField(record, 'currentContentHash', source),
            source,
            `${field}.currentContentHash`,
          ),
    lineId: requireNullableStringField(record, 'lineId', source),
    shotId: requireNullableStringField(record, 'shotId', source),
    region: parseNullableRegion(record.region, source, `${field}.region`),
    text: requireStringField(record, 'text', source),
    status: requireEnumField(record, 'status', source, NOTE_STATUSES),
    stale: requireBooleanField(record, 'stale', source),
    staleReason:
      record.staleReason === null
        ? null
        : requireEnumField(record, 'staleReason', source, STALE_REASONS),
    createdAt: requireStringField(record, 'createdAt', source),
    updatedAt: requireStringField(record, 'updatedAt', source),
    history,
    migratedFromTimestamp: requireNullableStringField(record, 'migratedFromTimestamp', source),
    ambiguous: requireBooleanField(record, 'ambiguous', source),
    ambiguityReason: requireNullableStringField(record, 'ambiguityReason', source),
  };
}

/**
 * Parses one stored segment record.
 *
 * @param raw - Raw segment value.
 * @param source - File path named in errors.
 * @param field - Field name.
 * @returns The segment.
 */
function parseStoredSegment(raw: unknown, source: string, field: string): ReviewSegment {
  const record = requireRecord(raw, source, field);
  const startFrame = requireIntegerField(record, 'startFrame', source, 0);
  const endFrame = requireIntegerField(record, 'endFrame', source, 0);
  if (endFrame <= startFrame) {
    throw corruptError(source, `${field}.endFrame must be after startFrame.`);
  }
  const fingerprint = record.fingerprint;
  if (fingerprint !== undefined && typeof fingerprint !== 'string') {
    throw corruptError(source, `${field}.fingerprint must be a string when present.`);
  }
  return {
    startFrame,
    endFrame,
    ...(fingerprint === undefined ? {} : { fingerprint }),
  };
}

/**
 * Parses one stored draft record.
 *
 * @param raw - Raw draft object.
 * @param source - File path named in errors.
 * @param draftId - Key the draft is stored under.
 * @returns The validated draft record.
 */
function parseDraft(raw: unknown, source: string, draftId: string): ReviewDraftRecord {
  const field = `drafts.${draftId}`;
  const record = requireRecord(raw, source, field);
  const segmentsRaw = record.segments;
  if (!isRecord(segmentsRaw)) {
    throw corruptError(source, `${field}.segments must be an object.`);
  }
  const segmentEntries: [string, ReviewSegment][] = [];
  for (const [name, value] of Object.entries(segmentsRaw)) {
    segmentEntries.push([name, parseStoredSegment(value, source, `${field}.segments.${name}`)]);
  }
  return {
    draftId: requireStringField(record, 'draftId', source),
    variantId: requireStringField(record, 'variantId', source),
    videoPath: requireStringField(record, 'videoPath', source),
    fileSha256: requireHash(
      requireStringField(record, 'fileSha256', source),
      source,
      `${field}.fileSha256`,
    ),
    frameMapFile: requireStringField(record, 'frameMapFile', source),
    sourceFingerprints: requireStringRecord(record, 'sourceFingerprints', source),
    segments: Object.fromEntries(segmentEntries),
    crop: parseNullableCrop(record.crop, source, `${field}.crop`),
    registeredAt: requireStringField(record, 'registeredAt', source),
  };
}

/**
 * Parses one stored note-frame snapshot.
 *
 * @param raw - Raw snapshot value.
 * @param source - File path named in errors.
 * @param field - Field name.
 * @returns The snapshot.
 */
function parseApprovalNoteFrame(
  raw: unknown,
  source: string,
  field: string,
): ReviewApprovalNoteFrame {
  const record = requireRecord(raw, source, field);
  const contentHashValue = record.contentHash;
  const contentHash =
    contentHashValue === null
      ? null
      : requireHash(
          requireStringField(record, 'contentHash', source),
          source,
          `${field}.contentHash`,
        );
  return {
    frameIndex: requireIntegerField(record, 'frameIndex', source, 0),
    contentHash,
  };
}

/**
 * Parses one stored approval record.
 *
 * @param raw - Raw approval object.
 * @param source - File path named in errors.
 * @param variantId - Key the approval is stored under.
 * @returns The validated approval.
 */
function parseApproval(raw: unknown, source: string, variantId: string): ReviewApproval {
  const field = `approvals.${variantId}`;
  const record = requireRecord(raw, source, field);
  const noteFramesRaw = record.noteFrames;
  if (!isRecord(noteFramesRaw)) {
    throw corruptError(source, `${field}.noteFrames must be an object.`);
  }
  const noteFrameEntries: [string, ReviewApprovalNoteFrame][] = [];
  for (const [noteId, value] of Object.entries(noteFramesRaw)) {
    noteFrameEntries.push([
      noteId,
      parseApprovalNoteFrame(value, source, `${field}.noteFrames.${noteId}`),
    ]);
  }
  return {
    variantId: requireStringField(record, 'variantId', source),
    draftId: requireStringField(record, 'draftId', source),
    approvedBy: requireStringField(record, 'approvedBy', source),
    approvedAt: requireStringField(record, 'approvedAt', source),
    renderFingerprint: requireHash(
      requireStringField(record, 'renderFingerprint', source),
      source,
      `${field}.renderFingerprint`,
    ),
    sourceFingerprints: requireStringRecord(record, 'sourceFingerprints', source),
    segmentFingerprints: requireStringRecord(record, 'segmentFingerprints', source),
    crop: parseNullableCrop(record.crop, source, `${field}.crop`),
    noteFrames: Object.fromEntries(noteFrameEntries),
  };
}

/**
 * Parses and validates one whole review notes document at the file
 * boundary, rebuilding plain objects so unknown keys never survive.
 *
 * @param raw - Parsed JSON value.
 * @param source - File path named in errors.
 * @returns The validated document.
 */
function parseReviewNotesDocument(raw: unknown, source: string): ReviewNotesDocument {
  const record = requireRecord(raw, source, 'document');
  if (record.schemaVersion !== 1) {
    throw corruptError(source, 'schemaVersion must be 1.');
  }
  const draftsRaw = record.drafts;
  if (!isRecord(draftsRaw)) {
    throw corruptError(source, 'drafts must be an object.');
  }
  const draftEntries: [string, ReviewDraftRecord][] = [];
  for (const [draftId, value] of Object.entries(draftsRaw)) {
    draftEntries.push([draftId, parseDraft(value, source, draftId)]);
  }
  const notesRaw = record.notes;
  if (!Array.isArray(notesRaw)) {
    throw corruptError(source, 'notes must be an array.');
  }
  const notes = notesRaw.map((item, index) => parseNote(item, source, index));
  const approvalsRaw = record.approvals;
  if (!isRecord(approvalsRaw)) {
    throw corruptError(source, 'approvals must be an object.');
  }
  const approvalEntries: [string, ReviewApproval][] = [];
  for (const [variantId, value] of Object.entries(approvalsRaw)) {
    approvalEntries.push([variantId, parseApproval(value, source, variantId)]);
  }
  return {
    schemaVersion: 1,
    drafts: Object.fromEntries(draftEntries),
    notes,
    approvals: Object.fromEntries(approvalEntries),
    latestDraftByVariant: requireStringRecord(record, 'latestDraftByVariant', source),
    currentSharedBody: requireNullableStringField(record, 'currentSharedBody', source),
  };
}

/**
 * Streams one file through SHA-256 without holding it in memory.
 *
 * @param filePath - File to hash.
 * @returns The lowercase hex SHA-256.
 * @throws {CutroomError} CR-E7402 when the file cannot be read.
 */
async function hashVideoFile(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  try {
    await pipeline(createReadStream(filePath), hash);
    return hash.digest('hex');
  } catch (error) {
    throw reviewError(
      REVIEW_INPUT_CODE,
      `The draft video could not be read: ${filePath}.`,
      'Check the video path exists and is readable, then register the draft again.',
      { path: filePath },
      error,
    );
  }
}

/**
 * Builds one frame map from measured frame content hashes.
 *
 * @param input - Draft ids, video path, rate, hashes and file hash.
 * @returns The frame map.
 * @throws {CutroomError} CR-E7402 for empty hashes, a malformed hash,
 *   an empty id or an invalid rate.
 */
export function createReviewFrameMap(input: CreateReviewFrameMapInput): ReviewFrameMap {
  if (input.draftId.trim() === '' || input.variantId.trim() === '') {
    throw reviewError(
      REVIEW_INPUT_CODE,
      'A review frame map needs a non-empty draft id and variant id.',
      'Pass the draft id and variant id that name the draft.',
      { draftId: input.draftId, variantId: input.variantId },
    );
  }
  if (input.videoPath.trim() === '') {
    throw reviewError(
      REVIEW_INPUT_CODE,
      'A review frame map needs the video path it was measured from.',
      'Pass the draft video path when building the frame map.',
      {},
    );
  }
  if (!SHA256_PATTERN.test(input.fileSha256)) {
    throw reviewError(
      REVIEW_INPUT_CODE,
      `The frame map file hash must be a lowercase SHA-256 hex digest; got ${input.fileSha256}.`,
      'Hash the draft video file with SHA-256 and pass the digest.',
      { field: 'fileSha256' },
    );
  }
  try {
    frameToSeconds(toFrame(0), input.rate);
  } catch (error) {
    throw reviewError(
      REVIEW_INPUT_CODE,
      `The frame map rate is invalid: ${String(input.rate.num)}/${String(input.rate.den)}.`,
      'Pass a positive integer rational frame rate such as 30/1.',
      { field: 'rate' },
      error,
    );
  }
  if (input.frameHashes.length === 0) {
    throw reviewError(
      REVIEW_INPUT_CODE,
      'A review frame map needs at least one frame hash.',
      'Measure the draft frame hashes before building its frame map.',
      { field: 'frameHashes' },
    );
  }
  const frames: ReviewFrame[] = [];
  input.frameHashes.forEach((contentHash, index) => {
    if (!SHA256_PATTERN.test(contentHash)) {
      throw reviewError(
        REVIEW_INPUT_CODE,
        `Frame ${String(index)} hash must be a lowercase SHA-256 hex digest.`,
        'Pass one SHA-256 content hash per decoded frame in frame order.',
        { field: 'frameHashes', frame: index },
      );
    }
    frames.push({
      frame: index,
      seconds: roundDecimal(frameToSeconds(toFrame(index), input.rate), 6),
      contentHash,
    });
  });
  return {
    version: 1,
    draftId: input.draftId,
    variantId: input.variantId,
    videoPath: input.videoPath,
    rate: { num: input.rate.num, den: input.rate.den },
    frameCount: frames.length,
    fileSha256: input.fileSha256,
    frames,
  };
}

/**
 * Returns a fresh, empty review notes document.
 *
 * @returns The empty document.
 */
export function emptyReviewNotesDocument(): ReviewNotesDocument {
  return {
    schemaVersion: 1,
    drafts: {},
    notes: [],
    approvals: {},
    latestDraftByVariant: {},
    currentSharedBody: null,
  };
}

/**
 * Reads and validates an explicit review notes file.
 *
 * @param filePath - Path of the `review_notes.json` file.
 * @returns The parsed document.
 * @throws {CutroomError} CR-E7401 when the file is missing or invalid;
 *   CR-E7404 when it cannot be read for another reason.
 */
export async function readReviewNotesDocument(filePath: string): Promise<ReviewNotesDocument> {
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      throw reviewError(
        REVIEW_CORRUPT_CODE,
        `Review notes file not found: ${filePath}.`,
        'Check the notes path is the edit folder review_notes.json file.',
        { path: filePath },
        error,
      );
    }
    throw reviewError(
      REVIEW_IO_CODE,
      `Could not read the review notes file: ${filePath}.`,
      'Check the file is readable, then run again.',
      { path: filePath },
      error,
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch (error) {
    throw reviewError(
      REVIEW_CORRUPT_CODE,
      `The review notes file at ${filePath} is not valid JSON.`,
      'Fix or delete review_notes.json, then run again.',
      { path: filePath },
      error,
    );
  }
  return parseReviewNotesDocument(raw, filePath);
}

/**
 * Normalizes a pixel box into fractions of its container, clamping the
 * box inside the container first.
 *
 * @param x - Left edge in pixels.
 * @param y - Top edge in pixels.
 * @param width - Box width in pixels.
 * @param height - Box height in pixels.
 * @param containerWidth - Container width in pixels.
 * @param containerHeight - Container height in pixels.
 * @returns Normalized region, rounded to 6 decimals.
 * @throws {CutroomError} CR-E7402 when the container is not positive or
 *   the box is empty after clamping.
 */
export function normalizeRegion(
  x: number,
  y: number,
  width: number,
  height: number,
  containerWidth: number,
  containerHeight: number,
): ReviewRegion {
  const values = [x, y, width, height, containerWidth, containerHeight];
  if (values.some((value) => !Number.isFinite(value))) {
    throw reviewError(
      REVIEW_INPUT_CODE,
      'Region and container values must be finite numbers.',
      'Pass pixel coordinates and positive container sizes.',
      {},
    );
  }
  if (containerWidth <= 0 || containerHeight <= 0) {
    throw reviewError(
      REVIEW_INPUT_CODE,
      'Container dimensions must be positive.',
      'Pass the rendered image width and height in pixels.',
      { containerWidth, containerHeight },
    );
  }
  const x0 = Math.max(0, Math.min(x, containerWidth));
  const y0 = Math.max(0, Math.min(y, containerHeight));
  const x1 = Math.max(0, Math.min(x + width, containerWidth));
  const y1 = Math.max(0, Math.min(y + height, containerHeight));
  if (x1 <= x0 || y1 <= y0) {
    throw reviewError(
      REVIEW_INPUT_CODE,
      'Region width and height must be positive inside the frame.',
      'Draw the region inside the frame with a positive width and height.',
      { x, y, width, height },
    );
  }
  return {
    x: roundDecimal(x0 / containerWidth, 6),
    y: roundDecimal(y0 / containerHeight, 6),
    width: roundDecimal((x1 - x0) / containerWidth, 6),
    height: roundDecimal((y1 - y0) / containerHeight, 6),
  };
}

/**
 * Converts a normalized region into pixel coordinates for any container.
 *
 * @param region - Normalized region in `[0, 1]`.
 * @param containerWidth - Target width in pixels.
 * @param containerHeight - Target height in pixels.
 * @returns Pixel rectangle rounded to 3 decimals.
 * @throws {CutroomError} CR-E7402 for a non-positive container or an
 *   out-of-range region.
 */
export function denormalizeRegion(
  region: ReviewRegion,
  containerWidth: number,
  containerHeight: number,
): ReviewCrop {
  if (
    !Number.isFinite(containerWidth) ||
    !Number.isFinite(containerHeight) ||
    containerWidth <= 0 ||
    containerHeight <= 0
  ) {
    throw reviewError(
      REVIEW_INPUT_CODE,
      'Container dimensions must be positive numbers.',
      'Pass the rendered image width and height in pixels.',
      { containerWidth, containerHeight },
    );
  }
  const values = [region.x, region.y, region.width, region.height];
  if (values.some((value) => !Number.isFinite(value))) {
    throw reviewError(
      REVIEW_INPUT_CODE,
      'Region values must be finite numbers.',
      'Pass a normalized region with finite x, y, width and height.',
      {},
    );
  }
  if (
    region.x < 0 ||
    region.y < 0 ||
    region.width <= 0 ||
    region.height <= 0 ||
    region.x + region.width > 1 + 1e-6 ||
    region.y + region.height > 1 + 1e-6
  ) {
    throw reviewError(
      REVIEW_INPUT_CODE,
      `Invalid normalized region: x=${String(region.x)}, y=${String(region.y)}, width=${String(region.width)}, height=${String(region.height)}.`,
      'Keep the normalized region inside the unit square with positive width and height.',
      { region },
    );
  }
  return {
    x: roundDecimal(region.x * containerWidth, 3),
    y: roundDecimal(region.y * containerHeight, 3),
    width: roundDecimal(region.width * containerWidth, 3),
    height: roundDecimal(region.height * containerHeight, 3),
  };
}

/**
 * Reads a finite number or a numeric string, falling back when invalid.
 *
 * @param value - Boundary value.
 * @param fallback - Value to use when absent or invalid.
 * @returns The finite number or fallback.
 */
function finiteNumberOr(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return fallback;
}

/**
 * Reads a non-empty string or null.
 *
 * @param value - Boundary value.
 * @returns The string, or null when absent or blank.
 */
function nonEmptyStringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/**
 * Resolves line and shot ids for one frame from either the Studio
 * timeline/captions shape or a Cutroom timeline document.
 *
 * @param timelineData - Parsed timeline, captions list, or null.
 * @param frameIndex - Zero-based frame index on the draft.
 * @returns Line and shot ids, either of which may be null.
 */
export function resolveLineAndShot(timelineData: unknown, frameIndex: number): TimelineLocation {
  if (timelineData === null || timelineData === undefined) {
    return { lineId: null, shotId: null };
  }
  if (Array.isArray(timelineData)) {
    for (const item of timelineData) {
      if (!isRecord(item)) {
        continue;
      }
      const f0 = Math.trunc(finiteNumberOr(item.f0, -1));
      const f1 = Math.trunc(finiteNumberOr(item.f1, -1));
      if (f0 <= frameIndex && frameIndex < f1) {
        const lineId = nonEmptyStringOrNull(item.line ?? item.seg ?? item.id);
        const shotId = nonEmptyStringOrNull(item.shot_id);
        return { lineId, shotId };
      }
    }
    return { lineId: null, shotId: null };
  }
  if (!isRecord(timelineData)) {
    return { lineId: null, shotId: null };
  }
  const segmentsValue = timelineData.segments ?? timelineData.lines;
  if (Array.isArray(segmentsValue)) {
    for (const segment of segmentsValue) {
      if (!isRecord(segment)) {
        continue;
      }
      const f0 = Math.trunc(finiteNumberOr(segment.f0, -1));
      const f1 = Math.trunc(finiteNumberOr(segment.f1, -1));
      if (f0 <= frameIndex && frameIndex < f1) {
        const lineId = nonEmptyStringOrNull(segment.line ?? segment.id);
        const shots = segment.shots;
        if (Array.isArray(shots)) {
          for (let index = 0; index < shots.length; index += 1) {
            const shot: unknown = shots[index];
            if (!isRecord(shot)) {
              continue;
            }
            const shotStart = Math.trunc(finiteNumberOr(shot.f0, -1));
            const shotEnd = Math.trunc(finiteNumberOr(shot.f1, -1));
            if (shotStart <= frameIndex && frameIndex < shotEnd) {
              const explicit = nonEmptyStringOrNull(shot.id);
              const shotId =
                explicit ??
                (lineId === null ? `shot_${String(index)}` : `${lineId}:shot_${String(index)}`);
              return { lineId, shotId };
            }
          }
        }
        return { lineId, shotId: null };
      }
    }
    return { lineId: null, shotId: null };
  }
  const tracks = timelineData.tracks;
  if (!isRecord(tracks)) {
    return { lineId: null, shotId: null };
  }
  const trackChildren = tracks.children;
  if (!Array.isArray(trackChildren)) {
    return { lineId: null, shotId: null };
  }
  const trackRecords = trackChildren.filter((child): child is Record<string, unknown> =>
    isRecord(child),
  );
  const videoTrack = trackRecords.find((track) => track.kind === 'Video') ?? trackRecords[0];
  if (videoTrack === undefined) {
    return { lineId: null, shotId: null };
  }
  const children = videoTrack.children;
  if (!Array.isArray(children)) {
    return { lineId: null, shotId: null };
  }
  let cursor = 0;
  for (const child of children) {
    if (!isRecord(child)) {
      continue;
    }
    const childType = child.type;
    if (childType === 'Clip') {
      const sourceRange = child.sourceRange;
      if (isRecord(sourceRange)) {
        const start = Math.trunc(finiteNumberOr(sourceRange.start, 0));
        const end = Math.trunc(finiteNumberOr(sourceRange.end, start));
        const duration = Math.max(0, end - start);
        if (cursor <= frameIndex && frameIndex < cursor + duration) {
          return {
            lineId: nonEmptyStringOrNull(child.name),
            shotId: nonEmptyStringOrNull(child.shotId),
          };
        }
        cursor += duration;
      }
    } else if (childType === 'Gap') {
      cursor += Math.max(0, Math.trunc(finiteNumberOr(child.durationFrames, 0)));
    }
    // Transitions overlap their neighbours and do not advance the cursor;
    // the declared cut timeline carries no transitions, so this simple
    // walk stays exact for the timeline the review page reads.
  }
  return { lineId: null, shotId: null };
}

/**
 * Parses a legacy review timestamp into seconds.
 *
 * @param raw - Timestamp text such as `12.5`, `12.5s`, `01:23.450` or
 *   `01:23.15`.
 * @param fps - Frame rate used for `:ff` frame fields and ambiguity.
 * @returns Seconds plus whether the spelling is ambiguous.
 * @throws {CutroomError} CR-E7402 for an unsupported timestamp or a
 *   non-positive frame rate.
 */
export function parseTimestampToSeconds(raw: string, fps: number): ParsedTimestamp {
  if (!Number.isFinite(fps) || fps <= 0) {
    throw reviewError(
      REVIEW_INPUT_CODE,
      `Frame rate must be a positive number; got ${String(fps)}.`,
      'Pass the draft frame rate in frames per second.',
      { fps },
    );
  }
  let text = raw.trim();
  if (text.endsWith('s')) {
    text = text.slice(0, -1).trim();
  }
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    return { seconds: Number(text), ambiguous: false, ambiguityReason: null };
  }
  const colonMatch = /^(?:(\d+):)?(\d+):(\d{1,2}):(\d{1,3})$/.exec(text);
  if (colonMatch !== null) {
    const hours = Number(colonMatch[1] ?? '0');
    const minutes = Number(colonMatch[2] ?? '0');
    const secondsPart = Number(colonMatch[3] ?? '0');
    const frames = Number(colonMatch[4] ?? '0');
    return {
      seconds: hours * 3600 + minutes * 60 + secondsPart + frames / fps,
      ambiguous: false,
      ambiguityReason: null,
    };
  }
  const dotMatch = /^(\d+):(\d{1,2})\.(\d+)$/.exec(text);
  if (dotMatch !== null) {
    const minutes = Number(dotMatch[1] ?? '0');
    const secondsPart = Number(dotMatch[2] ?? '0');
    const fraction = dotMatch[3] ?? '';
    const base = minutes * 60 + secondsPart;
    if (fraction.length === 2 && Number(fraction) < fps) {
      return {
        seconds: base + Number(fraction) / fps,
        ambiguous: true,
        ambiguityReason: `'${raw}' has 2-digit suffix: interpreted as frames at ${String(fps)} fps, could be centiseconds`,
      };
    }
    return { seconds: base + Number(`0.${fraction}`), ambiguous: false, ambiguityReason: null };
  }
  throw reviewError(
    REVIEW_INPUT_CODE,
    `Unsupported timestamp format: '${raw}'.`,
    'Write timestamps as seconds (12.5), frames (00:12.15) or mm:ss.frac (01:23.450).',
    { timestamp: raw },
  );
}

/**
 * Looks up the nearest decoded frame in a frame map for a time in
 * seconds, flagging timestamps outside the video and near frame
 * boundaries.
 *
 * @param frameMap - Frame map to search.
 * @param targetSeconds - Timestamp in seconds.
 * @param boundaryRatio - Fraction of one frame interval within which a
 *   near-midpoint timestamp is ambiguous; defaults to 0.15.
 * @returns Nearest frame and ambiguity details.
 * @throws {CutroomError} CR-E7401 for an empty map, CR-E7402 for a
 *   non-finite time or negative ratio.
 */
export function lookupFrameBySeconds(
  frameMap: ReviewFrameMap,
  targetSeconds: number,
  boundaryRatio = 0.15,
): FrameLookup {
  const firstEntry = frameMap.frames[0];
  const lastEntry = frameMap.frames[frameMap.frames.length - 1];
  if (firstEntry === undefined || lastEntry === undefined) {
    throw corruptError('frameMap', 'the frame map holds no frames.');
  }
  if (!Number.isFinite(targetSeconds)) {
    throw reviewError(
      REVIEW_INPUT_CODE,
      `Timestamp must be a finite number of seconds; got ${String(targetSeconds)}.`,
      'Pass the timestamp in seconds as a finite number.',
      { targetSeconds },
    );
  }
  if (!Number.isFinite(boundaryRatio) || boundaryRatio < 0) {
    throw reviewError(
      REVIEW_INPUT_CODE,
      'Boundary ratio must be a non-negative finite number.',
      'Pass a boundary ratio of at least 0.',
      { boundaryRatio },
    );
  }
  if (targetSeconds < firstEntry.seconds - 1e-6 || targetSeconds > lastEntry.seconds + 1e-6) {
    const clamped = targetSeconds < firstEntry.seconds ? firstEntry : lastEntry;
    return {
      frameIndex: clamped.frame,
      ambiguous: true,
      ambiguityReason: `timestamp ${targetSeconds.toFixed(3)}s is outside video range [${firstEntry.seconds.toFixed(3)}s, ${lastEntry.seconds.toFixed(3)}s]`,
    };
  }
  let best = firstEntry;
  let bestDistance = Math.abs(firstEntry.seconds - targetSeconds);
  let second: ReviewFrame | undefined;
  let secondDistance = Number.POSITIVE_INFINITY;
  for (const entry of frameMap.frames) {
    const distance = Math.abs(entry.seconds - targetSeconds);
    if (distance < bestDistance || (distance === bestDistance && entry.frame < best.frame)) {
      second = best;
      secondDistance = bestDistance;
      best = entry;
      bestDistance = distance;
    } else if (entry.frame !== best.frame && distance < secondDistance) {
      // The chosen best frame must never also become its own second
      // neighbour: exact timestamps (especially 0 s) and single-frame
      // maps would otherwise report a zero-distance boundary.
      second = entry;
      secondDistance = distance;
    }
  }
  if (second !== undefined) {
    const frameStep = frameMap.rate.den / frameMap.rate.num;
    if (Math.abs(secondDistance - bestDistance) <= boundaryRatio * frameStep) {
      return {
        frameIndex: best.frame,
        ambiguous: true,
        ambiguityReason: `timestamp ${targetSeconds.toFixed(4)}s sits near boundary between frame ${String(best.frame)} and ${String(second.frame)}`,
      };
    }
  }
  return { frameIndex: best.frame, ambiguous: false, ambiguityReason: null };
}

/**
 * Compares two crop configurations for equality.
 *
 * @param left - Approved crop or null.
 * @param right - Current crop or null.
 * @returns True when both carry the same rectangle.
 */
function sameCrop(left: ReviewCrop | null, right: ReviewCrop | null): boolean {
  if (left === null || right === null) {
    return left === right;
  }
  return (
    left.x === right.x &&
    left.y === right.y &&
    left.width === right.width &&
    left.height === right.height
  );
}

/**
 * Reads one own property from a string-keyed record. User-supplied
 * draft ids, variant ids and segment names can be prototype keys such
 * as `__proto__` or `constructor`, so inherited properties never count
 * as stored entries.
 *
 * @param record - Record to inspect.
 * @param key - Own key to read.
 * @returns The stored value, or undefined when the key is not own.
 */
function ownRecordValue<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/**
 * Writes one own data property on a string-keyed record. A plain
 * assignment for `__proto__` invokes the inherited prototype setter
 * and silently drops the value, so defineProperty is used instead.
 *
 * @param record - Record to update.
 * @param key - Own key to write.
 * @param value - Value to store.
 */
function setOwnRecordValue<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

/**
 * Compares two string fingerprint records and returns changed keys.
 *
 * @param approved - Approved record.
 * @param current - Current record.
 * @returns Sorted changed keys.
 */
function changedKeys(approved: Record<string, string>, current: Record<string, string>): string[] {
  const keys = new Set([...Object.keys(approved), ...Object.keys(current)]);
  return [...keys]
    .filter((key) => ownRecordValue(approved, key) !== ownRecordValue(current, key))
    .sort((left, right) => left.localeCompare(right));
}

/**
 * Evaluates which saved approvals remain valid against current render,
 * source, segment, crop and note-frame state.
 *
 * @param approvals - Saved approvals keyed by variant id.
 * @param currentVariants - Current state keyed by variant id.
 * @param currentSharedBody - Latest shared-body fingerprint, when any.
 * @returns One validity verdict and reason list per variant.
 */
export function evaluateApprovalInvalidation(
  approvals: Readonly<Record<string, ReviewApproval>>,
  currentVariants: Readonly<Record<string, ReviewApprovalCurrentState>>,
  currentSharedBody: string | null = null,
): Record<string, ReviewApprovalStatus> {
  const results: Record<string, ReviewApprovalStatus> = {};
  for (const [variantId, approval] of Object.entries(approvals)) {
    const reasons: string[] = [];
    const current = ownRecordValue(currentVariants, variantId);
    if (current === undefined) {
      setOwnRecordValue(results, variantId, { valid: false, reasons: ['variant_missing'] });
      continue;
    }
    if (current.renderMissing === true) {
      reasons.push('render_missing');
    } else if (approval.renderFingerprint !== (current.renderFingerprint ?? '')) {
      reasons.push('render_changed');
    }
    const approvedSources = approval.sourceFingerprints;
    const currentSources = current.sourceFingerprints ?? {};
    for (const key of changedKeys(approvedSources, currentSources)) {
      reasons.push(`source_changed:${key}`);
    }
    const approvedSegments = approval.segmentFingerprints;
    const currentSegments: Record<string, string> = { ...(current.segmentFingerprints ?? {}) };
    if (currentSharedBody !== null && Object.hasOwn(approvedSegments, 'body')) {
      currentSegments.body = currentSharedBody;
    }
    for (const key of changedKeys(approvedSegments, currentSegments)) {
      reasons.push(`segment_changed:${key}`);
    }
    if (!sameCrop(approval.crop, current.crop ?? null)) {
      reasons.push('crop_changed');
    }
    const approvedNoteFrames = approval.noteFrames;
    const currentNoteFrames = current.noteFrames ?? {};
    for (const noteId of Object.keys(approvedNoteFrames).sort((left, right) =>
      left.localeCompare(right),
    )) {
      const approvedFrame = ownRecordValue(approvedNoteFrames, noteId);
      const currentFrame = ownRecordValue(currentNoteFrames, noteId);
      if (approvedFrame === undefined) {
        continue;
      }
      if (currentFrame === undefined) {
        reasons.push(`note_missing:${noteId}`);
      } else if (
        currentFrame.frameIndex !== approvedFrame.frameIndex ||
        currentFrame.contentHash !== approvedFrame.contentHash
      ) {
        reasons.push(`note_frame_changed:${noteId}`);
      }
    }
    setOwnRecordValue(results, variantId, { valid: reasons.length === 0, reasons });
  }
  return results;
}

/**
 * Validates and copies a caller-provided normalized region.
 *
 * @param region - Region to validate.
 * @returns The stored normalized region.
 * @throws {CutroomError} CR-E7402 when the region is out of bounds.
 */
function validateRegionInput(region: ReviewRegion): ReviewRegion {
  denormalizeRegion(region, 1, 1);
  return {
    x: roundDecimal(region.x, 6),
    y: roundDecimal(region.y, 6),
    width: roundDecimal(region.width, 6),
    height: roundDecimal(region.height, 6),
  };
}

/**
 * Validates caller segments at the input boundary.
 *
 * @param segments - Segment map, when supplied.
 * @returns A validated copy.
 * @throws {CutroomError} CR-E7402 for invalid bounds or fingerprints.
 */
function validateSegmentsInput(
  segments: Readonly<Record<string, ReviewSegment>> | undefined,
): Record<string, ReviewSegment> {
  if (segments === undefined) {
    return {};
  }
  const entries: [string, ReviewSegment][] = [];
  for (const [name, segment] of Object.entries(segments)) {
    if (name.trim() === '') {
      throw reviewError(
        REVIEW_INPUT_CODE,
        'A review segment needs a non-empty name.',
        'Name every segment such as opening or body.',
        {},
      );
    }
    if (
      !Number.isInteger(segment.startFrame) ||
      !Number.isInteger(segment.endFrame) ||
      segment.startFrame < 0 ||
      segment.endFrame <= segment.startFrame
    ) {
      throw reviewError(
        REVIEW_INPUT_CODE,
        `Segment "${name}" has invalid frame bounds ${String(segment.startFrame)}-${String(segment.endFrame)}.`,
        'Set segment startFrame and endFrame to whole frames with end after start.',
        { segment: name },
      );
    }
    if (segment.fingerprint?.trim() === '') {
      throw reviewError(
        REVIEW_INPUT_CODE,
        `Segment "${name}" has a blank fingerprint.`,
        'Give the segment fingerprint a non-empty value or omit it.',
        { segment: name },
      );
    }
    entries.push([
      name,
      {
        startFrame: segment.startFrame,
        endFrame: segment.endFrame,
        ...(segment.fingerprint === undefined ? {} : { fingerprint: segment.fingerprint }),
      },
    ]);
  }
  return Object.fromEntries(entries);
}

/**
 * Validates and copies caller source fingerprints at the boundary.
 *
 * @param sourceFingerprints - Source map, when supplied.
 * @returns A validated copy.
 * @throws {CutroomError} CR-E7402 for a blank key or non-string value.
 */
function validateSourceFingerprintsInput(
  sourceFingerprints: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  if (sourceFingerprints === undefined) {
    return {};
  }
  const entries: [string, string][] = [];
  for (const [key, value] of Object.entries(sourceFingerprints)) {
    if (key.trim() === '' || typeof value !== 'string') {
      throw reviewError(
        REVIEW_INPUT_CODE,
        'Source fingerprints must map non-empty names to strings.',
        'Pass source fingerprints as named strings.',
        {},
      );
    }
    entries.push([key, value]);
  }
  return Object.fromEntries(entries);
}

/**
 * Validates and copies a caller crop configuration.
 *
 * @param crop - Crop, null or undefined.
 * @returns A validated crop or null.
 * @throws {CutroomError} CR-E7402 for non-finite or non-positive values.
 */
function validateCropInput(crop: Readonly<ReviewCrop> | null | undefined): ReviewCrop | null {
  if (crop === undefined || crop === null) {
    return null;
  }
  const values = [crop.x, crop.y, crop.width, crop.height];
  if (values.some((value) => !Number.isFinite(value)) || crop.width <= 0 || crop.height <= 0) {
    throw reviewError(
      REVIEW_INPUT_CODE,
      'Review crop coordinates must be finite, with a positive width and height.',
      'Pass crop x, y, width and height in pixels.',
      {},
    );
  }
  return { x: crop.x, y: crop.y, width: crop.width, height: crop.height };
}

/**
 * Builds segment fingerprints exactly as approvals bind them: the
 * explicit fingerprint when set, otherwise the range text.
 *
 * @param segments - Draft segments.
 * @returns Segment fingerprints.
 */
function segmentFingerprintsFor(
  segments: Readonly<Record<string, ReviewSegment>>,
): Record<string, string> {
  const entries: [string, string][] = [];
  for (const [name, segment] of Object.entries(segments)) {
    entries.push([
      name,
      segment.fingerprint ?? `${String(segment.startFrame)}:${String(segment.endFrame)}`,
    ]);
  }
  return Object.fromEntries(entries);
}

/**
 * Finds the segment name and range containing one frame, matching the
 * Studio note defaults.
 *
 * @param segments - Draft segments.
 * @param frameIndex - Frame to place.
 * @param explicitSegment - Explicit name, when the caller supplied one.
 * @returns The segment name and frame range, when known.
 */
function inferSegment(
  segments: Readonly<Record<string, ReviewSegment>>,
  frameIndex: number,
  explicitSegment: string | undefined,
): { segment: string; segmentRange: [number, number] | null } {
  if (explicitSegment !== undefined) {
    // Own-property lookup: `constructor`, `toString` or `__proto__`
    // must not resolve to inherited Object.prototype values and write
    // undefined bounds into review_notes.json.
    const info = ownRecordValue(segments, explicitSegment);
    return {
      segment: explicitSegment,
      segmentRange: info === undefined ? null : [info.startFrame, info.endFrame],
    };
  }
  for (const [name, info] of Object.entries(segments)) {
    if (info.startFrame <= frameIndex && frameIndex < info.endFrame) {
      return { segment: name, segmentRange: [info.startFrame, info.endFrame] };
    }
  }
  return { segment: 'body', segmentRange: null };
}

/**
 * Reconciles every note of one variant against its latest frame map,
 * marking notes stale when a frame's content hash changes or the frame
 * disappears.
 *
 * @param document - Document to update in memory.
 * @param variantId - Variant whose notes to reconcile.
 * @param frameMap - Latest frame map for the variant.
 * @param now - ISO timestamp for changed notes.
 * @returns The number of notes whose stale state changed.
 */
function reconcileVariantNotes(
  document: ReviewNotesDocument,
  variantId: string,
  frameMap: ReviewFrameMap,
  now: string,
): number {
  let changed = 0;
  for (const note of document.notes) {
    if (note.variantId !== variantId) {
      continue;
    }
    const entry =
      note.frameIndex >= 0 && note.frameIndex < frameMap.frames.length
        ? frameMap.frames[note.frameIndex]
        : undefined;
    let stale: boolean;
    let staleReason: ReviewStaleReason | null;
    let currentContentHash: string | null;
    if (entry === undefined) {
      stale = true;
      staleReason = 'frame_missing';
      currentContentHash = null;
    } else {
      currentContentHash = entry.contentHash;
      stale = currentContentHash !== note.contentHash;
      staleReason = stale ? 'frame_content_changed' : null;
    }
    if (
      note.stale !== stale ||
      note.staleReason !== staleReason ||
      note.currentContentHash !== currentContentHash
    ) {
      note.stale = stale;
      note.staleReason = staleReason;
      note.currentContentHash = currentContentHash;
      note.updatedAt = now;
      changed += 1;
    }
  }
  return changed;
}

/**
 * Creates and appends one note to an in-memory document, shared by
 * direct note adds and timestamp imports.
 *
 * @param document - Document to append to.
 * @param draft - Draft the note belongs to.
 * @param frameMap - Draft's frame map.
 * @param input - Note input.
 * @param extras - Import metadata, or null for a directly written note.
 * @param now - ISO timestamp.
 * @returns The created note.
 */
function appendNote(
  document: ReviewNotesDocument,
  draft: ReviewDraftRecord,
  frameMap: ReviewFrameMap,
  input: AddReviewNoteInput,
  extras: ImportedNoteExtras | null,
  now: string,
): ReviewNote {
  if (
    !Number.isInteger(input.frameIndex) ||
    input.frameIndex < 0 ||
    input.frameIndex >= frameMap.frameCount
  ) {
    throw reviewError(
      REVIEW_INPUT_CODE,
      `Frame ${String(input.frameIndex)} is outside the frame map of draft "${draft.draftId}" (0 to ${String(frameMap.frameCount - 1)}).`,
      'Pick a frame inside the draft video and add the note again.',
      { draftId: draft.draftId, frameIndex: input.frameIndex, frameCount: frameMap.frameCount },
    );
  }
  if (input.text.trim() === '') {
    throw reviewError(
      REVIEW_INPUT_CODE,
      'A review note needs text.',
      'Write what should change at this frame, then save the note.',
      { draftId: draft.draftId, frameIndex: input.frameIndex },
    );
  }
  const frameEntry = frameMap.frames[input.frameIndex];
  if (frameEntry === undefined) {
    throw corruptError('frameMap', `frame ${String(input.frameIndex)} is missing.`);
  }
  const region =
    input.region === undefined || input.region === null ? null : validateRegionInput(input.region);
  const location = resolveLineAndShot(input.timeline ?? null, input.frameIndex);
  const lineId = input.lineId === undefined ? location.lineId : input.lineId;
  const shotId = input.shotId === undefined ? location.shotId : input.shotId;
  const placement = inferSegment(draft.segments, input.frameIndex, input.segment);
  const existingIds = new Set(document.notes.map((note) => note.id));
  let nextNumber = document.notes.length + 1;
  let noteId = `N${String(nextNumber).padStart(3, '0')}`;
  while (existingIds.has(noteId)) {
    nextNumber += 1;
    noteId = `N${String(nextNumber).padStart(3, '0')}`;
  }
  const note: ReviewNote = {
    id: noteId,
    draftId: draft.draftId,
    variantId: input.variantId ?? draft.variantId,
    segment: placement.segment,
    segmentRange: placement.segmentRange,
    frameIndex: input.frameIndex,
    seconds: frameEntry.seconds,
    contentHash: frameEntry.contentHash,
    currentContentHash: frameEntry.contentHash,
    lineId,
    shotId,
    region,
    text: input.text,
    status: 'open',
    stale: false,
    staleReason: null,
    createdAt: now,
    updatedAt: now,
    history: [
      {
        action: 'created',
        at: now,
        by: input.author ?? DEFAULT_ACTOR,
        status: 'open',
      },
    ],
    migratedFromTimestamp: extras?.migratedFromTimestamp ?? null,
    ambiguous: extras?.ambiguous ?? false,
    ambiguityReason: extras?.ambiguityReason ?? null,
  };
  document.notes.push(note);
  return note;
}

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
   * @throws {CutroomError} CR-E7401 for malformed JSON or shape;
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
   * @throws {CutroomError} CR-E7402 for invalid input or a different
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
   * @throws {CutroomError} CR-E7402 for unknown draft, changed video,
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
   * @throws {CutroomError} CR-E7402 when the note does not exist.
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
   * @throws {CutroomError} CR-E7402 when the note does not exist.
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
   * @throws {CutroomError} CR-E7402 for an unknown draft or a video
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
   * @throws {CutroomError} CR-E7401 when a latest draft's frame map is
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
   * @throws {CutroomError} CR-E7402 for unknown draft, invalid entry or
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
   * @throws {CutroomError} CR-E7402 when the note does not exist.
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
   * @throws {CutroomError} CR-E7404 when the edit folder is unusable or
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
              'Close the other Cutroom process using this edit, or delete the lock file if no process is running.',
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
   * @throws {CutroomError} CR-E7401 for corrupt data; CR-E7404 for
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
   * @throws {CutroomError} CR-E7404 when the write or rename fails.
   */
  async #saveUnlocked(document: ReviewNotesDocument): Promise<void> {
    await this.#atomicWriteJson(this.#notesPath, document);
  }

  /**
   * Writes one JSON file atomically through a temp sibling and rename.
   *
   * @param targetPath - Final file path.
   * @param payload - JSON value to write.
   * @throws {CutroomError} CR-E7404 when the folder or file cannot be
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
   * hash, matching the Studio naming (sanitized id, id hash, file hash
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
   * @throws {CutroomError} CR-E7402 when the video changed or cannot be read.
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
   * @throws {CutroomError} CR-E7401 when the map is missing, escapes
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
