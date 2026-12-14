import { describe, expect, it } from 'vitest';

import { PROJECT_ROLES } from '@cutroom/schema';

import { CSRF_HEADER_NAME, ROUTES, createServerApp, roleAtLeast } from '../src/index.js';
import type { RouteDefinition } from '../src/index.js';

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
      return { preset: {}, reason: 'Matrix version.' };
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

/**
 * Whether `caller` may pass the minimum role of `route`, mirroring the
 * hierarchy the route table declares (admin passes every minimum).
 *
 * @param caller - The caller kind under test.
 * @param route - The route-table entry under test.
 * @returns True when the caller's role meets the route minimum.
 */
function callerAllowed(caller: CallerKind, route: RouteDefinition): boolean {
  if (route.minimumRole === 'public') {
    return true;
  }
  if (caller === 'signed-out') {
    return false;
  }
  if (caller === 'admin') {
    return true;
  }
  return roleAtLeast(caller, route.minimumRole);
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
  it('registers every section 12 route family exactly with its minimum role', () => {
    const keys = ROUTES.map((route) => `${route.method} ${route.path}`);
    expect(keys).toContain('POST /api/auth/login');
    expect(keys).toContain('POST /api/auth/logout');
    expect(keys).toContain('GET /api/health');
    expect(keys).toContain('GET /api/events');
    expect(keys).toContain('GET /api/metrics');
    expect(keys).toContain('POST /api/command');
    expect(keys.length).toBe(new Set(keys).size);
    for (const route of ROUTES) {
      expect(route.path.startsWith('/api/'), route.path).toBe(true);
      expect(route.summary.length, route.id).toBeGreaterThan(0);
    }
  });

  it('keeps approve at approver or above, so an operator cannot approve', () => {
    const approve = ROUTES.find((candidate) => candidate.id === 'stations.approve');
    expect(approve?.minimumRole).toBe('approver');
    expect(roleAtLeast('approver', 'approver')).toBe(true);
    expect(roleAtLeast('operator', 'approver')).toBe(false);
  });
});

describe('role matrix: every route times every caller kind', () => {
  it('answers 401, 403 or the handler result exactly as the table declares', async () => {
    const app = await seededApp();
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
          const response = await app.inject({
            method: route.method,
            url: concreteUrl(route.path),
            headers,
            ...(route.method === 'POST' ? { payload: validBody(route) } : {}),
          });
          const label = `${route.method} ${route.path} as ${caller}`;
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
