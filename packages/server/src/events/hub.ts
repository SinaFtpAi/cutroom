import type { StationStreamEvent } from '../contracts/stations.js';
import { BoundedEventLog } from './log.js';
import { eventReachesViewer } from './membership.js';
import type { EventViewer, ProjectMembershipProvider } from './membership.js';
import type {
  JobStreamEvent,
  PresenceStreamEvent,
  ProgressStreamEvent,
  StoredStreamEvent,
  StreamEvent,
  StreamEventInput,
} from './types.js';

/**
 * The event hub (P9.08, F-105): appends every event to the bounded log,
 * then fans it out to subscribed clients filtered by project
 * membership. Progress and queue updates are coalesced to at most 4 a
 * second per client per job (section 12); every other event is
 * delivered at once, in log order.
 *
 * The log is an in-process {@link BoundedEventLog}. One hub, or two app
 * instances in the same OS process that share that object, deliver each
 * other's events. A JavaScript object is not shared between OS
 * processes: polling reads only this process's log, and a
 * `LISTEN/NOTIFY` wake-up from another process still finds nothing new
 * here. Cross-process fanout needs the database-backed `event_log`
 * table (D-34); this hub already carries the poll and notify plumbing,
 * and `createServerApp` starts `connectFanout` on its ready hook, so a
 * database log can take this log's place without touching delivery.
 * The `pg` client belongs to `@cutwright/db`; this hub takes the
 * structural {@link ListenClient} so the server package needs no
 * database driver of its own.
 */

/** How often a coalesced job update may reach one client (4 a second). */
export const PROGRESS_COALESCE_WINDOW_MS = 250;

/** Default polling interval for the log (D-34); in-process for now. */
export const EVENT_POLL_INTERVAL_MS = 1000;

/**
 * How often one subscription re-reads its project memberships, so a
 * revoked grant stops the stream without waiting for a reconnect.
 */
export const MEMBERSHIP_REFRESH_INTERVAL_MS = 60_000;

/** Postgres channel the hub notifies on, one direct connection per process. */
export const NOTIFY_CHANNEL = 'cutwright_events';

/**
 * The slice of a PostgreSQL client the fanout needs: run one query and
 * swap the notification listener. `@cutwright/db` adapts a real `pg`
 * client to this shape; tests use a fake bus.
 */
export interface ListenClient {
  /**
   * Runs one statement (`LISTEN <channel>` or a `pg_notify` select).
   *
   * @param sql - The statement text.
   * @param params - Bound parameters, when the statement takes any.
   * @returns Resolves when the statement is done.
   */
  query(sql: string, params?: readonly unknown[]): Promise<unknown>;
  /**
   * Installs (or clears, with null) the listener for notify payloads.
   *
   * @param listener - Called with each notify payload (a sequence number).
   */
  setNotificationListener(listener: ((payload: string) => void) | null): void;
}

/**
 * Knobs for {@link EventHub}; every field has a safe default.
 */
export interface EventHubOptions {
  /** Shared bounded log; a private one is created when unset. */
  log?: BoundedEventLog;
  /** Project memberships used to filter delivery per subscriber. */
  memberships: ProjectMembershipProvider;
  /** Clock in milliseconds since the epoch, injectable for coalescing tests. */
  now?: () => number;
  /** Coalescing window per client per job. Default {@link PROGRESS_COALESCE_WINDOW_MS}. */
  progressWindowMs?: number;
  /**
   * Polling interval in milliseconds; 0 (or unset here, where the app
   * passes its default) disables polling. Unset means no polling for a
   * directly constructed hub.
   */
  pollIntervalMs?: number;
  /**
   * Membership re-read interval in milliseconds; 0 disables the
   * refresh. Default {@link MEMBERSHIP_REFRESH_INTERVAL_MS}.
   */
  membershipRefreshMs?: number;
  /** Direct-connection client for `LISTEN/NOTIFY` fanout, when available. */
  listenClient?: ListenClient;
}

/**
 * Options for one subscription.
 */
export interface SubscribeOptions {
  /** Resume cursor (`Last-Event-ID`); absent means live events only. */
  afterSeq?: number;
  /** Called once, before any replay, when the cursor missed events and the client must resync. */
  onResync?: () => void;
}

/**
 * Handle of one subscription.
 */
export interface Subscription {
  /** Stops delivery and drops any held coalesced update. */
  unsubscribe: () => void;
  /** True when the resume cursor fell outside the retained log window. */
  resync: boolean;
  /** How many retained events were replayed during subscribe. */
  replayed: number;
}

/**
 * Receiver of delivered stream events (one SSE client).
 *
 * @param stored - The stored event, sequence number included.
 */
export type StreamListener = (stored: StoredStreamEvent) => void;

/**
 * Per-subscriber coalescing state for one job: when the last update
 * went out, the newest held update, and its trailing timer.
 */
interface CoalesceState {
  /** Clock reading when the last update for this job was delivered. */
  lastSentAt: number;
  /** Newest held update waiting for the window to pass, if any. */
  pending: StoredStreamEvent | null;
  /** Trailing timer that flushes `pending`, if scheduled. */
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * One subscribed client: its viewer, its current membership set (read at
 * subscribe time and refreshed on a bounded interval) and its
 * coalescing state.
 */
interface Subscriber {
  viewer: EventViewer;
  /** Grants used for filtering; replaced by each successful refresh. */
  projects: ReadonlySet<string>;
  listener: StreamListener;
  coalesce: Map<string, CoalesceState>;
  /** Timer that re-reads memberships, or null for admins and when refresh is off. */
  refreshTimer: ReturnType<typeof setInterval> | null;
  /** True while a refresh read is in flight, so ticks never overlap. */
  refreshing: boolean;
}

/**
 * The coalescing key and terminal flag for one event payload: progress
 * and non-terminal job updates coalesce per job; a terminal job event
 * flushes the held update and goes out at once. Everything else (and a
 * bare leased-state job event) is delivered immediately (null key).
 *
 * @param event - The event payload to classify.
 * @returns The job key and whether the event ends the job, or null.
 */
function coalesceKeyFor(event: StreamEvent): { key: string; terminal: boolean } | null {
  if (event.type === 'progress') {
    return { key: `job:${event.job}`, terminal: false };
  }
  if (event.type === 'job') {
    const terminal =
      event.state === 'done' || event.state === 'failed' || event.state === 'cancelled';
    if (terminal) {
      return { key: `job:${event.job}`, terminal: true };
    }
    // Queue position and ETA churn while a job waits; a plain state
    // change (for example leased) is rare and goes out at once.
    if (event.position !== undefined || event.etaSeconds !== undefined) {
      return { key: `job:${event.job}`, terminal: false };
    }
  }
  return null;
}

/**
 * Appends events to the log and delivers them to subscribers,
 * filtered by membership and coalesced per client (see the module
 * note). Publishing never fails because fanout did: the log append is
 * the durable step, and notify/polling are wake-up hints over it.
 */
export class EventHub {
  /** The bounded log every published event is appended to first. */
  readonly log: BoundedEventLog;

  /** Membership provider consulted at subscribe time. */
  readonly #memberships: ProjectMembershipProvider;

  /** Clock in milliseconds. */
  readonly #now: () => number;

  /** Coalescing window in milliseconds. */
  readonly #progressWindowMs: number;

  /** Membership refresh interval in milliseconds; 0 disables it. */
  readonly #membershipRefreshMs: number;

  /** Optional direct-connection client for LISTEN/NOTIFY fanout. */
  readonly #listenClient: ListenClient | undefined;

  /** Live subscribers. */
  readonly #subscribers = new Set<Subscriber>();

  /** Newest sequence this hub has delivered (its fanout cursor). */
  #seenSeq: number;

  /** Polling timer handle, when polling is on. */
  #pollTimer: ReturnType<typeof setInterval> | null = null;

  /**
   * @param options - Log, memberships, clock, coalescing and fanout knobs.
   */
  constructor(options: EventHubOptions) {
    this.log = options.log ?? new BoundedEventLog();
    this.#memberships = options.memberships;
    this.#now = options.now ?? ((): number => Date.now());
    this.#progressWindowMs = options.progressWindowMs ?? PROGRESS_COALESCE_WINDOW_MS;
    this.#membershipRefreshMs = options.membershipRefreshMs ?? MEMBERSHIP_REFRESH_INTERVAL_MS;
    this.#listenClient = options.listenClient;
    // A hub over a pre-filled shared log starts at its newest entry:
    // replay is a subscribe-time read, polling is for what lands after.
    this.#seenSeq = this.log.latestSeq;
    const pollIntervalMs = options.pollIntervalMs ?? 0;
    if (pollIntervalMs > 0) {
      this.#pollTimer = setInterval(() => {
        this.#catchUp();
      }, pollIntervalMs);
      // A polling hub must not keep a test process (or a closing
      // server) alive on its own; close() clears it deterministically.
      this.#pollTimer.unref();
    }
  }

  /** Number of live subscriptions. */
  get subscriberCount(): number {
    return this.#subscribers.size;
  }

  /**
   * Appends one event, delivers it locally and notifies the fanout.
   *
   * @param input - Routing metadata plus payload.
   * @returns The stored entry, sequence number included.
   */
  async publish(input: StreamEventInput): Promise<StoredStreamEvent> {
    const stored = this.log.append(input, new Date(this.#now()).toISOString());
    this.#seenSeq = Math.max(this.#seenSeq, stored.seq);
    this.#deliver(stored);
    await this.#broadcast(stored.seq);
    return stored;
  }

  /**
   * Publishes one station, hold or note stream event for a project.
   *
   * @param projectId - Owning project (the delivery audience).
   * @param event - The station stream payload (it carries its edit).
   * @returns The stored entry.
   */
  publishStation(projectId: string, event: StationStreamEvent): Promise<StoredStreamEvent> {
    return this.publish({ projectId, editId: event.edit, userId: null, event });
  }

  /**
   * Publishes one frozen progress update for a project.
   *
   * @param projectId - Owning project (the delivery audience).
   * @param event - The progress payload.
   * @returns The stored entry.
   */
  publishProgress(projectId: string, event: ProgressStreamEvent): Promise<StoredStreamEvent> {
    return this.publish({ projectId, editId: event.edit, userId: null, event });
  }

  /**
   * Publishes one job state, queue-position or ETA update.
   *
   * @param projectId - Owning project (the delivery audience).
   * @param event - The job payload.
   * @returns The stored entry.
   */
  publishJob(projectId: string, event: JobStreamEvent): Promise<StoredStreamEvent> {
    return this.publish({
      projectId,
      editId: event.edit ?? null,
      userId: null,
      event,
    });
  }

  /**
   * Publishes one presence update to the project's members.
   *
   * @param event - The presence payload (it carries its project).
   * @returns The stored entry.
   */
  publishPresence(event: PresenceStreamEvent): Promise<StoredStreamEvent> {
    return this.publish({
      projectId: event.projectId,
      editId: event.edit,
      userId: null,
      event,
    });
  }

  /**
   * Records that a user is present on an edit or station and tells the
   * project's members. The app calls this on page open and on hold
   * changes; holds themselves travel as `hold.*` station events.
   *
   * @param event - The presence payload.
   * @returns The stored entry.
   */
  setPresence(event: PresenceStreamEvent): Promise<StoredStreamEvent> {
    return this.publishPresence(event);
  }

  /**
   * Subscribes one viewer: reads their memberships, replays the
   * retained events after `afterSeq` that may reach them (in order,
   * uncoalesced, so resume is complete), then delivers live events.
   * Registration and replay happen with no await between them, so no
   * live event can slip between the replay and the stream. The
   * membership set is re-read on a bounded interval, so a revoked grant
   * stops delivery without a reconnect.
   *
   * @param viewer - The subscribing viewer.
   * @param listener - Receiver for every delivered event.
   * @param options - Resume cursor and resync callback.
   * @returns The subscription handle (unsubscribe, resync flag, replay count).
   */
  async subscribe(
    viewer: EventViewer,
    listener: StreamListener,
    options: SubscribeOptions = {},
  ): Promise<Subscription> {
    const projects = viewer.isAdmin
      ? new Set<string>()
      : await this.#memberships.projectsOf(viewer.userId);
    const subscriber: Subscriber = {
      viewer,
      projects,
      listener,
      coalesce: new Map(),
      refreshTimer: null,
      refreshing: false,
    };
    this.#subscribers.add(subscriber);
    if (!viewer.isAdmin && this.#membershipRefreshMs > 0) {
      const timer = setInterval(() => {
        void this.#refreshMemberships(subscriber);
      }, this.#membershipRefreshMs);
      // A subscription must not keep a test process or a closing server
      // alive; unsubscribe and close() clear it deterministically.
      timer.unref();
      subscriber.refreshTimer = timer;
    }
    let resync = false;
    let replayed = 0;
    if (options.afterSeq !== undefined) {
      const read = this.log.readAfter(options.afterSeq);
      resync = read.gap;
      if (resync) {
        options.onResync?.();
      }
      for (const stored of read.events) {
        if (eventReachesViewer(subscriber.viewer, subscriber.projects, stored)) {
          listener(stored);
          replayed += 1;
        }
      }
    }
    return {
      unsubscribe: (): void => {
        this.#remove(subscriber);
      },
      resync,
      replayed,
    };
  }

  /**
   * Starts `LISTEN/NOTIFY` fanout on the configured direct connection:
   * registers the wake-up listener and issues `LISTEN`. Without a
   * listen client this is a no-op (polling, when on, still runs).
   * `createServerApp` calls this once from its ready hook, so `listen`
   * and `ready` fail when the connection cannot subscribe.
   *
   * @returns Resolves when the listener is registered and LISTEN is sent.
   */
  async connectFanout(): Promise<void> {
    const client = this.#listenClient;
    if (client === undefined) {
      return;
    }
    client.setNotificationListener((): void => {
      this.#catchUp();
    });
    await client.query(`LISTEN ${NOTIFY_CHANNEL}`);
  }

  /**
   * Stops polling, drops every subscription (clearing held coalesced
   * timers and membership refreshes) and removes the notify listener.
   * Idempotent.
   */
  close(): void {
    if (this.#pollTimer !== null) {
      clearInterval(this.#pollTimer);
      this.#pollTimer = null;
    }
    for (const subscriber of this.#subscribers) {
      this.#clearCoalesceTimers(subscriber);
      this.#clearRefreshTimer(subscriber);
    }
    this.#subscribers.clear();
    this.#listenClient?.setNotificationListener(null);
  }

  /**
   * Wakes the other server processes over the direct connection. A
   * notify is only a hint that the log grew (the payload is the new
   * sequence), so a failed notify never fails the publish: polling
   * hubs still catch up, and a listening hub re-reads on its next
   * notify. That is why the rejection is deliberately not propagated.
   *
   * @param seq - Sequence number just appended.
   */
  async #broadcast(seq: number): Promise<void> {
    const client = this.#listenClient;
    if (client === undefined) {
      return;
    }
    try {
      await client.query('SELECT pg_notify($1, $2)', [NOTIFY_CHANNEL, String(seq)]);
    } catch {
      // Fallback delivery (polling) still reaches the other hubs.
    }
  }

  /**
   * Delivers every log entry past this hub's cursor (published by
   * another process) to the local subscribers it may reach.
   */
  #catchUp(): void {
    const { events } = this.log.readAfter(this.#seenSeq);
    for (const stored of events) {
      this.#seenSeq = stored.seq;
      this.#deliver(stored);
    }
  }

  /**
   * Delivers one stored event to every subscriber it may reach,
   * applying that subscriber's coalescing window.
   *
   * @param stored - The stored event to deliver.
   */
  #deliver(stored: StoredStreamEvent): void {
    for (const subscriber of this.#subscribers) {
      if (!eventReachesViewer(subscriber.viewer, subscriber.projects, stored)) {
        continue;
      }
      this.#deliverCoalesced(subscriber, stored);
    }
  }

  /**
   * Delivers one event to one subscriber, coalescing progress and
   * queue updates per job: the first update in a window goes out at
   * once, later ones are held and the newest is flushed when the
   * window passes or when the job ends (terminal goes out after it).
   *
   * @param subscriber - The receiving subscriber.
   * @param stored - The stored event.
   */
  #deliverCoalesced(subscriber: Subscriber, stored: StoredStreamEvent): void {
    const classification = coalesceKeyFor(stored.event);
    if (classification === null) {
      subscriber.listener(stored);
      return;
    }
    const { key, terminal } = classification;
    const state = subscriber.coalesce.get(key) ?? {
      lastSentAt: Number.NEGATIVE_INFINITY,
      pending: null,
      timer: null,
    };
    subscriber.coalesce.set(key, state);
    if (terminal) {
      if (state.timer !== null) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      if (state.pending !== null) {
        subscriber.listener(state.pending);
        state.pending = null;
      }
      subscriber.listener(stored);
      subscriber.coalesce.delete(key);
      return;
    }
    const nowMs = this.#now();
    if (nowMs - state.lastSentAt >= this.#progressWindowMs) {
      if (state.timer !== null) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      state.pending = null;
      state.lastSentAt = nowMs;
      subscriber.listener(stored);
      return;
    }
    state.pending = stored;
    if (state.timer === null) {
      const delayMs = Math.max(1, this.#progressWindowMs - (nowMs - state.lastSentAt));
      state.timer = setTimeout(() => {
        state.timer = null;
        if (state.pending !== null) {
          const held = state.pending;
          state.pending = null;
          state.lastSentAt = this.#now();
          subscriber.listener(held);
        }
      }, delayMs);
      state.timer.unref();
    }
  }

  /**
   * Re-reads one subscriber's memberships and replaces the filter set,
   * so a revoked grant stops delivery on the next project event.
   * Ticks never overlap; a read that lands after unsubscribe is
   * ignored. A failed read keeps the last known grants and retries on
   * the next tick, so a transient database error does not disconnect
   * live viewers.
   *
   * @param subscriber - The subscriber to refresh.
   */
  async #refreshMemberships(subscriber: Subscriber): Promise<void> {
    if (subscriber.refreshing) {
      return;
    }
    subscriber.refreshing = true;
    try {
      const projects = await this.#memberships.projectsOf(subscriber.viewer.userId);
      if (this.#subscribers.has(subscriber)) {
        subscriber.projects = projects;
      }
    } catch {
      // Keep the last known grants; the next tick retries.
    } finally {
      subscriber.refreshing = false;
    }
  }

  /**
   * Removes one subscriber and clears its held coalescing timers and
   * membership refresh.
   *
   * @param subscriber - The subscriber to remove.
   */
  #remove(subscriber: Subscriber): void {
    this.#clearCoalesceTimers(subscriber);
    this.#clearRefreshTimer(subscriber);
    this.#subscribers.delete(subscriber);
  }

  /**
   * Clears the membership refresh timer of one subscriber.
   *
   * @param subscriber - The subscriber whose timer is cleared.
   */
  #clearRefreshTimer(subscriber: Subscriber): void {
    if (subscriber.refreshTimer !== null) {
      clearInterval(subscriber.refreshTimer);
      subscriber.refreshTimer = null;
    }
  }

  /**
   * Clears every coalescing timer of one subscriber.
   *
   * @param subscriber - The subscriber whose timers are cleared.
   */
  #clearCoalesceTimers(subscriber: Subscriber): void {
    for (const state of subscriber.coalesce.values()) {
      if (state.timer !== null) {
        clearTimeout(state.timer);
        state.timer = null;
      }
    }
    subscriber.coalesce.clear();
  }
}
