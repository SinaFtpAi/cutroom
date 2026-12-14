import { access, readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

import type { JobPoolKind } from './agents/pause.js';

/**
 * The `GET /api/health` report (P9.10, `plan/architecture.md` section
 * 18): one section per thing an operator checks after an install or an
 * upgrade: the database, the job pools, the disk reserve, the agent
 * adapters and the last backup. The endpoint stays public and carries
 * counts and statuses only, never a secret value, a connection string
 * or a filesystem path.
 *
 * A probe that was never wired (the dev server has no database) reads
 * `not-configured`, a probe that fails reads `down` or its section's
 * failure word, and collecting a report never throws: health must
 * answer precisely when something underneath it is broken.
 */

/** How long a nightly backup may age before health calls it stale: the nightly run plus a day of grace for a missed window. */
export const HEALTH_BACKUP_STALE_MS = 36 * 60 * 60 * 1000;

/**
 * How long one health probe may run before its section degrades: a
 * hanging probe (a TCP connect to a dead database host) must never hang
 * `GET /api/health` itself, which exists to answer in exactly that case.
 */
export const HEALTH_PROBE_TIMEOUT_MS = 2000;

/**
 * How long one shared probe answer (success or failure) is reused
 * before the next health request starts fresh work: during a
 * database outage, public health requests must not each queue new
 * database work behind a pool that cannot answer (fix round).
 */
export const HEALTH_PROBE_CACHE_MS = 5000;

/** How the nightly database backup is produced (`backup.mode` in factory.yaml). */
export type HealthBackupMode = 'pg_dump' | 'external';

/** Options for {@link collectHealthReport}. */
export interface HealthReportOptions {
  /** Per-probe time bound in ms; defaults to {@link HEALTH_PROBE_TIMEOUT_MS}. */
  probeTimeoutMs?: number;
  /**
   * Who produces the database backup. `external` means the database
   * instance runs its own backups this host cannot see, so the
   * backup section reads `unverified` instead of hunting for local
   * dumps that will never appear.
   */
  backupMode?: HealthBackupMode;
}

/** The database section word: reachable, unreachable, or unwired. */
export type HealthDatabaseStatus = 'ok' | 'down' | 'not-configured';

/** The disk section word: headroom above the reserve, at or under it, or unmeasured. */
export type HealthDiskStatus = 'ok' | 'low' | 'unknown';

/** The agents section word: a ladder step can run, none can, or none is configured. */
export type HealthAgentsStatus = 'ok' | 'degraded' | 'not-configured';

/**
 * The backup section word: a fresh completed backup exists, none
 * exists, the newest is too old, or backups are external so this
 * host cannot verify their freshness at all.
 */
export type HealthBackupStatus = 'ok' | 'missing' | 'stale' | 'unverified';

/** The database section of the health report. */
export interface HealthDatabaseReport {
  /** Reachable, unreachable, or not wired into this process. */
  status: HealthDatabaseStatus;
  /** Process pool size from `factory.yaml`, when a database is wired. */
  poolSize?: number;
}

/** One job pool and its configured slot count in the health report. */
export interface HealthPoolReport {
  /** The pool name (`heavy`, `render`, `light` or `agent`). */
  pool: JobPoolKind;
  /** Slots this pool may run at once. */
  slots: number;
}

/** The disk section: free bytes against the reserve every write must stay above. */
export interface HealthDiskReport {
  /** Headroom above the reserve, at or under it, or unmeasured. */
  status: HealthDiskStatus;
  /** Free bytes on the media filesystem, when measured. */
  freeBytes?: number;
  /** Bytes that must always stay free (`disk_reserve_gb`), when known. */
  reserveBytes?: number;
}

/** The agents section: how many configured adapters could start a job now. */
export interface HealthAgentsReport {
  /** At least one adapter available, none available, or none configured. */
  status: HealthAgentsStatus;
  /** Configured adapters that answered available. */
  available: number;
  /** Configured adapters in total. */
  configured: number;
}

/** The backup section: when the newest completed backup finished. */
export interface HealthBackupReport {
  /** Fresh, missing, too old, or external (unverified here). */
  status: HealthBackupStatus;
  /** ISO time of the newest dump, or null when none exists. */
  lastBackupAt: string | null;
}

/** The full `GET /api/health` result. */
export interface HealthReport {
  /**
   * Overall word: `ok` only when the database and disk sections are
   * `ok` and the backup section is `ok` or `unverified` (externally
   * managed backups, whose freshness this host cannot judge; the
   * section still says so out loud). Agents stay out of the overall
   * word because manual stations (P9.09) keep the factory running
   * with no adapter at all; their section still shows the outage.
   */
  status: 'ok' | 'degraded';
  /** Database reachability and pool size. */
  database: HealthDatabaseReport;
  /** Configured slots per pool, sorted by pool name. */
  pools: HealthPoolReport[];
  /** Free disk against the reserve. */
  disk: HealthDiskReport;
  /** Agent adapter availability. */
  agents: HealthAgentsReport;
  /** Newest nightly backup. */
  lastBackup: HealthBackupReport;
}

/** What one database probe answers: reachability and the process pool size. */
export interface HealthDatabaseProbe {
  /** Reachable or not; an unwired database is the absent probe, not a probe. */
  status: 'ok' | 'down';
  /** Pool size for this process (`database.pool_size`). */
  poolSize?: number;
}

/** What the disk probe answers, in bytes. */
export interface HealthDiskProbe {
  /** Free bytes on the media filesystem right now. */
  freeBytes: number;
  /** Bytes that must always stay free (the disk reserve). */
  reserveBytes: number;
}

/** What the agents probe answers: available adapters of the configured ones. */
export interface HealthAgentsProbe {
  /** Configured adapters that could start a job right now. */
  available: number;
  /** Configured adapters in total; zero means agents are not configured. */
  configured: number;
}

/**
 * The probes {@link collectHealthReport} reads. Every field is optional:
 * an absent probe means that section is not wired into this process
 * (the dev server wires none), which the report says out loud instead
 * of pretending the section is healthy.
 */
export interface HealthProbes {
  /**
   * Database reachability probe; the production server wiring supplies
   * it. The signal aborts when the probe time bound expires, so a probe
   * doing cancellable work can stop instead of running on.
   */
  database?: (signal: AbortSignal) => Promise<HealthDatabaseProbe>;
  /** Pool slot probe; slots come from `factory.yaml` pools through the scheduler. */
  pools?: (signal: AbortSignal) => Promise<readonly HealthPoolReport[]>;
  /** Disk probe; production reads the media filesystem with the reserve applied. */
  disk?: (signal: AbortSignal) => Promise<HealthDiskProbe>;
  /** Agent availability probe; counts adapters, never account secrets. */
  agents?: (signal: AbortSignal) => Promise<HealthAgentsProbe>;
  /** Newest backup time probe; production reads the backup directory. */
  lastBackup?: (signal: AbortSignal) => Promise<string | null>;
}

/**
 * Runs one probe under the probe time bound: the probe receives an
 * `AbortSignal` that fires when the bound expires, and a probe still
 * pending then loses the race exactly like a probe that threw, so only
 * its own section degrades. A probe settling late is harmless: the
 * race already settled, and its rejection stays handled by the race.
 *
 * @param probe - The probe to run.
 * @param timeoutMs - The time bound in milliseconds.
 * @returns The probe answer.
 * @throws Whatever the probe throws, or an error when the bound expires.
 */
async function callProbe<T>(
  probe: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      probe(controller.signal),
      new Promise<never>((_resolvePromise, rejectPromise) => {
        timer = setTimeout(() => {
          controller.abort();
          rejectPromise(new Error('health probe timed out'));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/**
 * Shares one probe across concurrent callers and reuses its answer
 * (success or failure) for a short window: the database probe during
 * an outage is exactly the work that must not multiply per public
 * health request, because each fresh checkout queues behind a pool
 * that cannot answer and the HTTP response finishing does not cancel
 * the queued work. With sharing, at most one probe runs at a time
 * and a settled answer (including a failure) is reused for
 * `ttlMs`, so a request burst costs one probe. The per-call abort
 * signal is deliberately not forwarded: the shared work belongs to
 * every caller, and abandoning it for one caller would defeat the
 * bound; {@link callProbe} still times each caller out honestly.
 *
 * The shared work itself also gets a timeout (`timeoutMs`, default
 * {@link HEALTH_PROBE_TIMEOUT_MS}): a probe that hangs after its pool
 * checkout or database query starts would otherwise keep `inFlight`
 * pending forever and leave every later request stuck on it. On the
 * timeout the private signal aborts, the rejection is cached for
 * `ttlMs`, and the next call starts fresh work.
 *
 * @param probe - The probe to share.
 * @param options - Reuse window, shared timeout and an injectable clock (tests).
 * @returns A probe with the same signature, safe to call per request.
 */
export function shareProbe<T>(
  probe: (signal: AbortSignal) => Promise<T>,
  options: { ttlMs?: number; timeoutMs?: number; now?: () => number } = {},
): (signal: AbortSignal) => Promise<T> {
  const ttlMs = options.ttlMs ?? HEALTH_PROBE_CACHE_MS;
  const timeoutMs = options.timeoutMs ?? HEALTH_PROBE_TIMEOUT_MS;
  const now = options.now ?? ((): number => Date.now());
  let inFlight: Promise<T> | undefined;
  let cached: { settledAtMs: number; promise: Promise<T> } | undefined;
  // The returned probe takes no signal: a caller's abort signal is
  // deliberately not forwarded to the shared work (see above).
  return (): Promise<T> => {
    const currentMs = now();
    if (cached !== undefined && currentMs - cached.settledAtMs < ttlMs) {
      return cached.promise;
    }
    if (inFlight !== undefined) {
      return inFlight;
    }
    // One private controller: the shared work is never aborted by a
    // single caller's timeout, only by this shared bound.
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bounded = new Promise<T>((resolvePromise, rejectPromise) => {
      timer = setTimeout(() => {
        controller.abort();
        rejectPromise(new Error('health probe timed out'));
      }, timeoutMs);
      probe(controller.signal).then(resolvePromise, rejectPromise);
    }).finally(() => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    });
    inFlight = bounded.then(
      (value) => {
        cached = { settledAtMs: now(), promise: Promise.resolve(value) };
        inFlight = undefined;
        return value;
      },
      (error: unknown) => {
        const cachedError = error instanceof Error ? error : new Error(String(error));
        cached = { settledAtMs: now(), promise: Promise.reject(cachedError) };
        // The cached rejection is handed to later callers inside
        // their own race; keep Node from calling it unhandled in
        // the window before the next caller arrives.
        cached.promise.catch(() => undefined);
        inFlight = undefined;
        throw error;
      },
    );
    return inFlight;
  };
}

/**
 * Collects one health report from its probes. A probe that throws (or
 * runs past its time bound) is reported in its own section (database
 * `down`, disk `unknown`, agents `degraded`, backup `missing`, pools
 * empty) and never escapes: the health route must answer while the
 * database is down. Probes run in parallel, each under its own bound,
 * so one slow section cannot delay the others.
 *
 * @param probes - The wired probes; unwired sections read honestly.
 * @param now - Clock for backup staleness; injectable in tests.
 * @param options - Probe time bound override (tests).
 * @returns The report the health route returns verbatim.
 */
export async function collectHealthReport(
  probes: HealthProbes,
  now: Date = new Date(),
  options: HealthReportOptions = {},
): Promise<HealthReport> {
  const timeoutMs = options.probeTimeoutMs ?? HEALTH_PROBE_TIMEOUT_MS;
  const [database, pools, disk, agents, lastBackup] = await Promise.all([
    readDatabaseSection(probes.database, timeoutMs),
    readPoolSection(probes.pools, timeoutMs),
    readDiskSection(probes.disk, timeoutMs),
    readAgentsSection(probes.agents, timeoutMs),
    readBackupSection(probes.lastBackup, now, timeoutMs, options.backupMode),
  ]);

  // Agents are deliberately absent here: with every ladder exhausted the
  // factory still drafts and renders, so the server is not degraded.
  // An unverified (external) backup also stays out: this host cannot
  // judge it, and degrading forever would hide real outages.
  const overallStatus =
    database.status === 'ok' &&
    disk.status === 'ok' &&
    (lastBackup.status === 'ok' || lastBackup.status === 'unverified')
      ? 'ok'
      : 'degraded';

  return { status: overallStatus, database, pools, disk, agents, lastBackup };
}

/**
 * Builds the backup probe for one backup directory. The completed
 * backup record (`backup-complete.json`, written by
 * `deploy/backup.sh` only after the dump, the matching media
 * inventory and the accounts copy all succeeded) is the freshness
 * authority when present, so a run that died after renaming a dump
 * but before finishing the inventory cannot look fresh. A directory
 * with the `backup-incomplete` marker (a new-contract run in progress
 * or died before its record) also answers null, never the legacy
 * fallback. Only directories from before the record contract existed
 * fall back to the newest `db-<stamp>.dump` by modification time. A
 * missing or unreadable directory answers null (no backup yet) rather
 * than throwing, matching the never-throws rule of the report.
 *
 * @param directory - The backup directory (`backup.dir` in factory.yaml).
 * @returns A probe resolving to the newest completed backup time in ISO, or null.
 */
export function backupDirectoryProbe(directory: string): () => Promise<string | null> {
  return async () => {
    try {
      const recordText = await readFile(join(directory, 'backup-complete.json'), 'utf8');
      const record = JSON.parse(recordText) as { finishedAt?: unknown };
      return typeof record.finishedAt === 'string' && Number.isFinite(Date.parse(record.finishedAt))
        ? new Date(record.finishedAt).toISOString()
        : null;
    } catch (error) {
      // A present-but-corrupt record means no backup ever completed
      // under the record contract; only a genuinely absent record
      // (ENOENT) falls through to the legacy dump scan.
      if ((error as { code?: unknown }).code !== 'ENOENT') {
        return null;
      }
    }
    try {
      await access(join(directory, 'backup-incomplete'));
      return null;
    } catch {
      // No in-progress marker: the directory may predate completion records.
    }
    let fileNames: string[];
    try {
      fileNames = await readdir(directory);
    } catch {
      return null;
    }
    const dumpNames = fileNames.filter((fileName) => /^db-\d{8}T\d{6}Z\.dump$/u.test(fileName));
    let newestMs: number | undefined;
    for (const dumpName of dumpNames) {
      try {
        const stats = await stat(join(directory, dumpName));
        if (newestMs === undefined || stats.mtimeMs > newestMs) {
          newestMs = stats.mtimeMs;
        }
      } catch {
        // A dump deleted mid-scan is simply not the newest backup.
      }
    }
    return newestMs === undefined ? null : new Date(newestMs).toISOString();
  };
}

/** Reads the database section; a failed probe is a down database, an absent one unwired. */
async function readDatabaseSection(
  probe: HealthProbes['database'],
  timeoutMs: number,
): Promise<HealthDatabaseReport> {
  if (probe === undefined) {
    return { status: 'not-configured' };
  }
  try {
    const answer = await callProbe(probe, timeoutMs);
    return answer.poolSize === undefined
      ? { status: answer.status }
      : { status: answer.status, poolSize: answer.poolSize };
  } catch {
    return { status: 'down' };
  }
}

/** Reads the pool section, dropping impossible slot counts and sorting by pool name for a stable answer. */
async function readPoolSection(
  probe: HealthProbes['pools'],
  timeoutMs: number,
): Promise<HealthPoolReport[]> {
  if (probe === undefined) {
    return [];
  }
  try {
    const pools = await callProbe(probe, timeoutMs);
    return pools
      .filter((poolReport) => Number.isInteger(poolReport.slots) && poolReport.slots > 0)
      .map((poolReport) => ({ pool: poolReport.pool, slots: poolReport.slots }))
      .sort((first, second) => first.pool.localeCompare(second.pool));
  } catch {
    return [];
  }
}

/** Reads the disk section; at the reserve line there is no headroom left to write into, so the word is low. */
async function readDiskSection(
  probe: HealthProbes['disk'],
  timeoutMs: number,
): Promise<HealthDiskReport> {
  if (probe === undefined) {
    return { status: 'unknown' };
  }
  try {
    const answer = await callProbe(probe, timeoutMs);
    return {
      status: answer.freeBytes > answer.reserveBytes ? 'ok' : 'low',
      freeBytes: answer.freeBytes,
      reserveBytes: answer.reserveBytes,
    };
  } catch {
    return { status: 'unknown' };
  }
}

/** Reads the agents section; a failed probe degrades the section with zero counts rather than hiding it. */
async function readAgentsSection(
  probe: HealthProbes['agents'],
  timeoutMs: number,
): Promise<HealthAgentsReport> {
  if (probe === undefined) {
    return { status: 'not-configured', available: 0, configured: 0 };
  }
  try {
    const answer = await callProbe(probe, timeoutMs);
    if (answer.configured <= 0) {
      return { status: 'not-configured', available: 0, configured: 0 };
    }
    return {
      status: answer.available > 0 ? 'ok' : 'degraded',
      available: answer.available,
      configured: answer.configured,
    };
  } catch {
    return { status: 'degraded', available: 0, configured: 0 };
  }
}

/**
 * Reads the backup section; an unparseable time counts as missing
 * because health must never call a corrupt record fresh. External
 * backups (the database instance's own) never produce local dumps,
 * so their freshness is unverified here by construction, never
 * missing or stale.
 */
async function readBackupSection(
  probe: HealthProbes['lastBackup'],
  now: Date,
  timeoutMs: number,
  backupMode: HealthBackupMode | undefined,
): Promise<HealthBackupReport> {
  if (backupMode === 'external') {
    return { status: 'unverified', lastBackupAt: null };
  }
  if (probe === undefined) {
    return { status: 'missing', lastBackupAt: null };
  }
  let lastBackupAt: string | null;
  try {
    lastBackupAt = await callProbe(probe, timeoutMs);
  } catch {
    return { status: 'missing', lastBackupAt: null };
  }
  if (lastBackupAt === null) {
    return { status: 'missing', lastBackupAt: null };
  }
  const lastBackupMs = Date.parse(lastBackupAt);
  if (!Number.isFinite(lastBackupMs)) {
    return { status: 'missing', lastBackupAt: null };
  }
  const normalizedLastBackupAt = new Date(lastBackupMs).toISOString();
  const ageMs = now.getTime() - lastBackupMs;
  return {
    status: ageMs <= HEALTH_BACKUP_STALE_MS ? 'ok' : 'stale',
    lastBackupAt: normalizedLastBackupAt,
  };
}
