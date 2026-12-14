/**
 * The event stream (P9.08, F-105): a bounded in-process log, a
 * membership-filtered hub with per-client progress coalescing and a
 * bounded membership refresh, the SSE framing for `GET /api/events`,
 * and the `LISTEN/NOTIFY` plumbing that starts with the app. Polling
 * and notifies fan out between app instances that share one log
 * object; cross-process fanout waits for the database-backed log
 * (D-34).
 */
export { EVENT_LOG_MAX_ENTRIES, BoundedEventLog } from './log.js';
export type { EventLogRead } from './log.js';
export {
  EVENT_POLL_INTERVAL_MS,
  MEMBERSHIP_REFRESH_INTERVAL_MS,
  NOTIFY_CHANNEL,
  PROGRESS_COALESCE_WINDOW_MS,
  EventHub,
} from './hub.js';
export type {
  EventHubOptions,
  ListenClient,
  StreamListener,
  SubscribeOptions,
  Subscription,
} from './hub.js';
export { StaticProjectMemberships, eventReachesViewer } from './membership.js';
export type { EventViewer, ProjectMembershipProvider } from './membership.js';
export {
  INVALID_EVENT_ID_CODE,
  SSE_HEARTBEAT_MS,
  attachEventStream,
  formatEventFrame,
  formatResyncFrame,
  parseLastEventId,
} from './sse.js';
export type { SseRawResponse } from './sse.js';
export type {
  AppNotification,
  JobStreamEvent,
  NotificationStreamEvent,
  PresenceStreamEvent,
  ProgressStreamEvent,
  StoredStreamEvent,
  StreamEvent,
  StreamEventInput,
} from './types.js';
