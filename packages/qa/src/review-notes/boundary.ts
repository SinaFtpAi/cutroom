/**
 * File-boundary validation and parsing helpers for review notes and
 * frame map documents. Every malformed stored field becomes a
 * `CR-E7401` corrupt-data finding instead of an unsafe cast.
 */
import { CutwrightError, finding } from '@cutwright/core';
import type { Rate } from '@cutwright/core';

import { NOTE_STATUSES, REVIEW_CORRUPT_CODE, SHA256_PATTERN, STALE_REASONS } from './types.js';
import type {
  ReviewApproval,
  ReviewApprovalNoteFrame,
  ReviewCrop,
  ReviewDraftRecord,
  ReviewFindingCode,
  ReviewFrame,
  ReviewFrameMap,
  ReviewNote,
  ReviewNoteHistoryEntry,
  ReviewNotesDocument,
  ReviewRegion,
  ReviewSegment,
} from './types.js';

/**
 * Builds a throwable review finding with the registered code and docs.
 *
 * @param code - One of the `CR-E74xx` review codes.
 * @param message - One sentence naming what is wrong.
 * @param hint - One sentence naming the fix.
 * @param data - Machine-readable context, when any.
 * @param cause - Underlying error, when wrapping one.
 * @returns The CutwrightError to throw.
 */
export function reviewError(
  code: ReviewFindingCode,
  message: string,
  hint: string,
  data?: Record<string, unknown>,
  cause?: unknown,
): CutwrightError {
  const built = finding(code, {
    message,
    hint,
    ...(data === undefined ? {} : { data }),
  });
  return cause === undefined ? new CutwrightError(built) : new CutwrightError(built, { cause });
}

/**
 * Checks whether one value is a plain JSON object.
 *
 * @param value - Value to inspect.
 * @returns True when it is a non-array object.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Reads the `code` property of a caught error, when present.
 *
 * @param error - Caught value.
 * @returns The string code such as `ENOENT`, or undefined.
 */
export function errorCode(error: unknown): string | undefined {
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
export function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => {
    setTimeout(resolveDelay, milliseconds);
  });
}

/**
 * Rounds a number to a fixed number of decimals without trailing zeros.
 *
 * @param value - Number to round.
 * @param digits - Decimal places to keep.
 * @returns The rounded number.
 */
export function roundDecimal(value: number, digits: number): number {
  return Number(value.toFixed(digits));
}

/**
 * Builds a corrupt-file error for a parsed boundary value.
 *
 * @param source - File path or label named in the message.
 * @param detail - What is wrong with the value.
 * @returns The `CR-E7401` error.
 */
export function corruptError(source: string, detail: string): CutwrightError {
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
export function requireRecord(
  value: unknown,
  source: string,
  field: string,
): Record<string, unknown> {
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
export function requireStringField(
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
export function requireNullableStringField(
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
export function requireNumberField(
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
export function requireIntegerField(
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
export function requireBooleanField(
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
export function requireEnumField<T extends string>(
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
export function requireStringRecord(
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
export function requireHash(value: string, source: string, field: string): string {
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
export function parseStoredRegion(value: unknown, source: string, field: string): ReviewRegion {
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
export function parseNullableRegion(
  value: unknown,
  source: string,
  field: string,
): ReviewRegion | null {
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
export function parseNullableCrop(
  value: unknown,
  source: string,
  field: string,
): ReviewCrop | null {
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
export function parseSegmentRange(
  value: unknown,
  source: string,
  field: string,
): [number, number] | null {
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
export function parseReviewFrameMap(raw: unknown, source: string): ReviewFrameMap {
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
export function parseHistoryEntry(
  raw: unknown,
  source: string,
  field: string,
): ReviewNoteHistoryEntry {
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
export function parseNote(raw: unknown, source: string, index: number): ReviewNote {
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
export function parseStoredSegment(raw: unknown, source: string, field: string): ReviewSegment {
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
export function parseDraft(raw: unknown, source: string, draftId: string): ReviewDraftRecord {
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
export function parseApprovalNoteFrame(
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
export function parseApproval(raw: unknown, source: string, variantId: string): ReviewApproval {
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
export function parseReviewNotesDocument(raw: unknown, source: string): ReviewNotesDocument {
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
