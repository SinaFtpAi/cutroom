import { afterEach, describe, expect, it } from 'vitest';

import {
  AuthService,
  BoundedEventLog,
  InMemoryAccountStore,
  InMemoryNotificationStore,
  NOTIFY_CHANNEL,
  StaticProjectMemberships,
  createServerApp,
} from '../src/index.js';
import type {
  ListenClient,
  ProjectMembershipProvider,
  ServerApp,
  StationEvent,
} from '../src/index.js';

/** Password every seeded account shares in these tests. */
const SEED_PASSWORD = 'correct horse battery';

/** Project ids for the two membership groups. */
const PROJECT_A = 'project-a';
const PROJECT_B = 'project-b';

/** Edit id the station fixtures belong to. */
const EDIT_ID = 'edit-1';

/** Running test servers, closed after each test. */
const running: ServerApp[] = [];

/** Open client streams, aborted after each test. */
const streams: SseClient[] = [];

/**
 * One station event row for the HTTP fixtures.
 *
 * @returns The station event.
 */
function stationEventFixture(): StationEvent {
  return {
    id: 'station-event-http-1',
    stationId: 'station-http-1',
    fromState: 'checking',
    toState: 'awaiting-approval',
    event: 'checks-passed',
    actor: 'user:alice',
    reason: 'checks passed',
    changedRanges: null,
    at: '2026-12-14T00:00:00.000Z',
  };
}

/**
 * Starts one serving instance on an ephemeral port.
 *
 * @param options - App options (a shared store/log makes two app
 *   instances in this one OS process; the log object itself is not
 *   shared across processes).
 * @returns The app and its base URL.
 */
async function startServer(
  options: Parameters<typeof createServerApp>[0],
): Promise<{ app: ServerApp; baseUrl: string }> {
  const app = createServerApp(options);
  running.push(app);
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  return { app, baseUrl: address.replace('[::1]', '127.0.0.1') };
}

/**
 * One collected SSE client: frames arrive into `buffer` as they land.
 */
interface SseClient {
  /** Everything received so far. */
  buffer: string;
  /** HTTP status and headers of the stream response. */
  status: number;
  contentType: string | null;
  /** Stops the reader and aborts the fetch. */
  close: () => void;
}

/**
 * Opens one event stream against a running server and collects its frames.
 *
 * @param baseUrl - Server base URL.
 * @param cookie - Session cookie from sign-in.
 * @param lastEventId - Optional resume cursor header.
 * @returns The collecting client.
 */
async function openStream(
  baseUrl: string,
  cookie: string,
  lastEventId?: string,
): Promise<SseClient> {
  const controller = new AbortController();
  const headers: Record<string, string> = { cookie };
  if (lastEventId !== undefined) {
    headers['last-event-id'] = lastEventId;
  }
  const response = await fetch(`${baseUrl}/api/events`, { headers, signal: controller.signal });
  const client: SseClient = {
    buffer: '',
    status: response.status,
    contentType: response.headers.get('content-type'),
    close: (): void => {
      controller.abort();
    },
  };
  streams.push(client);
  const body = response.body;
  if (body !== null) {
    void (async (): Promise<void> => {
      const reader = body.getReader();
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) {
            break;
          }
          client.buffer += decoder.decode(chunk.value as Uint8Array, { stream: true });
        }
      } catch {
        // The test aborts the stream on purpose; nothing more can land.
      }
    })();
  }
  return client;
}

/**
 * Waits until `client.buffer` contains `needle` (or fails the test).
 *
 * @param client - The collecting client.
 * @param needle - Text to wait for.
 * @param timeoutMs - Deadline in milliseconds.
 */
async function waitForText(client: SseClient, needle: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (client.buffer.includes(needle)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${needle} in stream. Buffer: ${client.buffer}`);
}

/**
 * Signs one account in through a running server.
 *
 * @param baseUrl - Server base URL.
 * @param name - Account name.
 * @returns The session cookie line.
 */
async function login(baseUrl: string, name: string): Promise<string> {
  const response = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, password: SEED_PASSWORD }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const setCookie = response.headers.get('set-cookie') ?? '';
  return setCookie.split(';')[0] ?? '';
}

/**
 * Seeds one viewer account in a shared store.
 *
 * @param store - The shared account store.
 * @param name - Account name.
 * @returns The created account id.
 */
async function seedAccount(store: InMemoryAccountStore, name: string): Promise<string> {
  const service = new AuthService(store);
  const user = await service.createUser({
    name,
    displayName: name,
    password: SEED_PASSWORD,
    role: 'viewer',
    isAdmin: false,
  });
  return user.id;
}

afterEach(async () => {
  for (const stream of streams.splice(0)) {
    stream.close();
  }
  for (const app of running.splice(0).reverse()) {
    await app.close();
  }
});

describe('GET /api/events', () => {
  it('refuses a signed-out stream and a garbage Last-Event-ID', async () => {
    const store = new InMemoryAccountStore();
    const memberships = new StaticProjectMemberships({});
    const { app, baseUrl } = await startServer({ store, memberships, pollIntervalMs: 0 });
    await seedAccount(store, 'alice');
    const signedOut = await fetch(`${baseUrl}/api/events`);
    expect(signedOut.status).toBe(401);
    await signedOut.body?.cancel();
    const cookie = await login(baseUrl, 'alice');
    const bad = await app.inject({
      method: 'GET',
      url: '/api/events',
      headers: { cookie, 'last-event-id': 'not-a-number' },
    });
    expect(bad.statusCode).toBe(400);
    const body = JSON.parse(bad.body) as { findings: { code: string }[] };
    expect(body.findings[0]?.code).toBe('CR-E9512');
  });

  it('ends an open event stream at shutdown so app.close() finishes', async () => {
    const store = new InMemoryAccountStore();
    const memberships = new StaticProjectMemberships({});
    const { app, baseUrl } = await startServer({ store, memberships, pollIntervalMs: 0 });
    await seedAccount(store, 'alice');
    const client = await openStream(baseUrl, await login(baseUrl, 'alice'));
    expect(client.status).toBe(200);

    // The client stays connected on purpose: graceful shutdown must
    // end the stream itself instead of waiting (fix round).
    const closed = await Promise.race([
      app.close().then(() => 'closed' as const),
      new Promise<'timeout'>((resolvePromise) => {
        setTimeout(() => {
          resolvePromise('timeout');
        }, 3000);
      }),
    ]);
    expect(closed).toBe('closed');
    // Already closed by the test; keep afterEach from closing again.
    running.splice(running.indexOf(app), 1);
  });

  it('ends a stream whose membership lookup was still pending when shutdown began', async () => {
    const store = new InMemoryAccountStore();
    let releaseMembership!: () => void;
    const membershipGate = new Promise<void>((resolvePromise) => {
      releaseMembership = resolvePromise;
    });
    let lookupStarted!: () => void;
    const lookupStartedPromise = new Promise<void>((resolvePromise) => {
      lookupStarted = resolvePromise;
    });
    const memberships: ProjectMembershipProvider = {
      projectsOf: async () => {
        lookupStarted();
        await membershipGate;
        return new Set<string>();
      },
    };
    const { app, baseUrl } = await startServer({ store, memberships, pollIntervalMs: 0 });
    await seedAccount(store, 'alice');
    const controller = new AbortController();
    const pending = fetch(`${baseUrl}/api/events`, {
      headers: { cookie: await login(baseUrl, 'alice') },
      signal: controller.signal,
    }).catch(() => undefined);
    await lookupStartedPromise;

    // preClose drains the set while the attachment is still awaiting
    // the membership read, then the handler resumes and must not leave
    // an open stream behind (fix round).
    const closing = app.close().then(() => 'closed' as const);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
    releaseMembership();
    const outcome = await Promise.race([
      closing,
      new Promise<'timeout'>((resolvePromise) => {
        setTimeout(() => {
          resolvePromise('timeout');
        }, 2000);
      }),
    ]);
    expect(outcome).toBe('closed');
    controller.abort();
    await pending;
    running.splice(running.indexOf(app), 1);
  });

  it('delivers a station change to a subscribed client within a second', async () => {
    const store = new InMemoryAccountStore();
    const memberships = new StaticProjectMemberships(new Map());
    const { app, baseUrl } = await startServer({ store, memberships, pollIntervalMs: 0 });
    const aliceId = await seedAccount(store, 'alice');
    memberships.grant(aliceId, PROJECT_A);
    const client = await openStream(baseUrl, await login(baseUrl, 'alice'));
    expect(client.status).toBe(200);
    expect(client.contentType).toContain('text/event-stream');
    const startedAt = Date.now();
    await app.eventHub.publishStation(PROJECT_A, {
      type: 'station.changed',
      edit: EDIT_ID,
      event: stationEventFixture(),
    });
    await waitForText(client, 'event: station.changed', 1000);
    expect(Date.now() - startedAt).toBeLessThan(1000);
    expect(client.buffer).toMatch(/id: \d+\n/);
  });

  it('resumes after reconnect and delivers across two app instances over one shared log', async () => {
    const store = new InMemoryAccountStore();
    const log = new BoundedEventLog(100);
    const memberships = new StaticProjectMemberships(new Map());
    const notificationStore = new InMemoryNotificationStore();
    const serverA = await startServer({
      store,
      memberships,
      eventLog: log,
      notificationStore,
      pollIntervalMs: 25,
    });
    const serverB = await startServer({
      store,
      memberships,
      eventLog: log,
      notificationStore,
      pollIntervalMs: 25,
    });
    const aliceId = await seedAccount(store, 'alice');
    const bobId = await seedAccount(store, 'bob');
    memberships.grant(aliceId, PROJECT_A);
    memberships.grant(bobId, PROJECT_B);
    const aliceOnB = await openStream(serverB.baseUrl, await login(serverB.baseUrl, 'alice'));
    const bobOnB = await openStream(serverB.baseUrl, await login(serverB.baseUrl, 'bob'));

    // Published on process A, must reach the client subscribed to process B.
    await serverA.app.eventHub.publishStation(PROJECT_A, {
      type: 'station.changed',
      edit: EDIT_ID,
      event: stationEventFixture(),
    });
    await waitForText(aliceOnB, 'event: station.changed', 1000);
    const firstFrame = /id: (\d+)\n/.exec(aliceOnB.buffer);
    expect(firstFrame).not.toBeNull();
    const cursor = firstFrame?.[1] ?? '0';
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(bobOnB.buffer).not.toContain('station.changed');

    // A notification created on A reaches only its recipient on B.
    await serverA.app.notifications.notify({
      userId: aliceId,
      kind: 'station.waiting',
      ref: 'station:station-http-1',
      text: 'The station waits for you.',
    });
    await waitForText(aliceOnB, 'event: notification');
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(bobOnB.buffer).not.toContain('notification');

    // Reconnect with the cursor: the missed station event replays, the
    // already-seen frames and the other project's event do not.
    aliceOnB.close();
    streams.splice(streams.indexOf(aliceOnB), 1);
    await serverA.app.eventHub.publishStation(PROJECT_B, {
      type: 'station.changed',
      edit: EDIT_ID,
      event: stationEventFixture(),
    });
    await serverA.app.eventHub.publishStation(PROJECT_A, {
      type: 'station.changed',
      edit: EDIT_ID,
      event: stationEventFixture(),
    });
    const resumed = await openStream(
      serverB.baseUrl,
      await login(serverB.baseUrl, 'alice'),
      cursor,
    );
    await waitForText(resumed, 'event: station.changed');
    const ids = [...resumed.buffer.matchAll(/^id: (\d+)$/gm)].map((match) => Number(match[1]));
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      expect(id).toBeGreaterThan(Number(cursor));
    }
    expect(resumed.buffer).not.toContain('stream.resync');
  });

  it('starts LISTEN/NOTIFY on the supplied client when the app becomes ready', async () => {
    const statements: string[] = [];
    let listener: ((payload: string) => void) | null = null;
    const client: ListenClient = {
      query: (sql: string): Promise<unknown> => {
        statements.push(sql);
        return Promise.resolve();
      },
      setNotificationListener: (next): void => {
        listener = next;
      },
    };
    await startServer({
      store: new InMemoryAccountStore(),
      listenClient: client,
      pollIntervalMs: 0,
    });
    expect(statements).toContain(`LISTEN ${NOTIFY_CHANNEL}`);
    expect(listener).not.toBeNull();
  });

  it('refuses to become ready when the supplied LISTEN fails', async () => {
    const app = createServerApp({
      store: new InMemoryAccountStore(),
      listenClient: {
        query: (): Promise<unknown> => Promise.reject(new Error('LISTEN refused')),
        setNotificationListener: (): void => undefined,
      },
      pollIntervalMs: 0,
    });
    await expect(app.ready()).rejects.toThrow('LISTEN refused');
    // Fastify rethrows the ready error from close; the test already saw it.
    await app.close().catch(() => undefined);
  });

  it('answers a membership read failure with an envelope, not a hijacked empty stream', async () => {
    const store = new InMemoryAccountStore();
    const memberships = {
      projectsOf: (): Promise<ReadonlySet<string>> =>
        Promise.reject(new Error('membership store unavailable')),
    };
    const { baseUrl } = await startServer({ store, memberships, pollIntervalMs: 0 });
    await seedAccount(store, 'alice');
    const response = await fetch(`${baseUrl}/api/events`, {
      headers: { cookie: await login(baseUrl, 'alice') },
    });
    expect(response.status).toBe(500);
    const body = (await response.json()) as { findings: { code: string }[] };
    expect(body.findings[0]?.code).toBe('CR-E0003');
  });
});
