import { describe, expect, it } from 'vitest';

import { EnvelopeSchema } from '@cutroom/core';

import {
  CSRF_HEADER_NAME,
  SESSION_COOKIE_NAME,
  createServerApp,
} from '../src/index.js';
import type { ServerAppOptions } from '../src/index.js';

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
  const cookie = String(cookieLine).split(';')[0];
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
    expect(parsed.data?.result).toEqual({ status: 'ok' });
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
    expect(before.statusCode).toBe(501);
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
});

describe('openapi document', () => {
  it('lists every route-table path in the OpenAPI document', async () => {
    const app = createServerApp(clockedOptions().options);
    await seedUser(app, 'nadia', 'viewer');
    const { cookie } = await login(app, 'nadia');
    const response = await app.inject({
      method: 'GET',
      url: '/api/openapi.json',
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    const document = JSON.parse(response.body) as {
      openapi: string;
      paths: Record<string, Record<string, unknown>>;
    };
    expect(document.openapi).toMatch(/^3\./);
    expect(document.paths['/api/health']).toBeDefined();
    expect(document.paths['/api/auth/login']).toBeDefined();
    expect(document.paths['/api/projects/{id}/members']).toBeDefined();
    await app.close();
  });
});
