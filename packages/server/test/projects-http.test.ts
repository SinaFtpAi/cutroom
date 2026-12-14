import { afterEach, describe, expect, it } from 'vitest';

import { CSRF_HEADER_NAME, createServerApp } from '../src/index.js';
import type { ServerApp } from '../src/index.js';

/** Password shared by the seeded project HTTP accounts. */
const PASSWORD = 'projects-http-password-for-tests';
/** Fixed project id seeded through the service for the inbox route. */
const PROJECT_ID = '0193b0c4-7a2e-7c3d-8f00-0000000000a1';
/** Fixed edit id seeded with stations for the inbox route. */
const EDIT_ID = '0193b0c4-7a2e-7c3d-8f00-0000000000e1';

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

/** One envelope body as the project routes answer it. */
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

/**
 * Seeds one account, signs it in and returns its session material.
 *
 * @param app - The app under test.
 * @param name - Account name.
 * @param role - Instance (global) role of the account.
 * @returns The session cookie and CSRF token, plus the account id.
 */
async function seedAndSignIn(
  app: ServerApp,
  name: string,
  role: 'viewer' | 'operator' | 'approver' | 'owner',
): Promise<{ cookie: string; csrfToken: string; userId: string }> {
  const user = await app.serverService.createUser({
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
  return { cookie: cookieLine.split(';')[0] ?? '', csrfToken: body.result.csrfToken, userId: user.id };
}

describe('project routes (P9.11)', () => {
  it('creates, lists and adds members; the creator is the project owner', async () => {
    const app = makeApp();
    const owner = await seedAndSignIn(app, 'owner-one', 'owner');
    const editor = await seedAndSignIn(app, 'editor-one', 'operator');

    const created = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { cookie: owner.cookie, [CSRF_HEADER_NAME]: owner.csrfToken },
      payload: { name: 'Launch series', priority: 'urgent', dailySlotSeconds: 3600 },
    });
    expect(created.statusCode, created.body).toBe(200);
    const project = parseBody(created.body).result;
    expect(project.name).toBe('Launch series');
    expect(project.priority).toBe('urgent');
    expect(project.dailySlotSeconds).toBe(3600);
    const projectId = String(project.id);

    const list = await app.inject({
      method: 'GET',
      url: '/api/projects',
      headers: { cookie: owner.cookie },
    });
    expect(list.statusCode, list.body).toBe(200);
    const projects = parseBody(list.body).result.projects as { id: string }[];
    expect(projects.map((row) => row.id)).toContain(projectId);

    // The editor is not a member yet, so the list is empty for them.
    const editorList = await app.inject({
      method: 'GET',
      url: '/api/projects',
      headers: { cookie: editor.cookie },
    });
    const editorProjects = parseBody(editorList.body).result.projects as unknown[];
    expect(editorProjects).toEqual([]);

    const added = await app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/members`,
      headers: { cookie: owner.cookie, [CSRF_HEADER_NAME]: owner.csrfToken },
      payload: { userId: editor.userId, role: 'operator' },
    });
    expect(added.statusCode, added.body).toBe(200);
    expect(parseBody(added.body).result).toMatchObject({ userId: editor.userId, role: 'operator' });

    const members = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectId}/members`,
      headers: { cookie: editor.cookie },
    });
    expect(members.statusCode, members.body).toBe(200);
    const memberRows = parseBody(members.body).result.members as { userId: string; role: string }[];
    expect(memberRows).toContainEqual({ userId: owner.userId, role: 'owner' });
    expect(memberRows).toContainEqual({ userId: editor.userId, role: 'operator' });

    // The editor now sees the project, but cannot add members (owner only
    // in the project, and the route table says owner minimum).
    const editorSees = await app.inject({
      method: 'GET',
      url: '/api/projects',
      headers: { cookie: editor.cookie },
    });
    expect((parseBody(editorSees.body).result.projects as unknown[]).length).toBe(1);
    const refused = await app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/members`,
      headers: { cookie: editor.cookie, [CSRF_HEADER_NAME]: editor.csrfToken },
      payload: { userId: owner.userId, role: 'viewer' },
    });
    expect(refused.statusCode).toBe(403);
  });

  it('answers unknown projects and edits with CR-E9630 and CR-E9633', async () => {
    const app = makeApp();
    const owner = await seedAndSignIn(app, 'owner-one', 'owner');
    const missing = '00000000-0000-4000-8000-000000000099';

    const members = await app.inject({
      method: 'GET',
      url: `/api/projects/${missing}/members`,
      headers: { cookie: owner.cookie },
    });
    expect(members.statusCode).toBe(404);
    expect(parseBody(members.body).findings[0]?.code).toBe('CR-E9630');

    const edit = await app.inject({
      method: 'GET',
      url: `/api/edits/${missing}`,
      headers: { cookie: owner.cookie },
    });
    expect(edit.statusCode).toBe(404);
    expect(parseBody(edit.body).findings[0]?.code).toBe('CR-E9633');
  });

  it('creates an edit in a member project and lists it', async () => {
    const app = makeApp();
    const owner = await seedAndSignIn(app, 'owner-one', 'owner');
    const created = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { cookie: owner.cookie, [CSRF_HEADER_NAME]: owner.csrfToken },
      payload: { name: 'Series' },
    });
    const projectId = String(parseBody(created.body).result.id);

    const edit = await app.inject({
      method: 'POST',
      url: '/api/edits',
      headers: { cookie: owner.cookie, [CSRF_HEADER_NAME]: owner.csrfToken },
      payload: { projectId, title: 'Reel 16', deadline: '2026-12-20T18:00:00.000Z' },
    });
    expect(edit.statusCode, edit.body).toBe(200);
    expect(parseBody(edit.body).result).toMatchObject({
      projectId,
      title: 'Reel 16',
      state: 'intake',
    });

    const list = await app.inject({
      method: 'GET',
      url: '/api/edits',
      headers: { cookie: owner.cookie },
    });
    expect(list.statusCode, list.body).toBe(200);
    const edits = parseBody(list.body).result.edits as { title: string }[];
    expect(edits.map((row) => row.title)).toEqual(['Reel 16']);
  });

  it('answers the caller inbox with the awaiting station and its estimate', async () => {
    const app = makeApp();
    const approver = await seedAndSignIn(app, 'approver-one', 'approver');
    const project = await app.projectService.createProject({
      id: PROJECT_ID,
      name: 'Series',
      priority: 'high',
      createdBy: approver.userId,
    });
    // The creator is the project owner, which includes approval rights.
    await app.projectService.createEdit({
      id: EDIT_ID,
      projectId: PROJECT_ID,
      title: 'Reel 16',
      deadline: '2026-12-20T18:00:00.000Z',
      createdBy: approver.userId,
    });
    const stations = await app.stationService.createEditStations({
      editId: EDIT_ID,
      projectId: PROJECT_ID,
      title: 'Reel 16',
      kind: 'story',
      spec: { version: 1, kind: 'story', title: 'Reel 16', segments: [] },
      authorId: approver.userId,
    });
    const first = stations[0];
    if (first === undefined) {
      throw new Error('seeded edit has no first station');
    }
    await app.stationService.runManualDraft(first.id);

    const inbox = await app.inject({
      method: 'GET',
      url: '/api/me/inbox',
      headers: { cookie: approver.cookie },
    });
    expect(inbox.statusCode, inbox.body).toBe(200);
    const items = parseBody(inbox.body).result.stations as Record<string, unknown>[];
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: first.id,
      editId: EDIT_ID,
      projectId: PROJECT_ID,
      priority: 'high',
      deadline: '2026-12-20T18:00:00.000Z',
      state: 'awaiting-approval',
    });
    expect(typeof items[0]?.estimatedReviewSeconds).toBe('number');
  });
});
