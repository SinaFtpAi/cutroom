import { mkdtemp, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ROUTES, createServerApp } from '../src/index.js';
import type { HealthProbes } from '../src/health.js';
import { backupDirectoryProbe, collectHealthReport, shareProbe } from '../src/health.js';

/** Fixed clock so backup staleness arithmetic is pinned to the hour. */
const NOW = new Date('2026-12-14T12:00:00.000Z');

/** Wraps one probe answer as an immediately resolved probe (lint bans bare async stubs). */
function resolved<T>(value: T): () => Promise<T> {
  return () => Promise.resolve(value);
}

/** Every probe answering healthy, so each test breaks exactly one section. */
function healthyProbes(overrides: HealthProbes = {}): HealthProbes {
  return {
    database: resolved({ status: 'ok', poolSize: 8 }),
    pools: resolved([
      { pool: 'heavy', slots: 2 },
      { pool: 'render', slots: 6 },
      { pool: 'light', slots: 8 },
      { pool: 'agent', slots: 4 },
    ]),
    disk: resolved({ freeBytes: 200_000_000_000, reserveBytes: 50_000_000_000 }),
    agents: resolved({ available: 3, configured: 4 }),
    lastBackup: resolved('2026-12-14T03:00:00.000Z'),
    ...overrides,
  };
}

describe('collectHealthReport', () => {
  it('reports ok overall when database, disk and backup are healthy', async () => {
    const report = await collectHealthReport(healthyProbes(), NOW);
    expect(report.status).toBe('ok');
    expect(report.database).toEqual({ status: 'ok', poolSize: 8 });
    expect(report.disk).toEqual({
      status: 'ok',
      freeBytes: 200_000_000_000,
      reserveBytes: 50_000_000_000,
    });
    expect(report.agents).toEqual({ status: 'ok', available: 3, configured: 4 });
    expect(report.lastBackup).toEqual({
      status: 'ok',
      lastBackupAt: '2026-12-14T03:00:00.000Z',
    });
    expect(report.pools).toEqual([
      { pool: 'agent', slots: 4 },
      { pool: 'heavy', slots: 2 },
      { pool: 'light', slots: 8 },
      { pool: 'render', slots: 6 },
    ]);
  });

  it('degrades with honest not-configured sections when no probes are wired (dev server)', async () => {
    const report = await collectHealthReport({}, NOW);
    expect(report.status).toBe('degraded');
    expect(report.database.status).toBe('not-configured');
    expect(report.disk.status).toBe('unknown');
    expect(report.agents).toEqual({ status: 'not-configured', available: 0, configured: 0 });
    expect(report.lastBackup).toEqual({ status: 'missing', lastBackupAt: null });
    expect(report.pools).toEqual([]);
  });

  it('never throws when the database probe fails; it reports the database down', async () => {
    const report = await collectHealthReport(
      healthyProbes({
        database: () => Promise.reject(new Error('connection refused')),
      }),
      NOW,
    );
    expect(report.database.status).toBe('down');
    expect(report.status).toBe('degraded');
  });

  it('degrades only the throwing section when a pools, disk, agents or backup probe fails', async () => {
    const explodes = (): Promise<never> => Promise.reject(new Error('probe exploded'));

    const poolsReport = await collectHealthReport(healthyProbes({ pools: explodes }), NOW);
    expect(poolsReport.pools).toEqual([]);
    expect(poolsReport.status).toBe('ok');

    const diskReport = await collectHealthReport(healthyProbes({ disk: explodes }), NOW);
    expect(diskReport.disk).toEqual({ status: 'unknown' });
    expect(diskReport.status).toBe('degraded');

    const agentsReport = await collectHealthReport(healthyProbes({ agents: explodes }), NOW);
    expect(agentsReport.agents).toEqual({ status: 'degraded', available: 0, configured: 0 });
    // Agents stay out of the overall word even when their probe fails.
    expect(agentsReport.status).toBe('ok');

    const backupReport = await collectHealthReport(healthyProbes({ lastBackup: explodes }), NOW);
    expect(backupReport.lastBackup).toEqual({ status: 'missing', lastBackupAt: null });
    expect(backupReport.status).toBe('degraded');
  });

  it('bounds a never-resolving probe: its section degrades, the signal aborts, others stay ok', async () => {
    let seenSignal: AbortSignal | undefined;
    const report = await collectHealthReport(
      healthyProbes({
        database: (signal) => {
          seenSignal = signal;
          return new Promise<never>(() => undefined);
        },
      }),
      NOW,
      { probeTimeoutMs: 10 },
    );
    expect(report.database.status).toBe('down');
    expect(report.status).toBe('degraded');
    expect(report.disk.status).toBe('ok');
    expect(report.lastBackup.status).toBe('ok');
    expect(seenSignal?.aborted).toBe(true);
  });

  it('marks disk low at or below the reserve and ok above it', async () => {
    const atReserve = await collectHealthReport(
      healthyProbes({
        disk: resolved({ freeBytes: 50_000_000_000, reserveBytes: 50_000_000_000 }),
      }),
      NOW,
    );
    expect(atReserve.disk.status).toBe('low');
    expect(atReserve.status).toBe('degraded');

    const aboveReserve = await collectHealthReport(
      healthyProbes({
        disk: resolved({ freeBytes: 50_000_000_001, reserveBytes: 50_000_000_000 }),
      }),
      NOW,
    );
    expect(aboveReserve.disk.status).toBe('ok');
    expect(aboveReserve.status).toBe('ok');
  });

  it('marks a backup older than the stale window stale and a recent one ok', async () => {
    const stale = await collectHealthReport(
      healthyProbes({ lastBackup: resolved('2026-12-12T11:00:00.000Z') }),
      NOW,
    );
    expect(stale.lastBackup).toEqual({ status: 'stale', lastBackupAt: '2026-12-12T11:00:00.000Z' });
    expect(stale.status).toBe('degraded');

    const recent = await collectHealthReport(
      healthyProbes({ lastBackup: resolved('2026-12-13T12:00:01.000Z') }),
      NOW,
    );
    expect(recent.lastBackup.status).toBe('ok');
  });

  it('treats an unparseable backup time as missing, never as ok', async () => {
    const report = await collectHealthReport(
      healthyProbes({ lastBackup: resolved('not-a-date') }),
      NOW,
    );
    expect(report.lastBackup).toEqual({ status: 'missing', lastBackupAt: null });
  });

  it('marks externally managed backups unverified instead of missing, without degrading the server', async () => {
    const report = await collectHealthReport(healthyProbes({ lastBackup: resolved(null) }), NOW, {
      backupMode: 'external',
    });
    expect(report.lastBackup).toEqual({ status: 'unverified', lastBackupAt: null });
    expect(report.status).toBe('ok');
  });

  it('shares one database probe across concurrent health collections and reuses its answer briefly', async () => {
    let calls = 0;
    let releaseProbe: ((value: { status: 'ok'; poolSize: number }) => void) | undefined;
    const shared = shareProbe(
      () => {
        calls += 1;
        return new Promise<{ status: 'ok'; poolSize: number }>((resolvePromise) => {
          releaseProbe = resolvePromise;
        });
      },
      { ttlMs: 60_000 },
    );
    const probes = healthyProbes({ database: shared });
    // Three public health requests land while the probe is still in
    // flight: exactly one underlying probe may run (fix round).
    const pending = [
      collectHealthReport(probes, NOW),
      collectHealthReport(probes, NOW),
      collectHealthReport(probes, NOW),
    ];
    expect(calls).toBe(1);
    releaseProbe?.({ status: 'ok', poolSize: 8 });
    const reports = await Promise.all(pending);
    expect(reports.every((report) => report.database.status === 'ok')).toBe(true);
    // A settled answer is reused inside the window, still one call.
    const again = await collectHealthReport(probes, NOW);
    expect(again.database.status).toBe('ok');
    expect(calls).toBe(1);
  });

  it('times out a hung shared probe, caches its failure, and starts fresh after the ttl', async () => {
    let calls = 0;
    let nowMs = 1_000;
    let seenSignal: AbortSignal | undefined;
    const shared = shareProbe(
      (signal) => {
        calls += 1;
        seenSignal = signal;
        return new Promise<never>(() => undefined);
      },
      { ttlMs: 1_000, timeoutMs: 20, now: () => nowMs },
    );
    await expect(shared(new AbortController().signal)).rejects.toThrow(/timed out/);
    expect(seenSignal?.aborted).toBe(true);
    expect(calls).toBe(1);
    // Inside the ttl the cached failure is reused, not a second stuck probe.
    await expect(shared(new AbortController().signal)).rejects.toThrow(/timed out/);
    expect(calls).toBe(1);
    // Once the ttl passes the next caller starts fresh work.
    nowMs += 1_001;
    await expect(shared(new AbortController().signal)).rejects.toThrow(/timed out/);
    expect(calls).toBe(2);
  });

  it('shows exhausted agents as degraded in their section without degrading the server', async () => {
    // Manual stations work until P12 agents land, so an exhausted ladder
    // must be visible but must not flip the whole server to degraded.
    const report = await collectHealthReport(
      healthyProbes({ agents: resolved({ available: 0, configured: 4 }) }),
      NOW,
    );
    expect(report.agents).toEqual({ status: 'degraded', available: 0, configured: 4 });
    expect(report.status).toBe('ok');
  });

  it('drops pools with impossible slot counts and sorts the rest by name', async () => {
    const report = await collectHealthReport(
      healthyProbes({
        pools: resolved([
          { pool: 'render', slots: 6 },
          { pool: 'heavy', slots: 0 },
          { pool: 'agent', slots: 4 },
          { pool: 'light', slots: 2.5 },
        ]),
      }),
      NOW,
    );
    expect(report.pools).toEqual([
      { pool: 'agent', slots: 4 },
      { pool: 'render', slots: 6 },
    ]);
  });
});

describe('backupDirectoryProbe', () => {
  it('returns the newest dump time and null for an empty or missing directory', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-backups-'));
    expect(await backupDirectoryProbe(directory)()).toBeNull();
    expect(await backupDirectoryProbe(join(directory, 'missing'))()).toBeNull();

    const olderDump = join(directory, 'db-20261213T030000Z.dump');
    const newerDump = join(directory, 'db-20261214T030000Z.dump');
    await writeFile(olderDump, 'older');
    await writeFile(newerDump, 'newer');
    await writeFile(join(directory, 'media-backup.log'), 'not a dump');
    await utimes(
      olderDump,
      new Date('2026-12-13T03:00:00.000Z'),
      new Date('2026-12-13T03:00:00.000Z'),
    );
    await utimes(
      newerDump,
      new Date('2026-12-14T03:00:00.000Z'),
      new Date('2026-12-14T03:00:00.000Z'),
    );

    expect(await backupDirectoryProbe(directory)()).toBe('2026-12-14T03:00:00.000Z');
  });

  it('prefers the completion record over a newer-looking dump, and a corrupt record reads as no backup', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-backups-'));
    const dumpPath = join(directory, 'db-20261214T030000Z.dump');
    await writeFile(dumpPath, 'dump');
    await utimes(
      dumpPath,
      new Date('2026-12-14T03:00:00.000Z'),
      new Date('2026-12-14T03:00:00.000Z'),
    );
    // The record is older than the dump's mtime on purpose: a run
    // that renamed a dump but never completed must not look fresh.
    await writeFile(
      join(directory, 'backup-complete.json'),
      JSON.stringify({ stamp: '20261213T030000Z', finishedAt: '2026-12-13T03:05:00.000Z' }),
    );
    expect(await backupDirectoryProbe(directory)()).toBe('2026-12-13T03:05:00.000Z');

    await writeFile(join(directory, 'backup-complete.json'), 'not json');
    expect(await backupDirectoryProbe(directory)()).toBeNull();
  });

  it('never falls back to a published dump while a new-contract run is incomplete', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-backups-'));
    const dumpPath = join(directory, 'db-20261214T030000Z.dump');
    await writeFile(dumpPath, 'published-dump-before-crash');
    await utimes(
      dumpPath,
      new Date('2026-12-14T03:00:00.000Z'),
      new Date('2026-12-14T03:00:00.000Z'),
    );
    await writeFile(join(directory, 'backup-incomplete'), '20261214T030000Z\n');
    // The first run died after publishing the dump but before writing
    // its completion record: the legacy fallback must not call it fresh.
    expect(await backupDirectoryProbe(directory)()).toBeNull();
  });
});

describe('GET /api/health', () => {
  it('answers with the collected report and validates against the route schema', async () => {
    const app = createServerApp({
      now: () => NOW,
      healthProvider: healthyProbes(),
    });
    const response = await app.inject({ method: 'GET', url: '/api/health' });
    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body) as { result: unknown };
    const healthRoute = ROUTES.find((route) => route.id === 'health');
    expect(healthRoute?.resultSchema.safeParse(body.result).success).toBe(true);
    expect(body.result).toMatchObject({
      status: 'ok',
      database: { status: 'ok', poolSize: 8 },
      lastBackup: { status: 'ok', lastBackupAt: '2026-12-14T03:00:00.000Z' },
    });
    await app.close();
  });

  it('still answers 200 with a degraded report when nothing is wired', async () => {
    const app = createServerApp({ now: () => NOW });
    const response = await app.inject({ method: 'GET', url: '/api/health' });
    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body) as { result: { status: string } };
    expect(body.result.status).toBe('degraded');
    await app.close();
  });

  it('builds the disk section from mediaRoot with the configured reserve by default', async () => {
    const mediaRoot = await mkdtemp(join(tmpdir(), 'cutwright-health-media-'));
    const app = createServerApp({ now: () => NOW, mediaRoot, diskReserveBytes: 12345 });
    const response = await app.inject({ method: 'GET', url: '/api/health' });
    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body) as {
      result: { disk: { status: string; freeBytes?: number; reserveBytes?: number } };
    };
    expect(body.result.disk.status).toBe('ok');
    expect(body.result.disk.reserveBytes).toBe(12345);
    expect(body.result.disk.freeBytes).toBeGreaterThan(12345);
    await app.close();
  });

  it('runs the database probe once for concurrent health requests (bounded queue)', async () => {
    let calls = 0;
    const app = createServerApp({
      now: () => NOW,
      healthProvider: {
        database: async () => {
          calls += 1;
          await new Promise((resolvePromise) => setTimeout(resolvePromise, 30));
          return { status: 'ok' as const, poolSize: 8 };
        },
      },
    });
    const responses = await Promise.all([
      app.inject({ method: 'GET', url: '/api/health' }),
      app.inject({ method: 'GET', url: '/api/health' }),
      app.inject({ method: 'GET', url: '/api/health' }),
    ]);
    expect(responses.every((response) => response.statusCode === 200)).toBe(true);
    expect(calls).toBe(1);
    await app.close();
  });

  it('lets an explicit disk probe win over the mediaRoot default', async () => {
    const mediaRoot = await mkdtemp(join(tmpdir(), 'cutwright-health-media-'));
    const app = createServerApp({
      now: () => NOW,
      mediaRoot,
      diskReserveBytes: 12345,
      healthProvider: { disk: resolved({ freeBytes: 7, reserveBytes: 3 }) },
    });
    const response = await app.inject({ method: 'GET', url: '/api/health' });
    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.body) as {
      result: { disk: { status: string; freeBytes?: number; reserveBytes?: number } };
    };
    expect(body.result.disk).toEqual({ status: 'ok', freeBytes: 7, reserveBytes: 3 });
    await app.close();
  });
});
