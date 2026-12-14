import { describe, expect, it, vi } from 'vitest';

import {
  BoundedEventLog,
  EVENT_LOG_MAX_ENTRIES,
  EventHub,
  InMemoryNotificationStore,
  NotificationService,
  StaticProjectMemberships,
  attachEventStream,
  formatEventFrame,
  formatResyncFrame,
  parseLastEventId,
} from '../src/index.js';
import type {
  ListenClient,
  ProjectMembershipProvider,
  SseRawResponse,
  StationEvent,
  StoredStreamEvent,
  StreamEvent,
} from '../src/index.js';

/** Project ids the fixtures route events to. */
const PROJECT_A = 'project-a';
const PROJECT_B = 'project-b';

/** Edit id every station fixture belongs to. */
const EDIT_ID = 'edit-1';

/**
 * Builds one valid station event row for the stream fixtures.
 *
 * @returns The station event.
 */
function stationEventFixture(): StationEvent {
  return {
    id: 'station-event-1',
    stationId: 'station-1',
    fromState: 'checking',
    toState: 'awaiting-approval',
    event: 'checks-passed',
    actor: 'user:alice-id',
    reason: 'checks passed',
    changedRanges: null,
    at: '2026-12-14T00:00:00.000Z',
  };
}

/**
 * Subscribes one viewer to a hub and collects every delivered event.
 *
 * @param hub - The hub to subscribe to.
 * @param userId - The viewer's account id.
 * @param isAdmin - Whether the viewer administers the instance.
 * @param afterSeq - Resume cursor (see `Last-Event-ID`).
 * @returns The collected events, the resync flag and the unsubscribe fn.
 */
async function collect(
  hub: EventHub,
  userId: string,
  isAdmin = false,
  afterSeq?: number,
): Promise<{
  events: StoredStreamEvent[];
  resync: boolean;
  unsubscribe: () => void;
}> {
  const events: StoredStreamEvent[] = [];
  const subscription = await hub.subscribe(
    { userId, isAdmin },
    (stored) => {
      events.push(stored);
    },
    afterSeq === undefined ? {} : { afterSeq },
  );
  return { events, resync: subscription.resync, unsubscribe: subscription.unsubscribe };
}

/**
 * Waits (briefly) until `predicate` holds, failing the test otherwise.
 *
 * @param predicate - Condition to wait for.
 * @param label - What the test was waiting for.
 */
async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  await vi.waitFor(
    () => {
      expect(predicate(), label).toBe(true);
    },
    { timeout: 2000, interval: 10 },
  );
}

/**
 * A fake SSE response for the attach-ordering tests: records the order of
 * headers and frames, and lets a test fire the socket close.
 */
class FakeSseResponse implements SseRawResponse {
  /** Actions in order: `headers` once, then each frame text. */
  readonly order: string[] = [];

  /** Frame text written after the headers. */
  readonly frames: string[] = [];

  /** Status passed to `writeHead`, unset until headers are sent. */
  status: number | undefined;

  /** Close and error listeners the writer registered. */
  readonly listeners: (() => void)[] = [];

  /**
   * Records the headers action.
   *
   * @param statusCode - HTTP status code.
   */
  writeHead(statusCode: number): void {
    this.status = statusCode;
    this.order.push('headers');
  }

  /**
   * Records one frame.
   *
   * @param chunk - The frame text.
   * @returns Always true (the fake never blocks).
   */
  write(chunk: string): boolean {
    this.frames.push(chunk);
    this.order.push(chunk);
    return true;
  }

  /**
   * Records one close or error listener.
   *
   * @param _event - Event name.
   * @param listener - Called when the fake socket closes.
   */
  on(_event: 'close' | 'error', listener: () => void): void {
    this.listeners.push(listener);
  }

  /** Fires every registered close/error listener, as a disconnect does. */
  emitClose(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

describe('BoundedEventLog', () => {
  it('assigns monotonic sequence numbers and reads after a cursor', () => {
    const log = new BoundedEventLog(10);
    const first = log.append({
      projectId: PROJECT_A,
      editId: EDIT_ID,
      userId: null,
      event: { type: 'station.changed', edit: EDIT_ID, event: stationEventFixture() },
    });
    const second = log.append({
      projectId: PROJECT_A,
      editId: EDIT_ID,
      userId: null,
      event: { type: 'station.changed', edit: EDIT_ID, event: stationEventFixture() },
    });
    expect(first.seq).toBe(1);
    expect(second.seq).toBe(2);
    expect(log.latestSeq).toBe(2);
    const replay = log.readAfter(1);
    expect(replay.gap).toBe(false);
    expect(replay.events.map((stored) => stored.seq)).toEqual([2]);
    expect(log.readAfter(2).events).toEqual([]);
    expect(log.readAfter(0).events.map((stored) => stored.seq)).toEqual([1, 2]);
  });

  it('bounds the log and reports a gap when the cursor was pruned', () => {
    const log = new BoundedEventLog(3);
    for (let index = 0; index < 5; index += 1) {
      log.append({
        projectId: PROJECT_A,
        editId: EDIT_ID,
        userId: null,
        event: { type: 'station.changed', edit: EDIT_ID, event: stationEventFixture() },
      });
    }
    expect(log.size).toBe(3);
    expect(log.oldestSeq).toBe(3);
    expect(log.latestSeq).toBe(5);
    // A cursor of 0 or 1 missed pruned events: the reader must resync.
    expect(log.readAfter(0).gap).toBe(true);
    expect(log.readAfter(1).gap).toBe(true);
    expect(log.readAfter(2).gap).toBe(false);
    expect(log.readAfter(2).events.map((stored) => stored.seq)).toEqual([3, 4, 5]);
    expect(EVENT_LOG_MAX_ENTRIES).toBe(1000);
  });
});

describe('EventHub filtering and resume', () => {
  it('delivers a station change only to members of its project', async () => {
    const memberships = new StaticProjectMemberships({
      'alice-id': [PROJECT_A],
      'bob-id': [PROJECT_B],
    });
    const hub = new EventHub({ memberships });
    const alice = await collect(hub, 'alice-id');
    const bob = await collect(hub, 'bob-id');
    await hub.publishStation(PROJECT_A, {
      type: 'station.changed',
      edit: EDIT_ID,
      event: stationEventFixture(),
    });
    await waitFor(() => alice.events.length === 1, 'alice receives the station change');
    expect(alice.events[0]?.event.type).toBe('station.changed');
    // Give any (wrong) delivery to bob a chance to land, then prove the
    // stream itself works by delivering his own project's event.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(bob.events).toEqual([]);
    await hub.publishStation(PROJECT_B, {
      type: 'station.changed',
      edit: EDIT_ID,
      event: stationEventFixture(),
    });
    await waitFor(() => bob.events.length === 1, 'bob receives his own project event');
    expect(alice.events).toHaveLength(1);
    alice.unsubscribe();
    bob.unsubscribe();
    hub.close();
  });

  it('lets an instance admin receive every project, but not other users notifications', async () => {
    const memberships = new StaticProjectMemberships({ 'alice-id': [PROJECT_A] });
    const hub = new EventHub({ memberships });
    const admin = await collect(hub, 'root-id', true);
    const alice = await collect(hub, 'alice-id');
    await hub.publishStation(PROJECT_B, {
      type: 'station.changed',
      edit: EDIT_ID,
      event: stationEventFixture(),
    });
    await waitFor(() => admin.events.length === 1, 'admin receives the other project');
    expect(alice.events).toEqual([]);
    await hub.publish({
      projectId: null,
      editId: null,
      userId: 'alice-id',
      event: {
        type: 'notification',
        notification: {
          id: 'notification-1',
          userId: 'alice-id',
          kind: 'station.waiting',
          ref: 'station:station-1',
          text: 'A station waits for you.',
          readAt: null,
          createdAt: '2026-12-14T00:00:00.000Z',
        },
      },
    });
    await waitFor(() => alice.events.length === 1, 'alice receives her notification');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(admin.events).toHaveLength(1);
    admin.unsubscribe();
    alice.unsubscribe();
    hub.close();
  });

  it('resumes from Last-Event-ID without replaying older or other-project events', async () => {
    const memberships = new StaticProjectMemberships({
      'alice-id': [PROJECT_A],
      'bob-id': [PROJECT_B],
    });
    const hub = new EventHub({ memberships });
    const first = await collect(hub, 'alice-id');
    await hub.publishStation(PROJECT_A, {
      type: 'station.changed',
      edit: EDIT_ID,
      event: stationEventFixture(),
    });
    await waitFor(() => first.events.length === 1, 'first delivery');
    const cursor = first.events[0]?.seq ?? 0;
    first.unsubscribe();
    await hub.publishStation(PROJECT_B, {
      type: 'station.changed',
      edit: EDIT_ID,
      event: stationEventFixture(),
    });
    await hub.publishStation(PROJECT_A, {
      type: 'station.changed',
      edit: EDIT_ID,
      event: stationEventFixture(),
    });
    const resumed = await collect(hub, 'alice-id', false, cursor);
    expect(resumed.resync).toBe(false);
    expect(resumed.events).toHaveLength(1);
    expect(resumed.events[0]?.seq).toBe(cursor + 2);
    resumed.unsubscribe();
    hub.close();
  });

  it('flags a resync when the resume cursor fell out of the bounded log', async () => {
    const memberships = new StaticProjectMemberships({ 'alice-id': [PROJECT_A] });
    const log = new BoundedEventLog(2);
    const hub = new EventHub({ memberships, log });
    for (let index = 0; index < 4; index += 1) {
      await hub.publishStation(PROJECT_A, {
        type: 'station.changed',
        edit: EDIT_ID,
        event: stationEventFixture(),
      });
    }
    const resumed = await collect(hub, 'alice-id', false, 0);
    expect(resumed.resync).toBe(true);
    expect(resumed.events.map((stored) => stored.seq)).toEqual([3, 4]);
    resumed.unsubscribe();
    hub.close();
  });

  it('stops delivering after unsubscribe', async () => {
    const memberships = new StaticProjectMemberships({ 'alice-id': [PROJECT_A] });
    const hub = new EventHub({ memberships });
    const alice = await collect(hub, 'alice-id');
    alice.unsubscribe();
    await hub.publishStation(PROJECT_A, {
      type: 'station.changed',
      edit: EDIT_ID,
      event: stationEventFixture(),
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(alice.events).toEqual([]);
    expect(hub.subscriberCount).toBe(0);
    hub.close();
  });

  it('stops delivering project events after a refresh revokes the membership', async () => {
    const grants = new Map<string, string[]>([['alice-id', [PROJECT_A]]]);
    let reads = 0;
    const memberships: ProjectMembershipProvider = {
      projectsOf: (userId: string): Promise<ReadonlySet<string>> => {
        reads += 1;
        return Promise.resolve(new Set(grants.get(userId) ?? []));
      },
    };
    const hub = new EventHub({ memberships, membershipRefreshMs: 10 });
    const alice = await collect(hub, 'alice-id');
    await hub.publishStation(PROJECT_A, {
      type: 'station.changed',
      edit: EDIT_ID,
      event: stationEventFixture(),
    });
    await waitFor(() => alice.events.length === 1, 'granted delivery before the revocation');
    grants.delete('alice-id');
    await waitFor(() => reads >= 2, 'membership refresh');
    // Let the refreshed snapshot land before publishing again.
    await new Promise((resolve) => setTimeout(resolve, 30));
    await hub.publishStation(PROJECT_A, {
      type: 'station.changed',
      edit: EDIT_ID,
      event: stationEventFixture(),
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(alice.events).toHaveLength(1);
    alice.unsubscribe();
    hub.close();
  });
});

describe('SSE attach ordering', () => {
  it('replays an event published while the membership lookup is in flight', async () => {
    let releaseMembership = (): void => undefined;
    const membershipRead = new Promise<void>((resolve) => {
      releaseMembership = resolve;
    });
    let reads = 0;
    const memberships: ProjectMembershipProvider = {
      projectsOf: (): Promise<ReadonlySet<string>> => {
        reads += 1;
        return membershipRead.then(() => new Set([PROJECT_A]));
      },
    };
    const hub = new EventHub({ memberships, membershipRefreshMs: 0 });
    const raw = new FakeSseResponse();
    const attaching = attachEventStream(
      raw,
      hub,
      { userId: 'alice-id', isAdmin: false },
      undefined,
    );
    await waitFor(() => reads === 1, 'membership lookup started');
    await hub.publishStation(PROJECT_A, {
      type: 'station.changed',
      edit: EDIT_ID,
      event: stationEventFixture(),
    });
    releaseMembership();
    await attaching;
    expect(raw.status).toBe(200);
    expect(raw.order[0]).toBe('headers');
    expect(raw.frames.join('')).toContain('event: station.changed');
    expect(hub.subscriberCount).toBe(1);
    hub.close();
  });

  it('drops the subscription when the client disconnects during the lookup', async () => {
    let releaseMembership = (): void => undefined;
    const membershipRead = new Promise<void>((resolve) => {
      releaseMembership = resolve;
    });
    const memberships: ProjectMembershipProvider = {
      projectsOf: (): Promise<ReadonlySet<string>> =>
        membershipRead.then(() => new Set([PROJECT_A])),
    };
    const hub = new EventHub({ memberships, membershipRefreshMs: 0 });
    const raw = new FakeSseResponse();
    const attaching = attachEventStream(
      raw,
      hub,
      { userId: 'alice-id', isAdmin: false },
      undefined,
    );
    await waitFor(() => raw.listeners.length === 2, 'close and error listeners attached');
    raw.emitClose();
    releaseMembership();
    await attaching;
    expect(hub.subscriberCount).toBe(0);
    expect(raw.status).toBeUndefined();
  });

  it('rejects before any headers when the membership read fails', async () => {
    const memberships: ProjectMembershipProvider = {
      projectsOf: (): Promise<ReadonlySet<string>> =>
        Promise.reject(new Error('membership store unavailable')),
    };
    const hub = new EventHub({ memberships, membershipRefreshMs: 0 });
    const raw = new FakeSseResponse();
    await expect(
      attachEventStream(raw, hub, { userId: 'alice-id', isAdmin: false }, undefined),
    ).rejects.toThrow('membership store unavailable');
    expect(raw.status).toBeUndefined();
    expect(raw.frames).toEqual([]);
    hub.close();
  });
});

describe('EventHub progress coalescing and job events', () => {
  it('coalesces progress to one trailing update per window per job', async () => {
    let nowMs = 1_000;
    const memberships = new StaticProjectMemberships({ 'alice-id': [PROJECT_A] });
    const hub = new EventHub({
      memberships,
      now: () => nowMs,
      progressWindowMs: 120,
    });
    const alice = await collect(hub, 'alice-id');
    for (let done = 1; done <= 5; done += 1) {
      await hub.publishProgress(PROJECT_A, {
        type: 'progress',
        job: 'job-1',
        edit: EDIT_ID,
        node: 'matte',
        stage: 'running',
        done,
        total: 10,
        unit: 'frames',
      });
    }
    // First update went out at once; the rest are inside the window.
    expect(alice.events).toHaveLength(1);
    await waitFor(() => alice.events.length === 2, 'trailing progress update');
    const trailing = alice.events[1]?.event;
    expect(trailing?.type).toBe('progress');
    if (trailing?.type === 'progress') {
      expect(trailing.done).toBe(5);
    }
    // After the clock moves past the window, the next update is immediate.
    nowMs += 200;
    await hub.publishProgress(PROJECT_A, {
      type: 'progress',
      job: 'job-1',
      edit: EDIT_ID,
      node: 'matte',
      stage: 'over',
      done: 6,
      total: 10,
      unit: 'frames',
    });
    expect(alice.events).toHaveLength(3);
    alice.unsubscribe();
    hub.close();
  });

  it('flushes held progress before the terminal job event', async () => {
    const memberships = new StaticProjectMemberships({ 'alice-id': [PROJECT_A] });
    const hub = new EventHub({ memberships, progressWindowMs: 10_000 });
    const alice = await collect(hub, 'alice-id');
    await hub.publishProgress(PROJECT_A, {
      type: 'progress',
      job: 'job-2',
      edit: EDIT_ID,
      node: 'matte',
      stage: 'running',
      done: 1,
      total: 10,
      unit: 'frames',
    });
    await hub.publishProgress(PROJECT_A, {
      type: 'progress',
      job: 'job-2',
      edit: EDIT_ID,
      node: 'matte',
      stage: 'running',
      done: 2,
      total: 10,
      unit: 'frames',
    });
    expect(alice.events).toHaveLength(1);
    await hub.publishJob(PROJECT_A, {
      type: 'job',
      job: 'job-2',
      edit: EDIT_ID,
      state: 'done',
    });
    expect(alice.events.map((stored) => stored.event.type)).toEqual([
      'progress',
      'progress',
      'job',
    ]);
    const held = alice.events[1]?.event;
    if (held?.type === 'progress') {
      expect(held.done).toBe(2);
    }
    alice.unsubscribe();
    hub.close();
  });

  it('carries queue position and ETA on job events and presence on presence events', async () => {
    const memberships = new StaticProjectMemberships({ 'alice-id': [PROJECT_A] });
    const hub = new EventHub({ memberships });
    const alice = await collect(hub, 'alice-id');
    await hub.publishJob(PROJECT_A, {
      type: 'job',
      job: 'job-3',
      edit: EDIT_ID,
      pool: 'heavy',
      state: 'queued',
      position: 4,
      etaSeconds: 300,
    });
    await hub.setPresence({
      type: 'presence.updated',
      userId: 'bob-id',
      projectId: PROJECT_A,
      edit: EDIT_ID,
      station: 'station-1',
      state: 'holding',
    });
    await waitFor(() => alice.events.length === 2, 'job queue and presence events');
    const jobEvent: StreamEvent | undefined = alice.events[0]?.event;
    expect(jobEvent).toMatchObject({
      type: 'job',
      job: 'job-3',
      pool: 'heavy',
      state: 'queued',
      position: 4,
      etaSeconds: 300,
    });
    expect(alice.events[1]?.event).toMatchObject({
      type: 'presence.updated',
      userId: 'bob-id',
      state: 'holding',
    });
    alice.unsubscribe();
    hub.close();
  });
});

describe('fanout across app instances over one shared log', () => {
  it('delivers through 1 s-style polling when two hubs share one in-process log', async () => {
    const memberships = new StaticProjectMemberships({ 'alice-id': [PROJECT_A] });
    const log = new BoundedEventLog(100);
    const hubA = new EventHub({ memberships, log });
    const hubB = new EventHub({ memberships, log, pollIntervalMs: 20 });
    const alice = await collect(hubB, 'alice-id');
    await hubA.publishStation(PROJECT_A, {
      type: 'station.changed',
      edit: EDIT_ID,
      event: stationEventFixture(),
    });
    await waitFor(() => alice.events.length === 1, 'polling fanout delivery');
    alice.unsubscribe();
    hubA.close();
    hubB.close();
  });

  it('fans out over LISTEN/NOTIFY between two hubs sharing one in-process log', async () => {
    const memberships = new StaticProjectMemberships({ 'alice-id': [PROJECT_A] });
    const log = new BoundedEventLog(100);
    const listeners = new Set<(payload: string) => void>();
    /**
     * One fake direct-connection client on the shared bus.
     *
     * @returns The fake listen client.
     */
    function fakeClient(): ListenClient {
      return {
        query: (sql: string, params?: readonly unknown[]): Promise<unknown> => {
          if (sql.includes('pg_notify')) {
            const rawPayload: unknown = params?.[1];
            const payload = typeof rawPayload === 'string' ? rawPayload : '';
            for (const listener of listeners) {
              listener(payload);
            }
          }
          return Promise.resolve(undefined);
        },
        setNotificationListener: (listener: ((payload: string) => void) | null): void => {
          if (listener !== null) {
            listeners.add(listener);
          }
        },
      };
    }
    const hubA = new EventHub({ memberships, log, listenClient: fakeClient() });
    const hubB = new EventHub({ memberships, log, listenClient: fakeClient() });
    await hubA.connectFanout();
    await hubB.connectFanout();
    const aliceOnA = await collect(hubA, 'alice-id');
    const aliceOnB = await collect(hubB, 'alice-id');
    await hubA.publishStation(PROJECT_A, {
      type: 'station.changed',
      edit: EDIT_ID,
      event: stationEventFixture(),
    });
    await waitFor(() => aliceOnB.events.length === 1, 'LISTEN/NOTIFY delivery to the other hub');
    await waitFor(() => aliceOnA.events.length === 1, 'local delivery on the publishing hub');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(aliceOnA.events).toHaveLength(1);
    expect(aliceOnB.events).toHaveLength(1);
    aliceOnA.unsubscribe();
    aliceOnB.unsubscribe();
    hubA.close();
    hubB.close();
  });
});

describe('notifications', () => {
  it('stores, streams only to the recipient, and marks read once', async () => {
    const memberships = new StaticProjectMemberships({
      'alice-id': [PROJECT_A],
      'bob-id': [PROJECT_B],
    });
    const hub = new EventHub({ memberships });
    const service = new NotificationService(new InMemoryNotificationStore(), hub, {
      now: () => new Date('2026-12-14T00:00:00.000Z'),
    });
    const alice = await collect(hub, 'alice-id');
    const bob = await collect(hub, 'bob-id');
    const created = await service.notify({
      userId: 'alice-id',
      kind: 'station.waiting',
      ref: 'station:station-1',
      text: 'The captions station waits for you.',
    });
    expect(created.readAt).toBeNull();
    expect(created.ref).toBe('station:station-1');
    await waitFor(() => alice.events.length === 1, 'recipient receives the notification event');
    expect(alice.events[0]?.event).toMatchObject({
      type: 'notification',
      notification: { id: created.id, kind: 'station.waiting' },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(bob.events).toEqual([]);
    expect(await service.unreadCount('alice-id')).toBe(1);
    expect(await service.markRead('alice-id', created.id)).toBe(true);
    expect(await service.markRead('alice-id', created.id)).toBe(false);
    expect(await service.markRead('bob-id', created.id)).toBe(false);
    expect(await service.unreadCount('alice-id')).toBe(0);
    const listed = await service.listForUser('alice-id');
    expect(listed).toHaveLength(1);
    expect(listed[0]?.readAt).not.toBeNull();
    alice.unsubscribe();
    bob.unsubscribe();
    hub.close();
  });
});

describe('SSE framing', () => {
  it('frames an event with its sequence id, type and JSON data', () => {
    const stored: StoredStreamEvent = {
      seq: 7,
      at: '2026-12-14T00:00:00.000Z',
      projectId: PROJECT_A,
      editId: EDIT_ID,
      userId: null,
      event: { type: 'station.changed', edit: EDIT_ID, event: stationEventFixture() },
    };
    const frame = formatEventFrame(stored);
    expect(frame).toContain('id: 7\n');
    expect(frame).toContain('event: station.changed\n');
    expect(frame).toContain('"type":"station.changed"');
    expect(frame.endsWith('\n\n')).toBe(true);
    expect(formatResyncFrame()).toContain('event: stream.resync');
  });

  it('parses Last-Event-ID and refuses garbage with CR-E9512', () => {
    expect(parseLastEventId(undefined)).toBeUndefined();
    expect(parseLastEventId('42')).toBe(42);
    expect(parseLastEventId('0')).toBe(0);
    for (const bad of ['abc', '-1', '1.5', '', '999999999999999999999']) {
      let code: string | undefined;
      try {
        parseLastEventId(bad);
      } catch (error) {
        code =
          typeof error === 'object' && error !== null && 'finding' in error
            ? (error as { finding: { code: string } }).finding.code
            : 'no-finding';
      }
      expect(code, bad).toBe('CR-E9512');
    }
  });
});
