import type { StationStreamEvent } from '../contracts/stations.js';

/**
 * The event-stream shapes of P9.08 (`plan/architecture.md` section 12,
 * F-105): station, hold and note events (frozen in
 * `contracts/stations.ts`), frozen job progress and job-end shapes,
 * queue position and ETA on job events, presence, and notifications.
 * Event names follow `<noun>.<past-verb>` (section 20), except the
 * frozen `progress` and `job` shapes of section 12.
 */

/**
 * One stored notification row (`notifications`, section 11), as the
 * stream and {@link NotificationService} carry it. Times are ISO 8601.
 */
export interface AppNotification {
  /** Stable notification id (UUID). */
  id: string;
  /** Recipient account id; only this user ever receives the event. */
  userId: string;
  /** What happened, for example `station.waiting` or `job.failed`. */
  kind: string;
  /** What the notification points at, for example `station:<id>`; else null. */
  ref: string | null;
  /** One line for the person, in the instance language. */
  text: string;
  /** When the recipient read it, or null while unread. */
  readAt: string | null;
  /** When the notification was created. */
  createdAt: string;
}

/**
 * One progress update for a running job: the frozen shape of section
 * 12, sent at most every 0.5 s by the worker and coalesced to 4 a
 * second per client by the hub (P9.05 emits, P9.08 delivers).
 */
export interface ProgressStreamEvent {
  type: 'progress';
  /** Job id the update belongs to. */
  job: string;
  /** Edit the job belongs to. */
  edit: string;
  /** Station the job serves, when it serves one. */
  station?: string;
  /** Node kind reporting progress. */
  node: string;
  /** Stage inside the node, for example `running`. */
  stage: string;
  /** Units finished so far. */
  done?: number;
  /** Units expected in total. */
  total?: number;
  /** What `done` and `total` count. */
  unit: 'frames' | 'seconds' | 'bytes' | 'steps';
  /** Units per second, when the node can measure it. */
  rate?: number;
  /** Estimated seconds left for this job. */
  etaSeconds?: number;
  /** Render layer being produced, when relevant. */
  layer?: string;
}

/**
 * One job state, queue-position or ETA update. A job's end uses this
 * same shape with a terminal `state` (section 12); a queued job carries
 * its `position` in its pool and its `etaSeconds` instead.
 */
export interface JobStreamEvent {
  type: 'job';
  /** Job id the update belongs to. */
  job: string;
  /** Edit the job belongs to, when it has one. */
  edit?: string;
  /** The job's pool (`jobs.pool`, section 11). */
  pool?: 'heavy' | 'render' | 'light' | 'agent';
  /** Current job state (`jobs.state`, section 11). */
  state: 'queued' | 'leased' | 'done' | 'failed' | 'cancelled';
  /** 1-based queue position in the pool while queued. */
  position?: number;
  /** Estimated seconds until this job finishes. */
  etaSeconds?: number;
}

/**
 * One person's presence on an edit or station: who is watching or
 * holding what (`plan/factory.md` section 4a). Hold lifecycle events
 * travel as `hold.*` station stream events; this shape covers the
 * plain "is here" heartbeat the app sends while a page is open.
 */
export interface PresenceStreamEvent {
  type: 'presence.updated';
  /** Account that is present. */
  userId: string;
  /** Project whose members may see the presence. */
  projectId: string;
  /** Edit being watched. */
  edit: string;
  /** Station being watched, when below edit level. */
  station?: string;
  /** What the person is doing there. */
  state: 'viewing' | 'holding' | 'idle' | 'left';
}

/**
 * One notification delivered over the stream to its recipient only.
 */
export interface NotificationStreamEvent {
  type: 'notification';
  /** The stored notification. */
  notification: AppNotification;
}

/**
 * Every payload the hub can deliver to a subscribed client.
 */
export type StreamEvent =
  | StationStreamEvent
  | ProgressStreamEvent
  | JobStreamEvent
  | PresenceStreamEvent
  | NotificationStreamEvent;

/**
 * Routing metadata for one event, before the log assigns its sequence
 * number: exactly one audience decides delivery. A `userId` event goes
 * only to that user (notifications); a `projectId` event goes to the
 * project's members; both null is an instance-wide event for admins.
 */
export interface StreamEventInput {
  /** Owning project, or null for user-scoped and instance events. */
  projectId: string | null;
  /** Owning edit, or null when the event is not about one edit. */
  editId: string | null;
  /** Single recipient user, or null for project and instance events. */
  userId: string | null;
  /** The event payload clients receive. */
  event: StreamEvent;
}

/**
 * One stored log entry: the input plus its monotonic sequence number
 * (the SSE `id:` and the `Last-Event-ID` resume cursor) and its time.
 */
export interface StoredStreamEvent extends StreamEventInput {
  /** Monotonic sequence number, starting at 1 and never reused. */
  seq: number;
  /** When the event was appended, as ISO 8601. */
  at: string;
}
