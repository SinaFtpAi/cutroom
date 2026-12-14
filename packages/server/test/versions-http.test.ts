import { afterEach, describe, expect, it } from 'vitest';

import { CSRF_HEADER_NAME, createServerApp } from '../src/index.js';
import type { ServerApp } from '../src/index.js';

/** Password shared by the seeded accounts. */
const PASSWORD = 'versions-http-password-for-tests';
/** Fixed edit id the seeded story edit uses. */
const EDIT_ID = '0193b0c4-7a2e-7c3d-8f00-0000000000e1';
/** Fixed project id the seeded story edit belongs to. */
const PROJECT_ID = '0193b0c4-7a2e-7c3d-8f00-0000000000a1';

/** Apps created by these tests, closed after each test. */
const apps: ServerApp[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) {
    await app.close();
  }
});

/**
 * Builds one test app tracking it for cleanup.
 *
 * @returns The app.
 */
function makeApp(): ServerApp {
  const app = createServerApp();
  apps.push(app);
  return app;
}

/**
 * Seeds one account, signs it in and returns its session.
 *
 * @param app - App under test.
 * @param name - Account name.
 * @param role - Project role.
 * @returns The session cookie and CSRF token.
 */
async function seedAndSignIn(
  app: ServerApp,
  name: string,
  role: 'viewer' | 'operator' | 'approver' | 'owner',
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
 * Seeds one story edit with stations and returns its first version id.
 *
 * @param app - App under test.
 * @returns The first edit version id.
 */
async function seedEdit(app: ServerApp): Promise<string> {
  await app.stationService.createEditStations({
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
      segments: [
        { id: 'L01', source: 'A', in: 0, out: 3.6 },
        { id: 'L02', source: 'A', in: 4.4, out: 8.1 },
      ],
    },
    authorId: 'creator-1',
    reason: 'Entered the line.',
  });
  const versions = await app.versionService.listEditVersions(EDIT_ID);
  const first = versions[0];
  if (first === undefined) {
    throw new Error('seeded edit has no version');
  }
  return first.id;
}

/** One response envelope body as the version routes answer it. */
interface EnvelopeBody {
  ok: boolean;
  result?: Record<string, unknown>;
  findings: { code: string; data?: Record<string, unknown> }[];
}

/**
 * Parses one response body as an envelope.
 *
 * @param body - Raw response text.
 * @returns The parsed envelope.
 */
function parseBody(body: string): EnvelopeBody {
  return JSON.parse(body) as EnvelopeBody;
}

describe('version and format routes (P9.13)', () => {
  it('lists edit versions, undoes to a parent version and keeps history', async () => {
    const app = makeApp();
    const firstId = await seedEdit(app);
    const viewer = await seedAndSignIn(app, 'watcher', 'viewer');
    const operator = await seedAndSignIn(app, 'editor', 'operator');

    const listed = await app.inject({
      method: 'GET',
      url: `/api/edits/${EDIT_ID}/versions`,
      headers: { cookie: viewer.cookie },
    });
    expect(listed.statusCode, listed.body).toBe(200);
    const listBody = parseBody(listed.body);
    const versions = listBody.result?.versions as Record<string, unknown>[];
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({
      id: firstId,
      editId: EDIT_ID,
      parentId: null,
      author: 'user:creator-1',
      reason: 'Entered the line.',
    });
    expect(versions[0]?.specSha256).toMatch(/^[0-9a-f]{64}$/);

    const second = await app.versionService.appendEditVersion({
      editId: EDIT_ID,
      spec: {
        version: 1,
        kind: 'story',
        preset: 'siavash/story',
        title: 'Changed title',
        sources: [{ id: 'A', path: 'footage/story-min.mov' }],
      },
      author: 'user:creator-1',
      reason: 'Changed title.',
      baseVersionId: firstId,
    });
    const undone = await app.inject({
      method: 'POST',
      url: `/api/versions/${second.id}/undo`,
      headers: { cookie: operator.cookie, [CSRF_HEADER_NAME]: operator.csrfToken },
      payload: {},
    });
    expect(undone.statusCode, undone.body).toBe(200);
    const undoneBody = parseBody(undone.body);
    expect(undoneBody.result).toMatchObject({
      editId: EDIT_ID,
      parentId: second.id,
      author: 'user:editor',
    });
    const after = await app.inject({
      method: 'GET',
      url: `/api/edits/${EDIT_ID}/versions`,
      headers: { cookie: viewer.cookie },
    });
    const afterVersions = parseBody(after.body).result?.versions as Record<string, unknown>[];
    expect(afterVersions.map((item) => item.id)).toEqual([
      firstId,
      second.id,
      undoneBody.result?.id,
    ]);
    expect(afterVersions[2]?.specSha256).toBe(versions[0]?.specSha256);

    const rootUndo = await app.inject({
      method: 'POST',
      url: `/api/versions/${firstId}/undo`,
      headers: { cookie: operator.cookie, [CSRF_HEADER_NAME]: operator.csrfToken },
      payload: {},
    });
    expect(rootUndo.statusCode).toBe(400);
    expect(parseBody(rootUndo.body).findings[0]?.code).toBe('CR-E9632');

    const unknownUndo = await app.inject({
      method: 'POST',
      url: '/api/versions/00000000-0000-4000-8000-000000000099/undo',
      headers: { cookie: operator.cookie, [CSRF_HEADER_NAME]: operator.csrfToken },
      payload: {},
    });
    expect(unknownUndo.statusCode).toBe(404);
    expect(parseBody(unknownUndo.body).findings[0]?.code).toBe('CR-E9630');

    const unknownEdit = await app.inject({
      method: 'GET',
      url: '/api/edits/00000000-0000-4000-8000-000000000099/versions',
      headers: { cookie: viewer.cookie },
    });
    expect(unknownEdit.statusCode).toBe(404);
    expect(parseBody(unknownEdit.body).findings[0]?.code).toBe('CR-E9624');
  });

  it('creates formats, publishes versions and enforces owner rights', async () => {
    const app = makeApp();
    const owner = await seedAndSignIn(app, 'owner1', 'owner');
    const viewer = await seedAndSignIn(app, 'watcher', 'viewer');
    const operator = await seedAndSignIn(app, 'editor', 'operator');

    const forbidden = await app.inject({
      method: 'POST',
      url: '/api/formats',
      headers: { cookie: operator.cookie, [CSRF_HEADER_NAME]: operator.csrfToken },
      payload: {
        workspaceId: '0193b0c4-7a2e-7c3d-8f00-0000000000a1',
        creatorId: '0193b0c4-7a2e-7c3d-8f00-0000000000a2',
        kind: 'reel',
      },
    });
    expect(forbidden.statusCode).toBe(403);

    const created = await app.inject({
      method: 'POST',
      url: '/api/formats',
      headers: { cookie: owner.cookie, [CSRF_HEADER_NAME]: owner.csrfToken },
      payload: {
        workspaceId: '0193b0c4-7a2e-7c3d-8f00-0000000000a1',
        creatorId: '0193b0c4-7a2e-7c3d-8f00-0000000000a2',
        kind: 'reel',
      },
    });
    expect(created.statusCode, created.body).toBe(200);
    const format = parseBody(created.body).result as Record<string, unknown>;
    expect(format).toMatchObject({
      workspaceId: '0193b0c4-7a2e-7c3d-8f00-0000000000a1',
      creatorId: '0193b0c4-7a2e-7c3d-8f00-0000000000a2',
      kind: 'reel',
      currentVersionId: null,
    });

    const published = await app.inject({
      method: 'POST',
      url: `/api/formats/${String(format.id)}/versions`,
      headers: { cookie: owner.cookie, [CSRF_HEADER_NAME]: owner.csrfToken },
      payload: { preset: { version: 1 }, reason: 'First format version.' },
    });
    expect(published.statusCode, published.body).toBe(200);
    const version = parseBody(published.body).result as Record<string, unknown>;
    expect(version).toMatchObject({
      formatId: format.id,
      preset: { version: 1 },
      reason: 'First format version.',
    });

    const listed = await app.inject({
      method: 'GET',
      url: '/api/formats',
      headers: { cookie: viewer.cookie },
    });
    expect(listed.statusCode, listed.body).toBe(200);
    const formats = parseBody(listed.body).result?.formats as Record<string, unknown>[];
    expect(formats).toHaveLength(1);
    expect(formats[0]).toMatchObject({ id: format.id, currentVersionId: version.id });

    const versions = await app.inject({
      method: 'GET',
      url: `/api/formats/${String(format.id)}/versions`,
      headers: { cookie: viewer.cookie },
    });
    expect(versions.statusCode, versions.body).toBe(200);
    const listedVersions = parseBody(versions.body).result?.versions as Record<
      string,
      unknown
    >[];
    expect(listedVersions).toHaveLength(1);
    expect(listedVersions[0]).toMatchObject({ id: version.id, formatId: format.id });

    const viewerPublish = await app.inject({
      method: 'POST',
      url: `/api/formats/${String(format.id)}/versions`,
      headers: { cookie: viewer.cookie, [CSRF_HEADER_NAME]: viewer.csrfToken },
      payload: { preset: { version: 1 }, reason: 'Viewer write.' },
    });
    expect(viewerPublish.statusCode).toBe(403);

    const unknownFormat = await app.inject({
      method: 'GET',
      url: '/api/formats/00000000-0000-4000-8000-000000000099/versions',
      headers: { cookie: viewer.cookie },
    });
    expect(unknownFormat.statusCode).toBe(404);
    expect(parseBody(unknownFormat.body).findings[0]?.code).toBe('CR-E9633');
  });
});
