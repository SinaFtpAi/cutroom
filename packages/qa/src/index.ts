/**
 * Stable name of the `@cutroom/qa` package.
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutroom/qa' as const;

export {
  CUE_OVERLAP_CODE,
  CUE_SAFE_AREA_CODE,
  CUE_WORD_TIMING_CODE,
  REEL_SAFE_AREA,
  runCueQa,
} from './cue-qa.js';
export type { CueQaAnchor, CueQaCue, CueQaOptions, CueQaRect, CueQaWord } from './cue-qa.js';

export {
  REVIEW_CORRUPT_CODE,
  REVIEW_FRAME_MAPS_DIRNAME,
  REVIEW_INPUT_CODE,
  REVIEW_IO_CODE,
  REVIEW_NOTES_FILENAME,
  REVIEW_PACK_IO_CODE,
  ReviewNotesStore,
  createReviewFrameMap,
  denormalizeRegion,
  emptyReviewNotesDocument,
  evaluateApprovalInvalidation,
  lookupFrameBySeconds,
  normalizeRegion,
  parseTimestampToSeconds,
  readReviewNotesDocument,
  resolveLineAndShot,
} from './review-notes.js';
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
} from './review-notes.js';
