import { describe, expect, it } from 'vitest';

import { PROJECT_ROLES } from '@cutwright/schema';

import { CSRF_HEADER_NAME, ROUTES, createServerApp, roleAtLeast } from '../src/index.js';
import type { RouteDefinition, RouteMinimumRole } from '../src/index.js';

/**
 * Every caller kind the matrix enumerates (testing section 5a): the four
 * project roles, an admin, and a signed-out caller.
 */
const CALLERS = ['signed-out', ...PROJECT_ROLES, 'admin'] as const;
type CallerKind = (typeof CALLERS)[number];

/** Password shared by every seeded matrix account. */
const MATRIX_PASSWORD = 'matrix-password-for-tests';

/**
 * Maps one route-table path to a concrete URL for `app.inject`, filling
 * every `:param` and the tus wildcard with harmless test values.
 *
 * @param path - Route-table path, for example `/api/edits/:id`.
 * @returns The concrete request URL.
 */
function concreteUrl(path: string): string {
  return path
    .replaceAll(':sha256', 'a'.repeat(64))
    .replaceAll(':id', '00000000-0000-4000-8000-000000000001')
    .replaceAll(':name', 'approve-reel')
    .replaceAll('*', 'upload-1');
}

/**
 * Returns a valid request body for one matrix route, keyed by route id so
 * a body that fails zod validation can never mask a role decision.
 *
 * @param route - The route-table entry under test.
 * @returns A body the route's zod schema accepts.
 */
function validBody(route: RouteDefinition): Record<string, unknown> {
  switch (route.id) {
    case 'auth.login':
      return { name: 'matrix-owner', password: MATRIX_PASSWORD };
    case 'projects.create':
      return { name: 'demo-project' };
    case 'projects.members.add':
      return { userId: '00000000-0000-4000-8000-000000000002', role: 'viewer' };
    case 'edits.create':
      return { projectId: '00000000-0000-4000-8000-000000000003', title: 'Demo edit' };
    case 'stations.notes.create':
      return { scope: 'station', text: 'A note for the matrix test.' };
    case 'stations.direct-change':
      return { change: { kind: 'cue-toggle', cue: 'card-1', enabled: false } };
    case 'issues.verdict':
      return { verdict: 'wontfix', note: 'Matrix verdict.' };
    case 'issues.events.create':
      return { source: 'person', kind: 'flag', text: 'Flagged by the matrix test.' };
    case 'feedback-events.create':
      return { kind: 'note', text: 'Feedback from the matrix test.' };
    case 'proposals.create':
      return { kind: 'preset', title: 'Matrix proposal', change: {} };
    case 'proposals.decide':
      return { decision: 'approved', note: 'Matrix decision.' };
    case 'formats.create':
      return {
        workspaceId: '00000000-0000-4000-8000-000000000004',
        creatorId: '00000000-0000-4000-8000-000000000005',
        kind: 'reel',
      };
    case 'formats.versions.create':
      return { preset: { version: 1 }, reason: 'Matrix version.' };
    case 'actions.execute':
      return { input: {} };
    case 'command.execute':
      return { text: 'approve the reel', pageContext: {} };
    case 'uploads.create':
      return { editId: '00000000-0000-4000-8000-000000000001', bytesExpected: 1024 };
    default:
      return {};
  }
}

/** One expected route: the independent oracle for the route table. */
interface ExpectedRoute {
  id: string;
  method: 'GET' | 'POST';
  path: string;
  minimumRole: RouteMinimumRole;
}

/**
 * Every section 12 route with its minimum role, written out in the
 * test from `plan/architecture.md` section 12 and the factory
 * permission lines (viewer reads, operator writes, approver approves
 * and decides reviews, owner manages members, formats and proposals).
 * This list is the oracle: it never reads `ROUTES`, so flipping a
 * minimum role in the route table fails here instead of following
 * the table. Changing an entry needs a ruling, not a silent edit.
 */
const EXPECTED_ROUTES: readonly ExpectedRoute[] = [
  { id: 'health', method: 'GET', path: '/api/health', minimumRole: 'public' },
  { id: 'auth.login', method: 'POST', path: '/api/auth/login', minimumRole: 'public' },
  { id: 'auth.logout', method: 'POST', path: '/api/auth/logout', minimumRole: 'signed-in' },
  { id: 'me.inbox', method: 'GET', path: '/api/me/inbox', minimumRole: 'viewer' },
  { id: 'projects.list', method: 'GET', path: '/api/projects', minimumRole: 'viewer' },
  { id: 'projects.create', method: 'POST', path: '/api/projects', minimumRole: 'operator' },
  {
    id: 'projects.members.list',
    method: 'GET',
    path: '/api/projects/:id/members',
    minimumRole: 'viewer',
  },
  {
    id: 'projects.members.add',
    method: 'POST',
    path: '/api/projects/:id/members',
    minimumRole: 'owner',
  },
  { id: 'edits.list', method: 'GET', path: '/api/edits', minimumRole: 'viewer' },
  { id: 'edits.create', method: 'POST', path: '/api/edits', minimumRole: 'operator' },
  { id: 'edits.get', method: 'GET', path: '/api/edits/:id', minimumRole: 'viewer' },
  {
    id: 'edits.versions.list',
    method: 'GET',
    path: '/api/edits/:id/versions',
    minimumRole: 'viewer',
  },
  {
    id: 'edits.stations.list',
    method: 'GET',
    path: '/api/edits/:id/stations',
    minimumRole: 'viewer',
  },
  { id: 'stations.hold', method: 'POST', path: '/api/stations/:id/hold', minimumRole: 'operator' },
  {
    id: 'stations.release',
    method: 'POST',
    path: '/api/stations/:id/release',
    minimumRole: 'operator',
  },
  {
    id: 'stations.approve',
    method: 'POST',
    path: '/api/stations/:id/approve',
    minimumRole: 'approver',
  },
  {
    id: 'stations.request-changes',
    method: 'POST',
    path: '/api/stations/:id/request-changes',
    minimumRole: 'approver',
  },
  { id: 'stations.redo', method: 'POST', path: '/api/stations/:id/redo', minimumRole: 'approver' },
  {
    id: 'stations.direct-change',
    method: 'POST',
    path: '/api/stations/:id/direct-change',
    minimumRole: 'operator',
  },
  {
    id: 'stations.notes.create',
    method: 'POST',
    path: '/api/stations/:id/notes',
    minimumRole: 'operator',
  },
  {
    id: 'stations.notes.list',
    method: 'GET',
    path: '/api/stations/:id/notes',
    minimumRole: 'viewer',
  },
  { id: 'uploads.create', method: 'POST', path: '/api/uploads', minimumRole: 'operator' },
  { id: 'uploads.tus', method: 'POST', path: '/api/uploads/tus/*', minimumRole: 'operator' },
  { id: 'media.get', method: 'GET', path: '/api/media/:sha256', minimumRole: 'viewer' },
  { id: 'jobs.list', method: 'GET', path: '/api/jobs', minimumRole: 'viewer' },
  { id: 'jobs.cancel', method: 'POST', path: '/api/jobs/:id/cancel', minimumRole: 'operator' },
  { id: 'issues.list', method: 'GET', path: '/api/issues', minimumRole: 'viewer' },
  {
    id: 'issues.verdict',
    method: 'POST',
    path: '/api/issues/:id/verdict',
    minimumRole: 'approver',
  },
  {
    id: 'issues.events.create',
    method: 'POST',
    path: '/api/issue-events',
    minimumRole: 'operator',
  },
  {
    id: 'feedback-events.create',
    method: 'POST',
    path: '/api/feedback-events',
    minimumRole: 'operator',
  },
  { id: 'proposals.list', method: 'GET', path: '/api/proposals', minimumRole: 'viewer' },
  { id: 'proposals.create', method: 'POST', path: '/api/proposals', minimumRole: 'operator' },
  {
    id: 'proposals.decide',
    method: 'POST',
    path: '/api/proposals/:id/decide',
    minimumRole: 'owner',
  },
  { id: 'formats.list', method: 'GET', path: '/api/formats', minimumRole: 'viewer' },
  { id: 'formats.create', method: 'POST', path: '/api/formats', minimumRole: 'owner' },
  {
    id: 'formats.versions.list',
    method: 'GET',
    path: '/api/formats/:id/versions',
    minimumRole: 'viewer',
  },
  {
    id: 'formats.versions.create',
    method: 'POST',
    path: '/api/formats/:id/versions',
    minimumRole: 'owner',
  },
  { id: 'versions.undo', method: 'POST', path: '/api/versions/:id/undo', minimumRole: 'operator' },
  { id: 'actions.list', method: 'GET', path: '/api/actions', minimumRole: 'viewer' },
  { id: 'actions.execute', method: 'POST', path: '/api/actions/:name', minimumRole: 'operator' },
  { id: 'command.execute', method: 'POST', path: '/api/command', minimumRole: 'operator' },
  { id: 'metrics', method: 'GET', path: '/api/metrics', minimumRole: 'operator' },
  { id: 'events', method: 'GET', path: '/api/events', minimumRole: 'viewer' },
];

/**
 * Whether `caller` may pass the expected minimum role of `route`,
 * taken from {@link EXPECTED_ROUTES} (admin passes every minimum).
 *
 * @param caller - The caller kind under test.
 * @param route - The route-table entry under test.
 * @returns True when the caller's role meets the expected minimum.
 */
function callerAllowed(caller: CallerKind, route: RouteDefinition): boolean {
  const expected = EXPECTED_ROUTES.find((candidate) => candidate.id === route.id);
  expect(expected, route.id).toBeDefined();
  const minimumRole = expected?.minimumRole ?? 'owner';
  if (minimumRole === 'public') {
    return true;
  }
  if (caller === 'signed-out') {
    return false;
  }
  if (caller === 'admin') {
    return true;
  }
  return roleAtLeast(caller, minimumRole);
}

/** One signed-in matrix caller: its session cookie and CSRF token. */
interface MatrixSession {
  cookie: string;
  csrfToken: string;
}

/**
 * Signs one matrix caller in and returns its session material.
 *
 * @param app - The app under test.
 * @param caller - The caller kind to sign in.
 * @returns The session cookie and CSRF token.
 */
async function signIn(
  app: ReturnType<typeof createServerApp>,
  caller: Exclude<CallerKind, 'signed-out'>,
): Promise<MatrixSession> {
  const name = `matrix-${caller}`;
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { name, password: MATRIX_PASSWORD },
  });
  expect(response.statusCode, `${caller} sign-in: ${response.body}`).toBe(200);
  const body = JSON.parse(response.body) as { result: { csrfToken: string } };
  const setCookie = response.headers['set-cookie'];
  const cookieLine = String(Array.isArray(setCookie) ? setCookie[0] : setCookie);
  return { cookie: cookieLine.split(';')[0] ?? '', csrfToken: body.result.csrfToken };
}

/** Builds one app seeded with one account per caller kind. */
async function seededApp(): Promise<ReturnType<typeof createServerApp>> {
  const app = createServerApp();
  for (const role of PROJECT_ROLES) {
    await app.serverService.createUser({
      name: `matrix-${role}`,
      displayName: `Matrix ${role}`,
      password: MATRIX_PASSWORD,
      role,
      isAdmin: false,
    });
  }
  await app.serverService.createUser({
    name: 'matrix-admin',
    displayName: 'Matrix admin',
    password: MATRIX_PASSWORD,
    role: 'viewer',
    isAdmin: true,
  });
  return app;
}

describe('route table (architecture section 12)', () => {
  it('registers every section 12 route exactly with its expected minimum role', () => {
    // No extra route, no missing route, no duplicate id or method+path.
    expect(ROUTES.map((route) => route.id).sort()).toEqual(
      EXPECTED_ROUTES.map((route) => route.id).sort(),
    );
    const keys = ROUTES.map((route) => `${route.method} ${route.path}`);
    expect(keys.length).toBe(new Set(keys).size);
    // Every route matches the independent oracle by value: flipping
    // any minimum role, method or path in the table fails here.
    for (const expected of EXPECTED_ROUTES) {
      const route = ROUTES.find((candidate) => candidate.id === expected.id);
      expect(route, expected.id).toBeDefined();
      expect(route?.method, expected.id).toBe(expected.method);
      expect(route?.path, expected.id).toBe(expected.path);
      expect(route?.minimumRole, expected.id).toBe(expected.minimumRole);
      expect(route?.path.startsWith('/api/'), expected.id).toBe(true);
      expect(route?.summary.length ?? 0, expected.id).toBeGreaterThan(0);
    }
    // The hierarchy the oracle relies on (section 12, F-104).
    expect(roleAtLeast('approver', 'approver')).toBe(true);
    expect(roleAtLeast('operator', 'approver')).toBe(false);
  });
});

describe('role matrix: every route times every caller kind', () => {
  it('answers 401, 403 or the handler result exactly as the table declares', async () => {
    const app = await seededApp();
    // The event stream never ends, so `inject` cannot answer it: the
    // matrix opens that one route over a real socket and aborts.
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const baseUrl = address.replace('[::1]', '127.0.0.1');
    const sessions = new Map<CallerKind, MatrixSession>();
    for (const caller of CALLERS) {
      if (caller !== 'signed-out') {
        sessions.set(caller, await signIn(app, caller));
      }
    }
    try {
      for (const route of ROUTES) {
        for (const caller of CALLERS) {
          const session = sessions.get(caller);
          const headers: Record<string, string> = {};
          if (session !== undefined) {
            headers.cookie = session.cookie;
            if (route.method === 'POST') {
              headers[CSRF_HEADER_NAME] = session.csrfToken;
            }
          }
          const label = `${route.method} ${route.path} as ${caller}`;
          if (route.id === 'events' && callerAllowed(caller, route)) {
            const controller = new AbortController();
            const stream = await fetch(`${baseUrl}/api/events`, {
              headers,
              signal: controller.signal,
            });
            expect(stream.status, label).toBe(200);
            expect(stream.headers.get('content-type'), label).toContain('text/event-stream');
            controller.abort();
            continue;
          }
          const response = await app.inject({
            method: route.method,
            url: concreteUrl(route.path),
            headers,
            ...(route.method === 'POST' ? { payload: validBody(route) } : {}),
          });
          if (!callerAllowed(caller, route)) {
            expect(response.statusCode, label).toBe(caller === 'signed-out' ? 401 : 403);
            continue;
          }
          if (route.id === 'auth.login') {
            expect(response.statusCode, label).toBe(200);
          } else if (route.id === 'auth.logout') {
            expect(response.statusCode, label).toBe(200);
            // Logout consumed the session; sign back in for later routes.
            if (caller !== 'signed-out') {
              sessions.set(caller, await signIn(app, caller));
            }
          } else if (route.id === 'health') {
            expect(response.statusCode, label).toBe(200);
          } else if (route.id === 'metrics') {
            // Built by P13.07: the dev app answers the empty F-135 report.
            expect(response.statusCode, label).toBe(200);
          } else if (route.id === 'uploads.create') {
            // Built by P9.06: a valid declaration is admitted (the
            // matrix app reads the real filesystem with no reserve).
            expect(response.statusCode, label).toBe(200);
            const body = JSON.parse(response.body) as { result: { tusId?: string } };
            expect(typeof body.result.tusId, label).toBe('string');
          } else if (route.id === 'uploads.tus') {
            // Built by P9.06: the matrix tus id was never declared.
            expect(response.statusCode, label).toBe(404);
            const body = JSON.parse(response.body) as { findings: { code: string }[] };
            expect(body.findings[0]?.code, label).toBe('CR-E9614');
          } else if (route.id === 'media.get') {
            // Built by P9.06: the matrix hash is well-formed but unstored.
            expect(response.statusCode, label).toBe(404);
            const body = JSON.parse(response.body) as { findings: { code: string }[] };
            expect(body.findings[0]?.code, label).toBe('CR-E9610');
          } else if (route.id === 'issues.events.create' || route.id === 'feedback-events.create') {
            // The two sync event handlers are wired (P9.12): an allowed
            // caller gets the stored event id back, never the stub.
            expect(response.statusCode, label).toBe(200);
            const body = JSON.parse(response.body) as { result: { id: string } };
            expect(body.result.id, label).toMatch(/^[0-9a-f-]{36}$/);
          } else if (route.id === 'edits.stations.list') {
            // Built by P9.09: the matrix edit id never entered the line.
            expect(response.statusCode, label).toBe(404);
            const body = JSON.parse(response.body) as { findings: { code: string }[] };
            expect(body.findings[0]?.code, label).toBe('CR-E9624');
          } else if (route.id.startsWith('stations.')) {
            // Built by P9.09: the matrix station id was never created.
            expect(response.statusCode, label).toBe(404);
            const body = JSON.parse(response.body) as { findings: { code: string }[] };
            expect(body.findings[0]?.code, label).toBe('CR-E9620');
          } else if (route.id === 'edits.versions.list') {
            // Built by P9.13: the matrix edit id has no version chain.
            expect(response.statusCode, label).toBe(404);
            const body = JSON.parse(response.body) as { findings: { code: string }[] };
            expect(body.findings[0]?.code, label).toBe('CR-E9624');
          } else if (route.id === 'formats.list') {
            // Built by P9.13: the fresh app has no formats yet.
            expect(response.statusCode, label).toBe(200);
          } else if (route.id === 'formats.create') {
            // Built by P9.13: the matrix body creates one format.
            expect(response.statusCode, label).toBe(200);
          } else if (
            route.id === 'formats.versions.list' ||
            route.id === 'formats.versions.create'
          ) {
            // Built by P9.13: the matrix format id does not exist.
            expect(response.statusCode, label).toBe(404);
            const body = JSON.parse(response.body) as { findings: { code: string }[] };
            expect(body.findings[0]?.code, label).toBe('CR-E9633');
          } else if (route.id === 'versions.undo') {
            // Built by P9.13: the matrix version id does not exist.
            expect(response.statusCode, label).toBe(404);
            const body = JSON.parse(response.body) as { findings: { code: string }[] };
            expect(body.findings[0]?.code, label).toBe('CR-E9630');
          } else if (route.id === 'me.inbox') {
            // Built by P9.11: the matrix caller has no waiting stations.
            expect(response.statusCode, label).toBe(200);
            const body = JSON.parse(response.body) as { result: { stations: unknown[] } };
            expect(body.result.stations, label).toEqual([]);
          } else if (route.id === 'projects.list' || route.id === 'edits.list') {
            // Built by P9.11: caller-scoped lists answer (possibly empty).
            expect(response.statusCode, label).toBe(200);
          } else if (route.id === 'projects.create') {
            // Built by P9.11: the valid body creates the caller's project.
            expect(response.statusCode, label).toBe(200);
            const body = JSON.parse(response.body) as { result: { name: string } };
            expect(body.result.name, label).toBe('demo-project');
          } else if (
            route.id === 'projects.members.list' ||
            route.id === 'projects.members.add' ||
            route.id === 'edits.create'
          ) {
            // Built by P9.11: the matrix project id was never created.
            expect(response.statusCode, label).toBe(404);
            const body = JSON.parse(response.body) as { findings: { code: string }[] };
            expect(body.findings[0]?.code, label).toBe('CR-E9640');
          } else if (route.id === 'edits.get') {
            // Built by P9.11: the matrix edit id was never created.
            expect(response.statusCode, label).toBe(404);
            const body = JSON.parse(response.body) as { findings: { code: string }[] };
            expect(body.findings[0]?.code, label).toBe('CR-E9643');
          } else {
            // Every other handler belongs to a later P9 task and answers
            // the not-implemented finding once the role gate passes.
            expect(response.statusCode, label).toBe(501);
            const body = JSON.parse(response.body) as { findings: { code: string }[] };
            expect(body.findings[0]?.code, label).toBe('CR-E0001');
          }
        }
      }
    } finally {
      await app.close();
    }
  }, 120_000);
});
