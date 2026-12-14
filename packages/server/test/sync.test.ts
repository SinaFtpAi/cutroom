import { describe, expect, it } from 'vitest';

import { IssueSyncEventSchema } from '@cutroom/core';

import { CSRF_HEADER_NAME, createServerApp } from '../src/index.js';
import type { ServerApp } from '../src/index.js';

/** Password shared by every seeded sync account. */
const SYNC_PASSWORD = 'correct horse battery';

/** One client event id the sync client owns; the server must dedupe on it. */
const CLIENT_EVENT_ID = '00000000-0000-4000-8000-0000000000aa';

/** Edit id carried by a section 16 core-shaped issue event (`edit`). */
const EDIT_ID = '00000000-0000-4000-8000-0000000000bb';

/** Run id carried by a section 16 core-shaped issue event (`run`). */
const RUN_ID = '00000000-0000-4000-8000-0000000000cc';

/** Author id a feedback body claims; it is never the stored author. */
const CLAIMED_AUTHOR_ID = '00000000-0000-4000-8000-0000000000dd';

/** Builds an app whose clock is pinned, so stamps are deterministic. */
function syncApp(): ServerApp {
  return createServerApp({ now: () => new Date('2026-12-14T00:00:00.000Z') });
}

/**
 * Reads the `result` payload of one response envelope.
 *
 * @param body - Raw response body.
 * @returns The envelope result, untyped for the assertion at hand.
 */
function resultOf(body: string): unknown {
  return (JSON.parse(body) as { result: unknown }).result;
}

/**
 * Seeds one operator account and signs it in.
 *
 * @param app - The app under test.
 * @returns The session cookie, CSRF token, plaintext session token and user id.
 */
async function operatorSession(app: ServerApp): Promise<{
  cookie: string;
  csrfToken: string;
  sessionToken: string;
  userId: string;
}> {
  await app.serverService.createUser({
    name: 'sync-operator',
    displayName: 'Sync Operator',
    password: SYNC_PASSWORD,
    role: 'operator',
    isAdmin: false,
  });
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { name: 'sync-operator', password: SYNC_PASSWORD },
  });
  expect(login.statusCode, login.body).toBe(200);
  const body = JSON.parse(login.body) as {
    result: { csrfToken: string; user: { id: string } };
  };
  const setCookie = login.headers['set-cookie'];
  const cookieLine = String(Array.isArray(setCookie) ? setCookie[0] : setCookie);
  const cookie = cookieLine.split(';')[0] ?? '';
  const sessionToken = cookie.split('=')[1] ?? '';
  return { cookie, csrfToken: body.result.csrfToken, sessionToken, userId: body.result.user.id };
}

describe('issue-event sync handler (P9.12)', () => {
  it('stores one event by its client id and dedupes a resend', async () => {
    const app = syncApp();
    try {
      const { cookie, csrfToken } = await operatorSession(app);
      const payload = {
        id: CLIENT_EVENT_ID,
        source: 'sync',
        kind: 'crash',
        text: 'The exporter crashed on a still.',
        fingerprint: 'b'.repeat(64),
      };
      const first = await app.inject({
        method: 'POST',
        url: '/api/issue-events',
        headers: { cookie, [CSRF_HEADER_NAME]: csrfToken },
        payload,
      });
      expect(first.statusCode, first.body).toBe(200);
      expect(resultOf(first.body)).toEqual({ id: CLIENT_EVENT_ID });

      // The ack was lost (or the client died before marking pushedAt):
      // the same event id comes again and must not duplicate.
      const resent = await app.inject({
        method: 'POST',
        url: '/api/issue-events',
        headers: { cookie, [CSRF_HEADER_NAME]: csrfToken },
        payload,
      });
      expect(resent.statusCode, resent.body).toBe(200);
      expect(resultOf(resent.body)).toEqual({ id: CLIENT_EVENT_ID });
      expect(app.syncStore.listIssueEvents()).toHaveLength(1);
      expect(app.syncStore.listIssueEvents()[0]).toMatchObject({
        id: CLIENT_EVENT_ID,
        text: 'The exporter crashed on a still.',
      });
    } finally {
      await app.close();
    }
  });

  it('accepts a core-shaped payload verbatim, mapping edit and run to stored ids', async () => {
    const app = syncApp();
    try {
      const { cookie, csrfToken, userId } = await operatorSession(app);
      // The exact section 16 shape the core writes and the CLI posts
      // verbatim: `edit` and `run`, never `editId`/`runId`.
      const payload = IssueSyncEventSchema.parse({
        id: CLIENT_EVENT_ID,
        source: 'sync',
        kind: 'crash',
        text: 'The exporter crashed on a still.',
        fingerprint: 'b'.repeat(64),
        edit: EDIT_ID,
        run: RUN_ID,
        at: '2026-12-14T00:00:00.000Z',
      });
      const response = await app.inject({
        method: 'POST',
        url: '/api/issue-events',
        headers: { cookie, [CSRF_HEADER_NAME]: csrfToken },
        payload,
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(resultOf(response.body)).toEqual({ id: CLIENT_EVENT_ID });

      const stored = app.syncStore.listIssueEvents()[0];
      expect(stored).toMatchObject({
        id: CLIENT_EVENT_ID,
        editId: EDIT_ID,
        runId: RUN_ID,
        authorId: userId,
      });
      // The wire names stop at the boundary; storage keeps the column names.
      expect(Object.hasOwn(stored ?? {}, 'edit')).toBe(false);
      expect(Object.hasOwn(stored ?? {}, 'run')).toBe(false);
    } finally {
      await app.close();
    }
  });

  it('generates an id when the caller (flag button) sends none', async () => {
    const app = syncApp();
    try {
      const { cookie, csrfToken } = await operatorSession(app);
      const response = await app.inject({
        method: 'POST',
        url: '/api/issue-events',
        headers: { cookie, [CSRF_HEADER_NAME]: csrfToken },
        payload: { source: 'person', kind: 'flag', text: 'Flagged from the app.' },
      });
      expect(response.statusCode, response.body).toBe(200);
      const result = resultOf(response.body) as { id: string };
      expect(result.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(app.syncStore.listIssueEvents()).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('rejects a non-UUID client id at the boundary', async () => {
    const app = syncApp();
    try {
      const { cookie, csrfToken } = await operatorSession(app);
      const response = await app.inject({
        method: 'POST',
        url: '/api/issue-events',
        headers: { cookie, [CSRF_HEADER_NAME]: csrfToken },
        payload: { id: 'not-a-uuid', source: 'sync', kind: 'flag', text: 'Bad id.' },
      });
      expect(response.statusCode, response.body).toBe(400);
      const body = JSON.parse(response.body) as { findings: { code: string }[] };
      expect(body.findings[0]?.code).toBe('CR-E9505');
      expect(app.syncStore.listIssueEvents()).toHaveLength(0);
    } finally {
      await app.close();
    }
  });
});

describe('feedback-event sync handler (P9.12)', () => {
  it('stores one feedback event by its client id and dedupes a resend', async () => {
    const app = syncApp();
    try {
      const { cookie, csrfToken } = await operatorSession(app);
      const payload = {
        id: CLIENT_EVENT_ID,
        kind: 'note',
        text: 'The caption reads backwards here.',
        station: 'captions',
      };
      const first = await app.inject({
        method: 'POST',
        url: '/api/feedback-events',
        headers: { cookie, [CSRF_HEADER_NAME]: csrfToken },
        payload,
      });
      expect(first.statusCode, first.body).toBe(200);
      expect(resultOf(first.body)).toEqual({ id: CLIENT_EVENT_ID });

      const resent = await app.inject({
        method: 'POST',
        url: '/api/feedback-events',
        headers: { cookie, [CSRF_HEADER_NAME]: csrfToken },
        payload,
      });
      expect(resent.statusCode, resent.body).toBe(200);
      expect(app.syncStore.listFeedbackEvents()).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('stores the session user as author, never a claimed body authorId', async () => {
    const app = syncApp();
    try {
      const { cookie, csrfToken, userId } = await operatorSession(app);
      const response = await app.inject({
        method: 'POST',
        url: '/api/feedback-events',
        headers: { cookie, [CSRF_HEADER_NAME]: csrfToken },
        payload: {
          id: CLIENT_EVENT_ID,
          kind: 'note',
          text: 'Feedback attributed to someone else.',
          authorId: CLAIMED_AUTHOR_ID,
        },
      });
      expect(response.statusCode, response.body).toBe(200);

      const stored = app.syncStore.listFeedbackEvents()[0];
      // The authenticated session is the verified author; the body claim
      // is kept only as a separate unverified field, never as authorId.
      expect(stored?.authorId).toBe(userId);
      expect(stored?.authorId).not.toBe(CLAIMED_AUTHOR_ID);
      expect(stored?.claimedAuthorId).toBe(CLAIMED_AUTHOR_ID);
    } finally {
      await app.close();
    }
  });
});

describe('bearer session token for sync (P9.12)', () => {
  it('accepts a Bearer session token without cookie or CSRF header', async () => {
    const app = syncApp();
    try {
      const { sessionToken } = await operatorSession(app);
      const response = await app.inject({
        method: 'POST',
        url: '/api/issue-events',
        headers: { authorization: `Bearer ${sessionToken}` },
        payload: {
          id: CLIENT_EVENT_ID,
          source: 'sync',
          kind: 'crash',
          text: 'Pushed with CUTROOM_TOKEN.',
        },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(app.syncStore.listIssueEvents()).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('refuses an unknown bearer token as signed out', async () => {
    const app = syncApp();
    try {
      await operatorSession(app);
      const response = await app.inject({
        method: 'POST',
        url: '/api/issue-events',
        headers: { authorization: 'Bearer not-a-real-token' },
        payload: { source: 'sync', kind: 'crash', text: 'Nope.' },
      });
      expect(response.statusCode, response.body).toBe(401);
      expect(app.syncStore.listIssueEvents()).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('still enforces the route minimum role for bearer callers', async () => {
    const app = syncApp();
    try {
      await app.serverService.createUser({
        name: 'sync-viewer',
        displayName: 'Sync Viewer',
        password: SYNC_PASSWORD,
        role: 'viewer',
        isAdmin: false,
      });
      const login = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { name: 'sync-viewer', password: SYNC_PASSWORD },
      });
      const setCookie = login.headers['set-cookie'];
      const cookieLine = String(Array.isArray(setCookie) ? setCookie[0] : setCookie);
      const sessionToken = (cookieLine.split(';')[0] ?? '').split('=')[1] ?? '';
      const response = await app.inject({
        method: 'POST',
        url: '/api/issue-events',
        headers: { authorization: `Bearer ${sessionToken}` },
        payload: { source: 'sync', kind: 'crash', text: 'Viewers cannot push.' },
      });
      // Operator minimum: a viewer session is a 403, not a silent accept.
      expect(response.statusCode, response.body).toBe(403);
      expect(app.syncStore.listIssueEvents()).toHaveLength(0);
    } finally {
      await app.close();
    }
  });
});
