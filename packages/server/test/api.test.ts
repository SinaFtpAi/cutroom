import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { EnvelopeSchema } from '@cutwright/core';

import { CSRF_HEADER_NAME, ROUTES, SESSION_COOKIE_NAME, createServerApp } from '../src/index.js';
import type { RouteDefinition, ServerAppOptions } from '../src/index.js';

/** One seeded account per role, all sharing one known password. */
const SEED_PASSWORD = 'correct horse battery';

/** Builds app options with a movable clock, so expiry tests stay fast. */
function clockedOptions(overrides: Partial<ServerAppOptions> = {}): {
  options: ServerAppOptions;
  advanceSeconds: (seconds: number) => void;
} {
  let nowMs = Date.parse('2026-12-14T00:00:00.000Z');
  return {
    options: {
      now: (): Date => new Date(nowMs),
      ...overrides,
    },
    advanceSeconds: (seconds: number): void => {
      nowMs += seconds * 1000;
    },
  };
}

/** Seeds one user through the app's own store and returns its credentials. */
async function seedUser(
  app: ReturnType<typeof createServerApp>,
  name: string,
  role: 'viewer' | 'operator' | 'approver' | 'owner',
  password = SEED_PASSWORD,
): Promise<{ name: string; password: string }> {
  const service = app.serverService;
  await service.createUser({ name, displayName: name, password, role, isAdmin: false });
  return { name, password };
}

/** Logs in through the real route and returns the cookie and CSRF token. */
async function login(
  app: ReturnType<typeof createServerApp>,
  name: string,
  password = SEED_PASSWORD,
): Promise<{ cookie: string; csrfToken: string; user: Record<string, unknown> }> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { name, password },
  });
  expect(response.statusCode, response.body).toBe(200);
  const body = JSON.parse(response.body) as {
    result: { csrfToken: string; user: Record<string, unknown> };
  };
  const setCookie = response.headers['set-cookie'];
  const cookieLine = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  expect(cookieLine).toBeDefined();
  const cookie = String(cookieLine).split(';')[0] ?? '';
  return { cookie, csrfToken: body.result.csrfToken, user: body.result.user };
}

describe('envelope and health', () => {
  it('answers GET /api/health with an envelope', async () => {
    const { options } = clockedOptions();
    const app = createServerApp(options);
    const response = await app.inject({ method: 'GET', url: '/api/health' });
    expect(response.statusCode).toBe(200);
    const parsed = EnvelopeSchema.safeParse(JSON.parse(response.body));
    expect(parsed.success).toBe(true);
    expect(parsed.data?.ok).toBe(true);
    // P9.10: health reports every section; an unwired dev server is
    // degraded (not-configured database), never a bare ok.
    expect(parsed.data?.result).toMatchObject({
      status: 'degraded',
      database: { status: 'not-configured' },
      disk: { status: 'unknown' },
      agents: { status: 'not-configured', available: 0, configured: 0 },
      lastBackup: { status: 'missing', lastBackupAt: null },
      pools: [],
    });
    await app.close();
  });

  it('reports unknown routes as a CR-E9509 finding, not a stack trace', async () => {
    const app = createServerApp(clockedOptions().options);
    const response = await app.inject({ method: 'GET', url: '/api/nope' });
    expect(response.statusCode).toBe(404);
    const body = JSON.parse(response.body) as { ok: boolean; findings: { code: string }[] };
    expect(body.ok).toBe(false);
    expect(body.findings[0]?.code).toBe('CR-E9509');
    await app.close();
  });
});

describe('login, sessions and cookies', () => {
  it('sets an HttpOnly SameSite=Lax session cookie without Secure over plain HTTP', async () => {
    const app = createServerApp(clockedOptions().options);
    await seedUser(app, 'nadia', 'viewer');
    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { name: 'nadia', password: SEED_PASSWORD },
    });
    expect(response.statusCode).toBe(200);
    const setCookie = response.headers['set-cookie'];
    const cookieLine = String(Array.isArray(setCookie) ? setCookie[0] : setCookie);
    expect(cookieLine).toContain(`${SESSION_COOKIE_NAME}=`);
    expect(cookieLine).toContain('HttpOnly');
    expect(cookieLine).toContain('SameSite=Lax');
    expect(cookieLine).toContain('Path=/');
    expect(cookieLine).not.toContain('Secure');
    await app.close();
  });

  it('adds Secure behind HTTPS, by option and by forwarded proto', async () => {
    const secureApp = createServerApp({ ...clockedOptions().options, secureCookies: true });
    await seedUser(secureApp, 'nadia', 'viewer');
    const secureResponse = await secureApp.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { name: 'nadia', password: SEED_PASSWORD },
    });
    expect(String(secureResponse.headers['set-cookie'])).toContain('Secure');
    await secureApp.close();

    const forwardedApp = createServerApp(clockedOptions().options);
    await seedUser(forwardedApp, 'nadia', 'viewer');
    const forwardedResponse = await forwardedApp.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-proto': 'https' },
      payload: { name: 'nadia', password: SEED_PASSWORD },
    });
    expect(String(forwardedResponse.headers['set-cookie'])).toContain('Secure');
    await forwardedApp.close();
  });

  it('rejects a wrong password and an unknown user with the same finding', async () => {
    const app = createServerApp(clockedOptions().options);
    await seedUser(app, 'nadia', 'viewer');
    for (const payload of [
      { name: 'nadia', password: 'wrong-password-here' },
      { name: 'ghost', password: SEED_PASSWORD },
    ]) {
      const response = await app.inject({ method: 'POST', url: '/api/auth/login', payload });
      expect(response.statusCode).toBe(401);
      const body = JSON.parse(response.body) as { findings: { code: string; message: string }[] };
      expect(body.findings[0]?.code).toBe('CR-E9503');
      // The message must not reveal whether the account exists.
      expect(body.findings[0]?.message).toBe('Sign-in failed.');
    }
    await app.close();
  });

  it('rejects a disabled account at sign-in', async () => {
    const app = createServerApp(clockedOptions().options);
    const user = await app.serverService.createUser({
      name: 'former',
      displayName: 'Former',
      password: SEED_PASSWORD,
      role: 'viewer',
      isAdmin: false,
    });
    await app.serverService.setUserDisabled(user.id, true);
    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { name: 'former', password: SEED_PASSWORD },
    });
    expect(response.statusCode).toBe(401);
    await app.close();
  });

  it('expires the session after the TTL and clears it', async () => {
    const { options, advanceSeconds } = clockedOptions({ sessionTtlSeconds: 60 });
    const app = createServerApp(options);
    await seedUser(app, 'nadia', 'viewer');
    const { cookie } = await login(app, 'nadia');
    const before = await app.inject({
      method: 'GET',
      url: '/api/me/inbox',
      headers: { cookie },
    });
    // Built by P9.11: a live session reads the (empty) inbox with 200.
    expect(before.statusCode).toBe(200);
    advanceSeconds(61);
    const after = await app.inject({
      method: 'GET',
      url: '/api/me/inbox',
      headers: { cookie },
    });
    expect(after.statusCode).toBe(401);
    await app.close();
  });

  it('logs out, clears the cookie and kills the session', async () => {
    const app = createServerApp(clockedOptions().options);
    await seedUser(app, 'nadia', 'viewer');
    const { cookie, csrfToken } = await login(app, 'nadia');
    const logout = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie, [CSRF_HEADER_NAME]: csrfToken },
      payload: {},
    });
    expect(logout.statusCode).toBe(200);
    expect(String(logout.headers['set-cookie'])).toContain(`${SESSION_COOKIE_NAME}=;`);
    const reuse = await app.inject({
      method: 'GET',
      url: '/api/me/inbox',
      headers: { cookie },
    });
    expect(reuse.statusCode).toBe(401);
    await app.close();
  });
});

describe('csrf and validation', () => {
  it('refuses a mutating request without the CSRF header', async () => {
    const app = createServerApp(clockedOptions().options);
    await seedUser(app, 'omid', 'operator');
    const { cookie } = await login(app, 'omid');
    const response = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { cookie },
      payload: { name: 'demo' },
    });
    expect(response.statusCode).toBe(403);
    const body = JSON.parse(response.body) as { findings: { code: string }[] };
    expect(body.findings[0]?.code).toBe('CR-E9506');
    await app.close();
  });

  it('refuses a mutating request with a wrong CSRF token', async () => {
    const app = createServerApp(clockedOptions().options);
    await seedUser(app, 'omid', 'operator');
    const { cookie } = await login(app, 'omid');
    const response = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { cookie, [CSRF_HEADER_NAME]: 'not-the-token' },
      payload: { name: 'demo' },
    });
    expect(response.statusCode).toBe(403);
    await app.close();
  });

  it('reports an invalid body as CR-E9505 with the field named', async () => {
    const app = createServerApp(clockedOptions().options);
    await seedUser(app, 'omid', 'operator');
    const { cookie, csrfToken } = await login(app, 'omid');
    const response = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { cookie, [CSRF_HEADER_NAME]: csrfToken },
      payload: { unexpected: true },
    });
    expect(response.statusCode).toBe(400);
    const body = JSON.parse(response.body) as { findings: { code: string; message: string }[] };
    expect(body.findings[0]?.code).toBe('CR-E9505');
    expect(body.findings[0]?.message).toContain('name');
    await app.close();
  });

  it('refuses malformed JSON as a finding instead of a stack trace', async () => {
    const app = createServerApp(clockedOptions().options);
    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: '{not json',
    });
    expect(response.statusCode).toBe(400);
    const body = JSON.parse(response.body) as { findings: { code: string }[] };
    expect(body.findings[0]?.code).toBe('CR-E9505');
    await app.close();
  });
});

describe('login rate limit', () => {
  it('locks out after the configured failures and recovers after the window', async () => {
    const { options, advanceSeconds } = clockedOptions({
      loginMaxAttempts: 3,
      loginWindowSeconds: 900,
    });
    const app = createServerApp(options);
    await seedUser(app, 'nadia', 'viewer');
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const failed = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { name: 'nadia', password: 'wrong-password-here' },
      });
      expect(failed.statusCode).toBe(401);
    }
    const blocked = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { name: 'nadia', password: SEED_PASSWORD },
    });
    expect(blocked.statusCode).toBe(429);
    const blockedBody = JSON.parse(blocked.body) as { findings: { code: string }[] };
    expect(blockedBody.findings[0]?.code).toBe('CR-E9504');
    advanceSeconds(901);
    const recovered = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { name: 'nadia', password: SEED_PASSWORD },
    });
    expect(recovered.statusCode).toBe(200);
    await app.close();
  });

  it('keys the lockout on X-Forwarded-For only when trustProxy is set (m3)', async () => {
    const wrongFrom = (app: ReturnType<typeof createServerApp>, forwardedFor: string) =>
      app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'x-forwarded-for': forwardedFor },
        payload: { name: 'nadia', password: 'wrong-password-here' },
      });
    const correctFrom = (app: ReturnType<typeof createServerApp>, forwardedFor: string) =>
      app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'x-forwarded-for': forwardedFor },
        payload: { name: 'nadia', password: SEED_PASSWORD },
      });

    // Behind a proxy with trustProxy on: failures from one forwarded
    // client address do not lock out a different forwarded address.
    const proxied = createServerApp(
      clockedOptions({ loginMaxAttempts: 2, loginWindowSeconds: 900, trustProxy: true }).options,
    );
    await seedUser(proxied, 'nadia', 'viewer');
    expect((await wrongFrom(proxied, '203.0.113.10')).statusCode).toBe(401);
    expect((await wrongFrom(proxied, '203.0.113.10')).statusCode).toBe(401);
    expect((await correctFrom(proxied, '203.0.113.10')).statusCode).toBe(429);
    expect((await correctFrom(proxied, '203.0.113.11')).statusCode, 'other client').toBe(200);
    await proxied.close();

    // The default refuses to trust the header, so every proxied user
    // shares the proxy address lockout bucket (the pre-m3 behaviour).
    const direct = createServerApp(
      clockedOptions({ loginMaxAttempts: 2, loginWindowSeconds: 900 }).options,
    );
    await seedUser(direct, 'nadia', 'viewer');
    expect((await wrongFrom(direct, '203.0.113.10')).statusCode).toBe(401);
    expect((await wrongFrom(direct, '203.0.113.10')).statusCode).toBe(401);
    expect((await correctFrom(direct, '203.0.113.11')).statusCode).toBe(429);
    await direct.close();
  });
});

/** One operation of the served OpenAPI document, as the test reads it. */
interface OpenApiOperation {
  operationId?: string;
  summary?: string;
  parameters?: { name: string }[];
  responses?: Record<string, { content?: Record<string, { schema?: Record<string, unknown> }> }>;
}

/** The slice of the served OpenAPI document these tests validate. */
interface OpenApiDocumentView {
  openapi?: string;
  info?: { title?: string; version?: string };
  paths?: Record<string, Record<string, OpenApiOperation>>;
}

/**
 * Converts one route-table path to its OpenAPI template form, written
 * independently of the generator so a wrong conversion fails here.
 *
 * @param path - Route-table path, for example `/api/edits/:id`.
 * @returns The OpenAPI path template.
 */
function expectedOpenApiPath(path: string): string {
  return path
    .replaceAll(':sha256', '{sha256}')
    .replaceAll(':id', '{id}')
    .replaceAll(':name', '{name}')
    .replaceAll('*', '{path}');
}

/**
 * Lists the path parameter names of one route-table path, in order.
 *
 * @param path - Route-table path.
 * @returns Parameter names without their colon (`path` for the tus `*`).
 */
function expectedPathParameters(path: string): string[] {
  const names: string[] = [];
  for (const segment of path.split('/')) {
    if (segment.startsWith(':')) {
      names.push(segment.slice(1));
    } else if (segment === '*') {
      names.push('path');
    }
  }
  return names;
}

/**
 * Finds one route-table entry by id, failing the test when it is absent.
 *
 * @param id - Route id, for example `auth.logout`.
 * @returns The route definition.
 */
function routeById(id: string): RouteDefinition {
  const route = ROUTES.find((candidate) => candidate.id === id);
  expect(route, id).toBeDefined();
  if (route === undefined) {
    throw new Error(`Route ${id} is missing from the route table.`);
  }
  return route;
}

/**
 * Reads the JSON Schema the OpenAPI document declares for one
 * operation's success result (the envelope's `result` property).
 *
 * @param document - The served document.
 * @param route - The route whose operation to read.
 * @returns The declared result schema.
 */
function declaredResultSchema(
  document: OpenApiDocumentView,
  route: RouteDefinition,
): Record<string, unknown> {
  const operation = document.paths?.[expectedOpenApiPath(route.path)]?.[route.method.toLowerCase()];
  const envelope = operation?.responses?.['200']?.content?.['application/json']?.schema;
  const properties = envelope?.properties as Record<string, unknown> | undefined;
  return (properties?.result ?? {}) as Record<string, unknown>;
}

describe('openapi document', () => {
  it('enumerates, validates and documents every route-table route', async () => {
    const app = createServerApp(clockedOptions().options);
    await seedUser(app, 'nadia', 'viewer');
    const { cookie } = await login(app, 'nadia');
    const response = await app.inject({
      method: 'GET',
      url: '/api/openapi.json',
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    const document = JSON.parse(response.body) as OpenApiDocumentView;

    // The document itself: dialect, metadata and path count.
    expect(document.openapi).toBe('3.1.0');
    expect(document.info?.title).toBeTruthy();
    expect(document.info?.version).toBeTruthy();
    const expectedPaths = new Set(ROUTES.map((route) => expectedOpenApiPath(route.path)));
    expect(Object.keys(document.paths ?? {}).sort()).toEqual([...expectedPaths].sort());

    // Routes that answer with bytes or a protocol stream carry no JSON
    // result; every other route declares a result shape with fields.
    const noJsonResult = new Set(['uploads.tus', 'media.get', 'events']);
    const operationIds = new Set<string>();
    for (const route of ROUTES) {
      const openApiPath = expectedOpenApiPath(route.path);
      const operation = document.paths?.[openApiPath]?.[route.method.toLowerCase()];
      const label = `${route.method} ${openApiPath} (${route.id})`;
      expect(operation, label).toBeDefined();
      expect(operation?.operationId, label).toBe(route.id);
      expect(operation?.summary, label).toBe(route.summary);
      operationIds.add(operation?.operationId ?? '');
      expect(
        (operation?.parameters ?? []).map((parameter) => parameter.name),
        label,
      ).toEqual(expectedPathParameters(route.path));
      expect(operation?.responses?.default, label).toBeDefined();

      // The declared result schema must be exactly the JSON Schema of
      // the route's own result schema, so the document cannot drift
      // from the schemas the handlers are checked against.
      const expected = z.toJSONSchema(route.resultSchema) as Record<string, unknown>;
      delete expected.$schema;
      const declared = declaredResultSchema(document, route);
      expect(declared, label).toEqual(expected);
      if (!noJsonResult.has(route.id)) {
        const properties = declared.properties as Record<string, unknown> | undefined;
        expect(Object.keys(properties ?? {}).length, label).toBeGreaterThan(0);
      }
    }
    expect(operationIds.size).toBe(ROUTES.length);
    await app.close();
  });

  it('answers the built routes with results matching their result schemas', async () => {
    const app = createServerApp(clockedOptions().options);
    await seedUser(app, 'nadia', 'viewer');

    const health = await app.inject({ method: 'GET', url: '/api/health' });
    expect(health.statusCode).toBe(200);
    const healthBody = JSON.parse(health.body) as { result: unknown };
    expect(routeById('health').resultSchema.safeParse(healthBody.result).success).toBe(true);

    const loginResponse = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { name: 'nadia', password: SEED_PASSWORD },
    });
    expect(loginResponse.statusCode).toBe(200);
    const loginBody = JSON.parse(loginResponse.body) as {
      result: { csrfToken: string };
    };
    expect(routeById('auth.login').resultSchema.safeParse(loginBody.result).success).toBe(true);

    const { cookie, csrfToken } = await login(app, 'nadia');
    const logout = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie, [CSRF_HEADER_NAME]: csrfToken },
      payload: {},
    });
    expect(logout.statusCode).toBe(200);
    const logoutBody = JSON.parse(logout.body) as { result: unknown };
    expect(logoutBody.result).toEqual({ signedOut: true });
    expect(routeById('auth.logout').resultSchema.safeParse(logoutBody.result).success).toBe(true);
    await app.close();
  });

  it('keeps a stub route inside the error envelope, with no result', async () => {
    const app = createServerApp(clockedOptions().options);
    await seedUser(app, 'nadia', 'viewer');
    const { cookie } = await login(app, 'nadia');
    const response = await app.inject({
      method: 'GET',
      url: '/api/proposals',
      headers: { cookie },
    });
    expect(response.statusCode).toBe(501);
    const parsed = EnvelopeSchema.safeParse(JSON.parse(response.body));
    expect(parsed.success).toBe(true);
    expect(parsed.data?.ok).toBe(false);
    expect(parsed.data?.findings[0]?.code).toBe('CR-E0001');
    await app.close();
  });
});

describe('direct-change and format-version bodies', () => {
  /** One station id enough for the gate: paths take any segment. */
  const STATION_URL = '/api/stations/00000000-0000-4000-8000-000000000001/direct-change';

  it('rejects a direct change missing the fields its kind needs', async () => {
    const app = createServerApp(clockedOptions().options);
    await seedUser(app, 'omid', 'operator');
    const { cookie, csrfToken } = await login(app, 'omid');
    const incomplete: Record<string, unknown>[] = [
      { change: { kind: 'take' } },
      { change: { kind: 'take', line: 'L01' } },
      { change: { kind: 'caption-text', caption: 'L01' } },
      { change: { kind: 'cut-nudge', cut: 'cut-1' } },
      { change: { kind: 'cut-nudge', cut: 'cut-1', frames: 1.5 } },
      { change: { kind: 'cue-toggle', cue: 'card-1' } },
      { change: { kind: 'cue-toggle', cue: 'card-1', enabled: 'yes' } },
      { change: { kind: 'take', line: 'L01', take: 'take-1', frames: 3 } },
      { change: { kind: 'bogus', line: 'L01', take: 'take-1' } },
    ];
    for (const payload of incomplete) {
      const response = await app.inject({
        method: 'POST',
        url: STATION_URL,
        headers: { cookie, [CSRF_HEADER_NAME]: csrfToken },
        payload,
      });
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
      const body = JSON.parse(response.body) as { findings: { code: string }[] };
      expect(body.findings[0]?.code, JSON.stringify(payload)).toBe('CR-E9505');
    }
    await app.close();
  });

  it('passes every complete direct-change kind to the handler gate', async () => {
    const app = createServerApp(clockedOptions().options);
    await seedUser(app, 'omid', 'operator');
    const { cookie, csrfToken } = await login(app, 'omid');
    const complete: Record<string, unknown>[] = [
      { change: { kind: 'take', line: 'L01', take: 'take-1' } },
      { change: { kind: 'caption-text', caption: 'L01', text: 'Fixed caption.' } },
      { change: { kind: 'cut-nudge', cut: 'cut-1', frames: -3 } },
      { change: { kind: 'cue-toggle', cue: 'card-1', enabled: false } },
    ];
    for (const payload of complete) {
      const response = await app.inject({
        method: 'POST',
        url: STATION_URL,
        headers: { cookie, [CSRF_HEADER_NAME]: csrfToken },
        payload,
      });
      // P9.09 built the handler: the body passed validation and roles,
      // then the unknown station id answers with its finding.
      expect(response.statusCode, JSON.stringify(payload)).toBe(404);
      const body = JSON.parse(response.body) as { findings: { code: string }[] };
      expect(body.findings[0]?.code, JSON.stringify(payload)).toBe('CR-E9620');
    }
    await app.close();
  });

  it('requires a real preset for a format version, not any record', async () => {
    const app = createServerApp(clockedOptions().options);
    await seedUser(app, 'owner1', 'owner');
    const { cookie, csrfToken } = await login(app, 'owner1');
    const url = '/api/formats/00000000-0000-4000-8000-000000000002/versions';
    const invalidPresets: Record<string, unknown>[] = [
      {},
      { version: 2 },
      { version: '1' },
      { version: 1, unknownKey: true },
      { version: 1, cut: { silence_db: 'loud' } },
    ];
    for (const preset of invalidPresets) {
      const response = await app.inject({
        method: 'POST',
        url,
        headers: { cookie, [CSRF_HEADER_NAME]: csrfToken },
        payload: { preset, reason: 'Test version.' },
      });
      expect(response.statusCode, JSON.stringify(preset)).toBe(400);
      const body = JSON.parse(response.body) as { findings: { code: string; message: string }[] };
      expect(body.findings[0]?.code, JSON.stringify(preset)).toBe('CR-E9505');
      expect(body.findings[0]?.message, JSON.stringify(preset)).toContain('preset');
    }

    const valid = await app.inject({
      method: 'POST',
      url,
      headers: { cookie, [CSRF_HEADER_NAME]: csrfToken },
      payload: { preset: { version: 1 }, reason: 'Test version.' },
    });
    // P9.13 built the handler: the preset passed the shared schema, then
    // the unknown format id answers with its not-found finding.
    expect(valid.statusCode).toBe(404);
    const validBody = JSON.parse(valid.body) as { findings: { code: string }[] };
    expect(validBody.findings[0]?.code).toBe('CR-E9633');
    await app.close();
  });
});
