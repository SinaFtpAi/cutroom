/**
 * The per-person inbox and deadline risks (P9.11): stations waiting for
 * one person's approval ordered by priority, deadline and waiting time,
 * with review-time estimates learned from past awaiting periods, and
 * deadline-at-risk notifications when queue ETAs pass an edit deadline.
 */
export { DEFAULT_REVIEW_ESTIMATE_SECONDS, InboxService } from './service.js';
export type {
  DeadlineCheckJob,
  DeadlineRisk,
  DeadlineRiskInput,
  InboxItem,
  InboxNotifier,
  InboxServiceOptions,
  InboxStationSource,
} from './service.js';
