/**
 * Feedback events (P13.01, F-130; `plan/architecture.md` section 11):
 * the `feedback_events` table logic, its in-memory store and the value
 * shapes the station service hooks and the P9.12 sync path share.
 */
export { FeedbackEventTable, buildResponseDiff } from './table.js';
export type { FeedbackEventTableOptions } from './table.js';
export { InMemoryFeedbackEventStore } from './store.js';
export type { FeedbackEventPatch, FeedbackEventStore, InsertFeedbackEventResult } from './store.js';
export {
  FEEDBACK_EVENT_KINDS,
  FEEDBACK_EVENT_OUTCOMES,
  FEEDBACK_STATIONS,
  FEEDBACK_TOPICS,
} from './types.js';
export type {
  FeedbackDiffChange,
  FeedbackEventKind,
  FeedbackEventOutcome,
  FeedbackEventRow,
  FeedbackFrameRange,
  FeedbackStation,
  FeedbackTopic,
  RecordFeedbackInput,
  RevisionResponseInput,
  StationDecision,
  StationDecisionInput,
  SyncedFeedbackEventInput,
  SyncedIngestResult,
} from './types.js';
