/**
 * Review notes (task P6.08): the TypeScript port of the legacy review
 * notes module, bound to each draft's frame map. A draft's frame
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
 * them, so `@cutwright/qa` keeps its single `@cutwright/core` dependency and
 * never spawns media programs itself. The review-pack node copies the
 * resulting notes JSON into the pack; it does not re-measure frames.
 *
 * This module re-exports the public API from the `review-notes/`
 * modules: shared types, boundary parsing, document rules and the
 * persistent store.
 */
export {
  REVIEW_CORRUPT_CODE,
  REVIEW_FRAME_MAPS_DIRNAME,
  REVIEW_INPUT_CODE,
  REVIEW_IO_CODE,
  REVIEW_NOTES_FILENAME,
  REVIEW_PACK_IO_CODE,
} from './review-notes/types.js';
export type {
  AddReviewNoteInput,
  ApprovalOptions,
  CreateReviewFrameMapInput,
  FrameLookup,
  ImportTimestampsOptions,
  NoteTransitionOptions,
  ParsedTimestamp,
  RegisterReviewDraftInput,
  ReviewApproval,
  ReviewApprovalCurrentState,
  ReviewApprovalNoteFrame,
  ReviewApprovalStatus,
  ReviewCrop,
  ReviewDraftRecord,
  ReviewFindingCode,
  ReviewFrame,
  ReviewFrameMap,
  ReviewNote,
  ReviewNoteFilter,
  ReviewNoteHistoryEntry,
  ReviewNotesDocument,
  ReviewNotesStoreOptions,
  ReviewNoteStatus,
  ReviewRegion,
  ReviewSegment,
  ReviewStaleReason,
  TimelineLocation,
  TimestampNoteInput,
} from './review-notes/types.js';
export {
  createReviewFrameMap,
  denormalizeRegion,
  emptyReviewNotesDocument,
  evaluateApprovalInvalidation,
  lookupFrameBySeconds,
  normalizeRegion,
  parseTimestampToSeconds,
  readReviewNotesDocument,
  resolveLineAndShot,
} from './review-notes/document.js';
export { ReviewNotesStore } from './review-notes/store.js';
