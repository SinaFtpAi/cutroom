/**
 * The station line (P9.09): state machine service, holds, notes, direct
 * changes and hash invalidation over the in-memory store the dev server
 * and tests share until the PostgreSQL queries land.
 */
export { StationService } from './service.js';
export type {
  ApplyDirectChangeOptions,
  CreateEditStationsInput,
  DirectChangeOutcome,
  StationDraftOptions,
  StationServiceOptions,
} from './service.js';
export { FileStationStore } from './file-store.js';
export { InMemoryStationStore } from './store.js';
export type {
  DirectChangeRecord,
  StationEditRecord,
  StationEventRecord,
  StationHoldHistoryRecord,
  StationRecord,
  StationStore,
  StationVersionRecord,
} from './store.js';
export { applyDirectChangeToSpec, directChangeSummary } from './direct-change.js';
export type { AppliedDirectChange } from './direct-change.js';
export {
  FeedbackEventTable,
  buildResponseDiff,
  feedbackRangeForDirectChange,
  feedbackRangeForNote,
  feedbackTopicForDirectChange,
} from './feedback.js';
export type {
  FeedbackDiffChange,
  FeedbackEventKind,
  FeedbackEventRow,
  FeedbackFrameRange,
  FeedbackStation,
  FeedbackTopic,
  RecordFeedbackInput,
  RevisionResponseInput,
  StationDecision,
  StationDecisionInput,
  StationFeedbackSink,
  SyncedFeedbackEventInput,
  SyncedIngestResult,
} from './feedback.js';
export { canonicalJson, computeStationOutputHashes, sha256HexOf } from './hashes.js';
export {
  DIRECT_CHANGE_CONFLICT_CODE,
  DIRECT_CHANGE_INVALID_CODE,
  EDIT_NOT_FOUND_CODE,
  STATION_HOLD_CONFLICT_CODE,
  STATION_NOT_FOUND_CODE,
  STATION_TRANSITION_CODE,
} from './codes.js';
