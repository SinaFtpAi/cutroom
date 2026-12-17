import { readFileSync } from 'node:fs';

import { afterEach, describe, expect, it } from 'vitest';

import { InMemoryMetricsSource, MetricsService } from '@cutwright/learn';
import type { MetricsDataset } from '@cutwright/learn';
import { ROUTES, createServerApp } from '../src/index.js';
import type { ServerApp } from '../src/index.js';

/** Password shared by the seeded HTTP accounts. */
const PASSWORD = 'metrics-http-password-for-tests';
/** Fixed report clock so generatedAt stays deterministic. */
const NOW = new Date('2026-12-15T12:00:00.000Z');

/** Apps created by these tests, closed after each one. */
const apps: ServerApp[] = [];

afterEach(async () => {
  for (const app of apps.splice(0)) {
    await app.close();
  }
});

/**
 * Builds a seeded metrics dataset with one edit, one approved station,
 * one hold and one agent run so the HTTP result is easy to hand count.
 *
 * @returns The seeded dataset.
 */
function seededDataset(): MetricsDataset {
  return {
    edits: [{ id: 'e1', projectId: 'p1', formatId: 'f1', createdAt: '2026-12-07T08:00:00.000Z' }],
    stations: [{ id: 's1', editId: 'e1', name: 'final', ordinal: 0, state: 'approved' }],
    stationEvents: [{ stationId: 's1', event: 'approve', at: '2026-12-07T09:30:00.000Z' }],
    holds: [
      {
        stationId: 's1',
        userId: 'u1',
        acquiredAt: '2026-12-07T09:00:00.000Z',
        endedAt: '2026-12-07T09:02:00.000Z',
      },
    ],
    uploads: [{ editId: 'e1', state: 'complete', createdAt: '2026-12-07T08:30:00.000Z' }],
    issues: [],
    issueEvents: [],
    judgeScores: [
      { stationId: 's1', agreedWithApprover: true, createdAt: '2026-12-07T09:30:00.000Z' },
    ],
    agentRuns: [
      {
        jobId: 'j1',
        stationId: 's1',
        account: 'acc-a',
        tokensIn: 12,
        tokensOut: 3,
        seconds: 4,
        createdAt: '2026-12-07T09:10:00.000Z',
      },
    ],
    jobs: [{ id: 'j1', editId: 'e1', state: 'done' }],
    runs: [{ id: 'r1', editId: 'e1', jobId: 'j1', startedAt: '2026-12-07T09:05:00.000Z' }],
    runNodes: [{ runId: 'r1', status: 'done' }],
  };
}

/**
 * Creates one app with the seeded metrics service and tracks it.
 *
 * @returns The app under test.
 */
function makeApp(): ServerApp {
  const app = createServerApp({
    metricsService: new MetricsService({
      source: new InMemoryMetricsSource(seededDataset()),
      now: () => NOW,
    }),
  });
  apps.push(app);
  return app;
}

/**
 * Seeds one account and signs it in through the real login route.
 *
 * @param app - The app under test.
 * @param name - Account name.
 * @param role - Project role of the account.
 * @returns The session cookie.
 */
async function seedAndSignIn(
  app: ServerApp,
  name: string,
  role: 'viewer' | 'operator' | 'approver' | 'owner',
): Promise<{ cookie: string }> {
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
  const setCookie = login.headers['set-cookie'];
  const cookieLine = String(Array.isArray(setCookie) ? setCookie[0] : setCookie);
  return { cookie: cookieLine.split(';')[0] ?? '' };
}

describe('GET /api/metrics (P13.07)', () => {
  it('answers the seeded report for an operator and matches the route result schema', async () => {
    const app = makeApp();
    const { cookie } = await seedAndSignIn(app, 'metrics-operator', 'operator');
    const response = await app.inject({
      method: 'GET',
      url: '/api/metrics',
      headers: { cookie },
    });
    expect(response.statusCode, response.body).toBe(200);
    const body = JSON.parse(response.body) as {
      ok: boolean;
      command: string;
      result: {
        generatedAt: string;
        edits: { editId: string; approverActiveMinutes: number; uploadToFinalSeconds: number }[];
        buckets: { editsCompleted: number; weekStart: string }[];
        judgeAgreement: { rate: number };
      };
    };
    expect(body.ok).toBe(true);
    expect(body.command).toBe('metrics');
    const route = ROUTES.find((candidate) => candidate.id === 'metrics');
    expect(route).toBeDefined();
    expect(route?.resultSchema.safeParse(body.result).success).toBe(true);
    expect(body.result.generatedAt).toBe(NOW.toISOString());
    expect(body.result.edits).toHaveLength(1);
    expect(body.result.edits[0]).toMatchObject({
      editId: 'e1',
      approverActiveMinutes: 2,
      uploadToFinalSeconds: 3600,
    });
    expect(body.result.buckets).toHaveLength(1);
    expect(body.result.buckets[0]).toMatchObject({
      weekStart: '2026-12-07',
      editsCompleted: 1,
    });
    expect(body.result.judgeAgreement.rate).toBe(1);
  });

  it('refuses a viewer and allows an admin', async () => {
    const app = makeApp();
    const viewer = await seedAndSignIn(app, 'metrics-viewer', 'viewer');
    const viewerResponse = await app.inject({
      method: 'GET',
      url: '/api/metrics',
      headers: { cookie: viewer.cookie },
    });
    expect(viewerResponse.statusCode).toBe(403);
    const body = JSON.parse(viewerResponse.body) as { findings: { code: string }[] };
    expect(body.findings[0]?.code).toBe('CR-E9502');

    await app.serverService.createUser({
      name: 'metrics-admin',
      displayName: 'Metrics admin',
      password: PASSWORD,
      role: 'viewer',
      isAdmin: true,
    });
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { name: 'metrics-admin', password: PASSWORD },
    });
    const setCookie = login.headers['set-cookie'];
    const cookie = String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(';')[0] ?? '';
    const adminResponse = await app.inject({
      method: 'GET',
      url: '/api/metrics',
      headers: { cookie },
    });
    expect(adminResponse.statusCode).toBe(200);
  });

  it('answers an empty report on a default dev app instead of the stub', async () => {
    const app = createServerApp();
    apps.push(app);
    await app.serverService.createUser({
      name: 'metrics-owner',
      displayName: 'Metrics owner',
      password: PASSWORD,
      role: 'owner',
      isAdmin: false,
    });
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { name: 'metrics-owner', password: PASSWORD },
    });
    const setCookie = login.headers['set-cookie'];
    const cookie = String(Array.isArray(setCookie) ? setCookie[0] : setCookie).split(';')[0] ?? '';
    const response = await app.inject({
      method: 'GET',
      url: '/api/metrics',
      headers: { cookie },
    });
    expect(response.statusCode, response.body).toBe(200);
    const body = JSON.parse(response.body) as { result: Record<string, unknown> };
    expect(body.result).toMatchObject({ edits: [], buckets: [] });
  });
});

describe('metrics package boundary (P13.07)', () => {
  it('depends on @cutwright/learn and imports its metrics through the package root', () => {
    const packageJson = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { dependencies?: Record<string, string> };
    expect(packageJson.dependencies?.['@cutwright/learn']).toBe('workspace:*');

    const buildAppSource = readFileSync(
      new URL('../src/app/build-app.ts', import.meta.url),
      'utf8',
    );
    // Architecture section 20 forbids deep imports across package exports.
    expect(buildAppSource).not.toContain('learn/src/metrics');
    expect(buildAppSource).toContain("from '@cutwright/learn'");
  });
});
