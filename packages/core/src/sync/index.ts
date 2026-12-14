/**
 * Standalone-to-server sync (P9.12): the `issues.jsonl` /
 * `feedback.jsonl` line shapes, batched push with `pushedAt` marking
 * after a 2xx, and the read-only formats pull. The CLI owns the fetch
 * transport; this folder owns the files and the batch invariant.
 */
export {
  FEEDBACK_FILE_NAME,
  FORMATS_FILE_NAME,
  FeedbackRangeSchema,
  FeedbackSyncEventSchema,
  ISSUES_FILE_NAME,
  IssueSyncEventSchema,
  PulledFormatSchema,
  SYNC_BATCH_SIZE,
  SYNC_FILE_CORRUPT_CODE,
  SYNC_SERVER_REJECTED_CODE,
} from './events.js';
export type { FeedbackSyncEvent, IssueSyncEvent, PulledFormat } from './events.js';
export { pullSyncFormats, pushSyncEvents } from './push.js';
export type {
  SyncPullOptions,
  SyncPullReport,
  SyncPushOptions,
  SyncPushReport,
  SyncTransport,
} from './push.js';
