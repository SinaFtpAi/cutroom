/**
 * Input validation and in-memory note mutation helpers shared by the
 * persistent review notes store.
 */
import { denormalizeRegion, ownRecordValue, resolveLineAndShot } from './document.js';
import { corruptError, reviewError, roundDecimal } from './boundary.js';
import type {
  AddReviewNoteInput,
  ReviewCrop,
  ReviewDraftRecord,
  ReviewFrameMap,
  ReviewNote,
  ReviewNotesDocument,
  ReviewRegion,
  ReviewSegment,
  ReviewStaleReason,
} from './types.js';
import { DEFAULT_ACTOR, REVIEW_INPUT_CODE } from './types.js';

/** Extras carried only by imported timestamp notes. */
export interface ImportedNoteExtras {
  /** Original timestamp text. */
  migratedFromTimestamp: string;
  /** Whether the timestamp was ambiguous. */
  ambiguous: boolean;
  /** Joined ambiguity reasons, or null. */
  ambiguityReason: string | null;
}

/**
 * Validates and copies a caller-provided normalized region.
 *
 * @param region - Region to validate.
 * @returns The stored normalized region.
 * @throws {CutwrightError} CR-E7402 when the region is out of bounds.
 */
export function validateRegionInput(region: ReviewRegion): ReviewRegion {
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
 * @throws {CutwrightError} CR-E7402 for invalid bounds or fingerprints.
 */
export function validateSegmentsInput(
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
 * @throws {CutwrightError} CR-E7402 for a blank key or non-string value.
 */
export function validateSourceFingerprintsInput(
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
 * @throws {CutwrightError} CR-E7402 for non-finite or non-positive values.
 */
export function validateCropInput(
  crop: Readonly<ReviewCrop> | null | undefined,
): ReviewCrop | null {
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
export function segmentFingerprintsFor(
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
 * note defaults.
 *
 * @param segments - Draft segments.
 * @param frameIndex - Frame to place.
 * @param explicitSegment - Explicit name, when the caller supplied one.
 * @returns The segment name and frame range, when known.
 */
export function inferSegment(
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
export function reconcileVariantNotes(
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
export function appendNote(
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
