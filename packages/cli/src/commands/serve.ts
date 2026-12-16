import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { finding } from '@cutroom/core';
import { createDatabase } from '@cutroom/db';
import type { DatabaseConnection } from '@cutroom/db';
import { loadYaml } from '@cutroom/schema';
import {
  FileAccountStore,
  HEALTH_PROBE_TIMEOUT_MS,
  backupDirectoryProbe,
  createServerApp,
} from '@cutroom/server';
import type { HealthPoolReport, JobPoolKind, ServerApp } from '@cutroom/server';

import { EXIT_CODES } from '../commands.js';
import type { CommandContext, CommandOutcome } from '../render.js';
import { accountsFileFor } from './user.js';

/** Environment variable for the dev listen port. Default 4310. */
export const SERVE_PORT_ENV = 'CUTROOM_SERVE_PORT';

/** Environment variable for the dev listen host. Default loopback. */
export const SERVE_HOST_ENV = 'CUTROOM_SERVE_HOST';

/** Arguments of {@link serveCommand} as commander parsed them. */
export interface ServeArgs {
  /** `--dev`: file account store, no factory config needed. */
  dev?: boolean;
  /** `--config <file>`: factory.yaml for production serving. */
  config?: string;
}

/** Resolved listen address for the dev server. */
export interface ServeAddress {
  /** Interface to bind; loopback unless configured otherwise. */
  host: string;
  /** Port to bind; 0 asks the OS for a free port but is not used here. */
  port: number;
}

/** Bytes in one gigabyte, as `disk_reserve_gb` counts it (decimal). */
const BYTES_PER_GB = 1_000_000_000;

/** Backup directory used when factory.yaml sets no `backup.dir`. */
const DEFAULT_BACKUP_DIR = '/srv/cutroom/backups';

/** The pool names `factory.yaml` may size, in health-report order. */
const POOL_KINDS: readonly JobPoolKind[] = ['heavy', 'render', 'light', 'agent'];

/** The production settings `serve --config` reads from factory.yaml. */
interface FactoryServeConfig {
  /** Env var name carrying the database connection string (never its value). */
  databaseUrlEnv: string;
  /** Process pool size (`database.pool_size`). */
  poolSize: number;
  /** Media root (`media_root`). */
  mediaRoot: string;
  /** Disk reserve in bytes (`disk_reserve_gb` converted). */
  diskReserveBytes: number;
  /** Nightly backup directory (`backup.dir`). */
  backupDir: string;
  /** Who produces the database backup (`backup.mode`); health reads it. */
  backupMode: 'pg_dump' | 'external';
  /** Configured pool slots from the `pools` block. */
  pools: HealthPoolReport[];
}

/** A production app plus the database pool its shutdown must destroy. */
interface ProductionApp {
  /** The built server app. */
  app: ServerApp;
  /** The database pool behind the health probe. */
  database: DatabaseConnection;
}

/**
 * Resolves the listen address from the environment: the frozen
 * `serve` flags carry no host or port (section 7), so dev overrides
 * ride dedicated environment names instead of new flags.
 *
 * @param context - Run context carrying the environment.
 * @returns The host and port to bind.
 */
export function serveAddressFor(context: CommandContext): ServeAddress {
  const rawPort = context.env[SERVE_PORT_ENV];
  const parsedPort = rawPort === undefined ? Number.NaN : Number(rawPort);
  const port =
    Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : 4310;
  const host = context.env[SERVE_HOST_ENV] ?? '127.0.0.1';
  return { host: host === '' ? '127.0.0.1' : host, port };
}

/** Narrows an unknown YAML value to a plain record, or undefined. */
function recordAt(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Reads one non-empty string key from a record, or undefined. */
function stringAt(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * Reads the production settings out of parsed factory.yaml data. Only
 * the keys production serving needs are read; every other section
 * keeps its own reader. A wrong-shaped value is an error string naming
 * the key, never a silent default, so a typo cannot start the shipped
 * service against the wrong database or media root.
 *
 * @param data - The parsed factory.yaml document.
 * @returns The resolved settings, or the error message to report.
 */
function parseFactoryServeConfig(data: unknown): FactoryServeConfig | string {
  const root = recordAt(data);
  if (root === undefined) {
    return 'Factory config must be a YAML mapping.';
  }
  const database = recordAt(root.database);
  const databaseUrlEnv = database === undefined ? undefined : stringAt(database, 'url_env');
  if (databaseUrlEnv === undefined) {
    return 'Factory config must set database.url_env to the name of the environment variable carrying the database connection string.';
  }
  let poolSize = 8;
  const rawPoolSize = database?.pool_size;
  if (rawPoolSize !== undefined) {
    if (typeof rawPoolSize !== 'number' || !Number.isInteger(rawPoolSize) || rawPoolSize < 1) {
      return 'Factory config database.pool_size must be a positive whole number.';
    }
    poolSize = rawPoolSize;
  }
  const mediaRoot = stringAt(root, 'media_root');
  if (mediaRoot === undefined) {
    return 'Factory config must set media_root.';
  }
  let diskReserveBytes = 0;
  const rawReserveGb = root.disk_reserve_gb;
  if (rawReserveGb !== undefined) {
    if (typeof rawReserveGb !== 'number' || !Number.isFinite(rawReserveGb) || rawReserveGb < 0) {
      return 'Factory config disk_reserve_gb must be a non-negative number.';
    }
    diskReserveBytes = rawReserveGb * BYTES_PER_GB;
  }
  let backupDir = DEFAULT_BACKUP_DIR;
  let backupMode: 'pg_dump' | 'external' = 'pg_dump';
  const backup = recordAt(root.backup);
  if (backup?.dir !== undefined) {
    const configuredDir = stringAt(backup, 'dir');
    if (configuredDir === undefined) {
      return 'Factory config backup.dir must be a non-empty string.';
    }
    backupDir = configuredDir;
  }
  if (backup?.mode !== undefined) {
    const configuredMode = stringAt(backup, 'mode');
    if (configuredMode !== 'pg_dump' && configuredMode !== 'external') {
      return 'Factory config backup.mode must be pg_dump or external.';
    }
    backupMode = configuredMode;
  }
  const pools: HealthPoolReport[] = [];
  const poolsRecord = recordAt(root.pools);
  if (poolsRecord !== undefined) {
    for (const pool of POOL_KINDS) {
      const poolRecord = recordAt(poolsRecord[pool]);
      if (poolRecord === undefined) {
        continue;
      }
      const slots = poolRecord.slots;
      if (typeof slots !== 'number' || !Number.isInteger(slots) || slots < 1) {
        return `Factory config pools.${pool}.slots must be a positive whole number.`;
      }
      pools.push({ pool, slots });
    }
  }
  return { databaseUrlEnv, poolSize, mediaRoot, diskReserveBytes, backupDir, backupMode, pools };
}

/** Builds the refusal outcome for a production configuration problem. */
function configOutcome(message: string, hint: string): CommandOutcome {
  return {
    command: 'serve',
    findings: [finding('CR-E9505', { message, hint })],
  };
}

/**
 * Builds the production server app from one factory.yaml: the database
 * pool behind the health probe, the configured pool slots, the media
 * root with its disk reserve, and the backup directory probe. The
 * connection string is read from the environment variable named by
 * `database.url_env`; only the name ever reaches a message.
 *
 * @param configPath - The `--config` value as given.
 * @param context - Run context (environment, cwd).
 * @returns The app and its pool, or the refusal outcome.
 */
async function buildProductionApp(
  configPath: string,
  context: CommandContext,
): Promise<ProductionApp | CommandOutcome> {
  const resolvedPath = resolve(context.cwd, configPath);
  let configText: string;
  try {
    configText = await readFile(resolvedPath, 'utf8');
  } catch {
    return configOutcome(
      `Could not read factory config at ${resolvedPath}.`,
      'Pass an existing factory.yaml with --config (copy deploy/factory.example.yaml and fill it in).',
    );
  }
  const loaded = loadYaml(configText, {
    file: resolvedPath,
    env: {},
    envAllowedKeyPaths: [],
  });
  if (loaded.findings.length > 0 || loaded.data === undefined) {
    return configOutcome(
      `Factory config at ${resolvedPath} is not valid YAML.`,
      'Fix the YAML syntax in the factory config, then restart cutroom serve.',
    );
  }
  const parsed = parseFactoryServeConfig(loaded.data);
  if (typeof parsed === 'string') {
    return configOutcome(
      parsed,
      'Fix the named value in the factory config, then restart cutroom serve.',
    );
  }
  const connectionString = context.env[parsed.databaseUrlEnv];
  if (connectionString === undefined || connectionString === '') {
    return configOutcome(
      `Environment variable ${parsed.databaseUrlEnv} is not set.`,
      `Add ${parsed.databaseUrlEnv} by name to the service environment (/etc/cutroom/env); the value is never printed.`,
    );
  }
  // Bound the health query itself (not only pool checkout) at the
  // health probe deadline, so a wedged server cannot keep the shared
  // probe pending after checkout (fix round).
  const database = createDatabase(connectionString, {
    poolSize: parsed.poolSize,
    queryTimeoutMillis: HEALTH_PROBE_TIMEOUT_MS,
  });
  const app = createServerApp({
    store: new FileAccountStore(accountsFileFor(context)),
    mediaRoot: parsed.mediaRoot,
    diskReserveBytes: parsed.diskReserveBytes,
    backupMode: parsed.backupMode,
    healthProvider: {
      database: async () => {
        // One literal round-trip proves the pool can reach PostgreSQL;
        // a dead host rejects here and the health section reads down.
        await database.selectNoFrom((eb) => eb.lit(1).as('one')).execute();
        return { status: 'ok', poolSize: parsed.poolSize };
      },
      pools: () => Promise.resolve(parsed.pools),
      lastBackup: backupDirectoryProbe(parsed.backupDir),
    },
  });
  return { app, database };
}

/**
 * `cutroom serve [--config <file>] [--dev]`: runs the factory HTTP
 * API (`@cutroom/server`) until interrupted.
 *
 * `--dev` serves with the file account store shared with
 * `cutroom user`, so `GET /api/health` answers with no database.
 * Without `--dev`, `--config <file>` builds the production app from
 * factory.yaml: the database pool, pool slots, media disk reserve and
 * backup directory all feed `GET /api/health`, so the shipped
 * `cutroom-serve.service` can report a real `ok`. Interrupt (SIGINT or
 * SIGTERM through the run signal) closes the server and reports the
 * frozen interrupted exit code 130.
 *
 * @param args - `--dev` and `--config` switches.
 * @param context - Run context (environment, workspace, signal).
 * @returns The outcome after shutdown, or the refusal finding.
 */
export async function serveCommand(
  args: ServeArgs,
  context: CommandContext,
): Promise<CommandOutcome> {
  const isDev = args.dev === true;
  let app: ServerApp;
  let database: DatabaseConnection | undefined;
  if (isDev) {
    app = createServerApp({ store: new FileAccountStore(accountsFileFor(context)) });
  } else if (args.config === undefined) {
    return {
      command: 'serve',
      findings: [
        finding('CR-E9505', {
          message: 'Serving without a database is not wired yet.',
          hint: 'Run cutroom serve --dev for the file-store dev server, or serve --config <factory.yaml> for production.',
        }),
      ],
    };
  } else {
    const built = await buildProductionApp(args.config, context);
    if (!('app' in built)) {
      return built;
    }
    app = built.app;
    database = built.database;
  }
  const { host, port } = serveAddressFor(context);
  try {
    await app.listen({ host, port });
  } catch (error) {
    await app.close().catch(() => undefined);
    if (database !== undefined) {
      await database.destroy().catch(() => undefined);
    }
    return {
      command: 'serve',
      findings: [
        finding('CR-E9505', {
          message: `Could not listen on ${host}:${String(port)}: ${error instanceof Error ? error.message : String(error)}`,
          hint: `Pick a free port with ${SERVE_PORT_ENV}, or stop the process using it.`,
        }),
      ],
    };
  }
  context.writeErr?.(
    `cutroom serve: listening on http://${host}:${String(port)}${isDev ? ' (dev)' : ''}\n`,
  );
  const signal = context.signal;
  if (signal !== undefined) {
    // Park until the host interrupts (Ctrl-C aborts this signal in
    // main.ts); a signal that is already aborted closes at once.
    await new Promise<void>((resolvePromise) => {
      if (signal.aborted) {
        resolvePromise();
        return;
      }
      signal.addEventListener(
        'abort',
        () => {
          resolvePromise();
        },
        { once: true },
      );
    });
  }
  await app.close();
  if (database !== undefined) {
    await database.destroy().catch(() => undefined);
  }
  return {
    command: 'serve',
    result: { host, port, dev: isDev, stopped: true },
    findings: [],
    humanLines: [`cutroom serve: stopped (http://${host}:${String(port)})`],
    exitCode: EXIT_CODES.interrupted,
  };
}
