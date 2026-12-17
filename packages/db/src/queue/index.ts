/**
 * The job queue primitives of `@cutwright/db` (P9.04, section 13):
 * enqueue, atomic claim, lease renew/complete/cancel, retry with
 * backoff, expired-lease reclaim, fair-share slot-seconds and the
 * pure ordering rules they all share.
 */
export { DEFAULT_CONNECTION_TIMEOUT_MS, createDatabase } from './connection.js';
export type { DatabaseConnection } from './connection.js';
export {
  JOB_LEASE_RENEW_SECONDS,
  JOB_LEASE_SECONDS,
  MAX_JOB_FAILURES,
  RETRY_BACKOFF_SECONDS,
  compareQueueJobs,
  computeFairShareDebts,
  failureDecision,
  isLeaseExpired,
  retryDelaySeconds,
  selectNextQueuedJob,
  sortQueueJobs,
} from './order.js';
export type {
  DailyLimitSnapshot,
  DailyLimitWaitingJob,
  FailureDecision,
  JobPool,
  JobState,
  NextQueuedJobSelection,
  ProjectDailySlotLimit,
  QueueJobView,
  SelectNextOptions,
} from './order.js';
export {
  cancelJob,
  claimNextJob,
  completeJob,
  enqueueJob,
  listQueuedJobs,
  projectSlotSeconds,
  readDailyLimitSnapshot,
  renewLease,
  setJobEtaSeconds,
} from './claim.js';
export type { ClaimOptions, EnqueueJobInput, JobRow } from './claim.js';
export { JOB_FAILED_CODE, failJob, jobFailureFingerprint, reclaimExpiredLeases } from './retry.js';
export type { FailJobResult, ReclaimResult } from './retry.js';
