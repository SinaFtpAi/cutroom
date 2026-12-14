import { afterEach, describe, expect, it } from 'vitest';

import { CSRF_HEADER_NAME, createServerApp } from '../src/index.js';
import type { ServerApp } from '../src/index.js';

/** Password shared by the seeded station HTTP accounts. */
const PASSWORD = 'station-http-password-for-tests';
/** Fixed edit id the seeded story edit uses. */
const EDIT_ID = '0193b0c4-7a2e-7c3d-8f00-0000000000e1';
/** Fixed project id the seeded story edit belongs to. */
const PROJECT_ID = '0193b0c4-7a2e-7c3d-8f00-0000000000a1';

/** Apps created by these tests, closed after each one. */
const apps: ServerApp[] = [];

/** Creates one app and tracks it for cleanup. */
function makeApp(): ServerApp {
  const app = createServerApp();
  apps.push(app);
  return app;
}

afterEach(async () => {
  for (const app of apps.splice(0)) {
    await app.close();
  }
});

/**
 * Seeds one account and signs it in.
 *
 * @param app - The app under test.
 * @param name - Account name.
 * @param role - Project role of the account.
 * @returns The session cookie and CSRF token.
 */
async function seedAndSignIn(
  app: ServerApp,
  name: string,
  role: 'viewer' | 'operator' | 'approver',
): Promise<{ cookie: string; csrfToken: string }> {
  await app.serverService.createUser({
    name,
    displayName: name,
    password: PASSWORD,
    role,
    isAdmin: false,
  });
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { name, password: PASSWORD },
  });
  expect(login.statusCode, login.body).toBe(200);
  const body = JSON.parse(login.body) as { result: { csrfToken: string } };
  const setCookie = login.headers['set-cookie'];
  const cookieLine = String(Array.isArray(setCookie) ? setCookie[0] : setCookie);
  return { cookie: cookieLine.split(';')[0] ?? '', csrfToken: body.result.csrfToken };
}

/**
 * Seeds the story-min edit with its five stations, script drafted.
 *
 * @param app - The app under test.
 * @returns The seeded station ids by name.
 */
async function seedStoryEdit(app: ServerApp): Promise<Map<string, string>> {
  const stations = await app.stationService.createEditStations({
    editId: EDIT_ID,
    projectId: PROJECT_ID,
    title: 'Minimal story example',
    kind: 'story',
    spec: {
      version: 1,
      kind: 'story',
      preset: 'siavash/story',
      title: 'Minimal story example',
      sources: [{ id: 'A', path: 'footage/story-min.mov' }],
      script: 'script.yaml',
      segments: [
        { id: 'L01', source: 'A', in: 0, out: 3.6 },
        { id: 'L02', source: 'A', in: 4.4, out: 8.1 },
      ],
      cues: [{ block: 'card-intro', at: { seconds: 0 }, layer: 'front' }],
    },
    authorId: 'creator-1',
  });
  const script = stations.find((station) => station.name === 'script');
  if (script === undefined) {
    throw new Error('seeded edit has no script station');
  }
  await app.stationService.runManualDraft(script.id);
  return new Map(stations.map((station) => [station.name, station.id]));
}

/** One envelope body as the station routes answer it. */
interface EnvelopeBody {
  ok: boolean;
  result: Record<string, unknown>;
  findings: { code: string; data?: Record<string, unknown> }[];
}

/**
 * Parses one inject response body as an envelope.
 *
 * @param body - The raw response body.
 * @returns The parsed envelope.
 */
function parseBody(body: string): EnvelopeBody {
  return JSON.parse(body) as EnvelopeBody;
}

describe('station routes (P9.09)', () => {
  it('lists stations, holds, approves and starts the next station', async () => {
    const app = makeApp();
    const ids = await seedStoryEdit(app);
    const viewer = await seedAndSignIn(app, 'watcher', 'viewer');
    const operator = await seedAndSignIn(app, 'editor', 'operator');
    const approver = await seedAndSignIn(app, 'boss', 'approver');
    const scriptId = ids.get('script') ?? '';

    const list = await app.inject({
      method: 'GET',
      url: `/api/edits/${EDIT_ID}/stations`,
      headers: { cookie: viewer.cookie },
    });
    expect(list.statusCode).toBe(200);
    const stations = (parseBody(list.body).result.stations ?? []) as { name: string }[];
    expect(stations.map((station) => station.name)).toEqual([
      'script',
      'rough-cut',
      'captions',
      'graphics-sound',
      'final',
    ]);

    const hold = await app.inject({
      method: 'POST',
      url: `/api/stations/${scriptId}/hold`,
      headers: { cookie: operator.cookie, [CSRF_HEADER_NAME]: operator.csrfToken },
      payload: {},
    });
    expect(hold.statusCode, hold.body).toBe(200);
    expect(parseBody(hold.body).result.stationId).toBe(scriptId);

    // An operator may not approve: the route minimum role refuses first.
    const refused = await app.inject({
      method: 'POST',
      url: `/api/stations/${scriptId}/approve`,
      headers: { cookie: operator.cookie, [CSRF_HEADER_NAME]: operator.csrfToken },
      payload: {},
    });
    expect(refused.statusCode).toBe(403);

    const approve = await app.inject({
      method: 'POST',
      url: `/api/stations/${scriptId}/approve`,
      headers: { cookie: approver.cookie, [CSRF_HEADER_NAME]: approver.csrfToken },
      payload: { reason: 'good' },
    });
    expect(approve.statusCode, approve.body).toBe(200);
    expect(parseBody(approve.body).result.state).toBe('approved');

    const roughCut = await app.stationService.getStation(ids.get('rough-cut') ?? '');
    expect(roughCut.state).toBe('awaiting-approval');
  });

  it('answers an unknown station and edit with their finding codes', async () => {
    const app = makeApp();
    const approver = await seedAndSignIn(app, 'boss', 'approver');
    const missing = '00000000-0000-4000-8000-000000000099';

    const station = await app.inject({
      method: 'POST',
      url: `/api/stations/${missing}/approve`,
      headers: { cookie: approver.cookie, [CSRF_HEADER_NAME]: approver.csrfToken },
      payload: {},
    });
    expect(station.statusCode).toBe(404);
    expect(parseBody(station.body).findings[0]?.code).toBe('CR-E9620');

    const edit = await app.inject({
      method: 'GET',
      url: `/api/edits/${missing}/stations`,
      headers: { cookie: approver.cookie },
    });
    expect(edit.statusCode).toBe(404);
    expect(parseBody(edit.body).findings[0]?.code).toBe('CR-E9624');
  });

  it('creates and lists notes, and applies a direct change with its new version', async () => {
    const app = makeApp();
    const ids = await seedStoryEdit(app);
    const operator = await seedAndSignIn(app, 'editor', 'operator');
    const scriptId = ids.get('script') ?? '';

    const note = await app.inject({
      method: 'POST',
      url: `/api/stations/${scriptId}/notes`,
      headers: { cookie: operator.cookie, [CSRF_HEADER_NAME]: operator.csrfToken },
      payload: { scope: 'range', startFrame: 120, endFrame: 240, topic: 'cut', text: 'tighten' },
    });
    expect(note.statusCode, note.body).toBe(200);
    expect(parseBody(note.body).result).toMatchObject({ scope: 'range', startFrame: 120 });

    const list = await app.inject({
      method: 'GET',
      url: `/api/stations/${scriptId}/notes`,
      headers: { cookie: operator.cookie },
    });
    expect(list.statusCode).toBe(200);
    expect(((parseBody(list.body).result.notes ?? []) as unknown[]).length).toBe(1);

    const change = await app.inject({
      method: 'POST',
      url: `/api/stations/${scriptId}/direct-change`,
      headers: { cookie: operator.cookie, [CSRF_HEADER_NAME]: operator.csrfToken },
      payload: { change: { kind: 'cue-toggle', cue: 'card-intro', enabled: false } },
    });
    expect(change.statusCode, change.body).toBe(200);
    const result = parseBody(change.body).result;
    expect(typeof result.versionId).toBe('string');
    expect((result.station as { state: string }).state).toBe('awaiting-approval');
  });

  it('refuses a second hold over HTTP while the first is live', async () => {
    const app = makeApp();
    const ids = await seedStoryEdit(app);
    const first = await seedAndSignIn(app, 'editor-one', 'operator');
    const second = await seedAndSignIn(app, 'editor-two', 'operator');
    const scriptId = ids.get('script') ?? '';

    const hold = await app.inject({
      method: 'POST',
      url: `/api/stations/${scriptId}/hold`,
      headers: { cookie: first.cookie, [CSRF_HEADER_NAME]: first.csrfToken },
      payload: {},
    });
    expect(hold.statusCode).toBe(200);

    const conflict = await app.inject({
      method: 'POST',
      url: `/api/stations/${scriptId}/hold`,
      headers: { cookie: second.cookie, [CSRF_HEADER_NAME]: second.csrfToken },
      payload: {},
    });
    expect(conflict.statusCode).toBe(409);
    expect(parseBody(conflict.body).findings[0]?.code).toBe('CR-E9622');

    const release = await app.inject({
      method: 'POST',
      url: `/api/stations/${scriptId}/release`,
      headers: { cookie: first.cookie, [CSRF_HEADER_NAME]: first.csrfToken },
      payload: {},
    });
    expect(release.statusCode, release.body).toBe(200);
  });

  it('redo answers 404 for an unknown station before 400 for an empty reason (fix round)', async () => {
    const app = makeApp();
    const ids = await seedStoryEdit(app);
    const approver = await seedAndSignIn(app, 'boss', 'approver');
    const scriptId = ids.get('script') ?? '';
    const missing = '00000000-0000-4000-8000-000000000099';

    // Unknown id plus empty reason: not-found wins over the bad body.
    const unknown = await app.inject({
      method: 'POST',
      url: `/api/stations/${missing}/redo`,
      headers: { cookie: approver.cookie, [CSRF_HEADER_NAME]: approver.csrfToken },
      payload: { reason: '' },
    });
    expect(unknown.statusCode, unknown.body).toBe(404);
    expect(parseBody(unknown.body).findings[0]?.code).toBe('CR-E9620');

    // Known station plus empty reason: the reason is required.
    const emptyReason = await app.inject({
      method: 'POST',
      url: `/api/stations/${scriptId}/redo`,
      headers: { cookie: approver.cookie, [CSRF_HEADER_NAME]: approver.csrfToken },
      payload: { reason: '  ' },
    });
    expect(emptyReason.statusCode, emptyReason.body).toBe(400);
    expect(parseBody(emptyReason.body).findings[0]?.code).toBe('CR-E9625');

    // Known station plus a reason: the draft is thrown away and redrafted.
    const redone = await app.inject({
      method: 'POST',
      url: `/api/stations/${scriptId}/redo`,
      headers: { cookie: approver.cookie, [CSRF_HEADER_NAME]: approver.csrfToken },
      payload: { reason: 'wrong opening take' },
    });
    expect(redone.statusCode, redone.body).toBe(200);
    expect(parseBody(redone.body).result.state).toBe('awaiting-approval');
  });

  it('request-changes over HTTP sends an awaiting station back (fix round)', async () => {
    const app = makeApp();
    const ids = await seedStoryEdit(app);
    const approver = await seedAndSignIn(app, 'boss', 'approver');
    const scriptId = ids.get('script') ?? '';

    const sent = await app.inject({
      method: 'POST',
      url: `/api/stations/${scriptId}/request-changes`,
      headers: { cookie: approver.cookie, [CSRF_HEADER_NAME]: approver.csrfToken },
      payload: { reason: 'shorten line 4' },
    });
    expect(sent.statusCode, sent.body).toBe(200);
    expect(parseBody(sent.body).result.state).toBe('changes-requested');
    const events = await app.stationService.listEvents(scriptId);
    expect(events.at(-1)?.event).toBe('request-changes');
    expect(events.at(-1)?.reason).toBe('shorten line 4');
  });

  it('direct-change confirm resend keeps the second change over HTTP (fix round)', async () => {
    const app = makeApp();
    const ids = await seedStoryEdit(app);
    const first = await seedAndSignIn(app, 'editor-one', 'operator');
    const second = await seedAndSignIn(app, 'editor-two', 'operator');
    const scriptId = ids.get('script') ?? '';

    const firstChange = await app.inject({
      method: 'POST',
      url: `/api/stations/${scriptId}/direct-change`,
      headers: { cookie: first.cookie, [CSRF_HEADER_NAME]: first.csrfToken },
      payload: { change: { kind: 'caption-text', caption: 'L01', text: 'first wording' } },
    });
    expect(firstChange.statusCode, firstChange.body).toBe(200);

    const conflict = await app.inject({
      method: 'POST',
      url: `/api/stations/${scriptId}/direct-change`,
      headers: { cookie: second.cookie, [CSRF_HEADER_NAME]: second.csrfToken },
      payload: { change: { kind: 'caption-text', caption: 'L01', text: 'second wording' } },
    });
    expect(conflict.statusCode, conflict.body).toBe(409);
    expect(parseBody(conflict.body).findings[0]?.code).toBe('CR-E9623');

    const confirmed = await app.inject({
      method: 'POST',
      url: `/api/stations/${scriptId}/direct-change`,
      headers: { cookie: second.cookie, [CSRF_HEADER_NAME]: second.csrfToken },
      payload: {
        confirm: true,
        change: { kind: 'caption-text', caption: 'L01', text: 'second wording' },
      },
    });
    expect(confirmed.statusCode, confirmed.body).toBe(200);
    expect((parseBody(confirmed.body).result.station as { state: string }).state).toBe(
      'awaiting-approval',
    );
    const versions = await app.stationService.listVersions(EDIT_ID);
    expect(versions.at(-1)?.spec.captions).toEqual({
      overrides: { L01: [[2, 'second wording']] },
    });
  });

  it('rejects a 0-frame cut nudge at the route with 400 (fix round)', async () => {
    const app = makeApp();
    const ids = await seedStoryEdit(app);
    const operator = await seedAndSignIn(app, 'editor-one', 'operator');
    const scriptId = ids.get('script') ?? '';
    const before = await app.stationService.listVersions(EDIT_ID);

    const refused = await app.inject({
      method: 'POST',
      url: `/api/stations/${scriptId}/direct-change`,
      headers: { cookie: operator.cookie, [CSRF_HEADER_NAME]: operator.csrfToken },
      payload: { change: { kind: 'cut-nudge', cut: 'L01.out', frames: 0 } },
    });
    expect(refused.statusCode, refused.body).toBe(400);
    expect(await app.stationService.listVersions(EDIT_ID)).toHaveLength(before.length);
  });
});
