import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';

import { CutwrightError, finding } from '@cutwright/core';
import { createDatabase } from '@cutwright/db';
import type { DatabaseConnection } from '@cutwright/db';
import { loadYaml } from '@cutwright/schema';
import {
  FileAccountStore,
  HEALTH_PROBE_TIMEOUT_MS,
  backupDirectoryProbe,
  createLocalServerApp,
  createServerApp,
  parsePressureThresholds,
} from '@cutwright/server';
import type { HealthPoolReport, JobPoolKind, ServerApp } from '@cutwright/server';

import { EXIT_CODES } from '../commands.js';
import type { CommandContext, CommandOutcome } from '../render.js';
import { accountsFileFor } from './user.js';

/** Environment variable for the dev listen port. Default 4310. */
export const SERVE_PORT_ENV = 'CUTWRIGHT_SERVE_PORT';

/** Environment variable for the dev listen host. Default loopback. */
export const SERVE_HOST_ENV = 'CUTWRIGHT_SERVE_HOST';

/** Arguments of {@link serveCommand} as commander parsed them. */
export interface ServeArgs {
  /** `--dev`: file account store, no factory config needed. */
  dev?: boolean;
  /** `--local`: single operator, no login, files under `.cutwright/local/`. */
  local?: boolean;
  /** `--server`: force server mode with PostgreSQL and login. */
  server?: boolean;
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
const DEFAULT_BACKUP_DIR = '/srv/cutwright/backups';

/** The pool names `factory.yaml` may size, in health-report order. */
const POOL_KINDS: readonly JobPoolKind[] = ['heavy', 'render', 'light', 'agent'];

/** Default factory config file looked up in the working folder by serve. */
const DEFAULT_FACTORY_CONFIG = 'factory.yaml';

/** Environment names that mark a PostgreSQL server deployment. */
const POSTGRES_ENV_NAMES = ['CUTWRIGHT_DATABASE_URL', 'DATABASE_URL'] as const;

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

/** Validates one positive numeric key, returning an error sentence or undefined. */
function positiveNumberAt(
  record: Record<string, unknown>,
  key: string,
  keyPath: string,
): string | undefined {
  const value = record[key];
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return `Factory config ${keyPath}.${key} must be a positive number.`;
  }
  return undefined;
}

/**
 * Validates the optional `slice` block. `deploy/install.sh` renders the
 * systemd slice from it; serving rejects a malformed block early so a
 * typo fails at startup instead of at the next install.
 *
 * @param value - Parsed `slice` value.
 * @returns An error sentence, or undefined when valid.
 */
function validateSliceConfig(value: unknown): string | undefined {
  const slice = recordAt(value);
  if (slice === undefined) {
    return 'Factory config slice must be a mapping.';
  }
  const day = recordAt(slice.day);
  if (day === undefined) {
    return 'Factory config slice.day must be a mapping.';
  }
  for (const key of ['cpu', 'memory_gb'] as const) {
    const error = positiveNumberAt(day, key, 'slice.day');
    if (error !== undefined) {
      return error;
    }
  }
  if (slice.night !== undefined && slice.night !== null) {
    const night = recordAt(slice.night);
    if (night === undefined) {
      return 'Factory config slice.night must be a mapping or null.';
    }
    for (const key of ['cpu', 'memory_gb'] as const) {
      const error = positiveNumberAt(night, key, 'slice.night');
      if (error !== undefined) {
        return error;
      }
    }
    for (const key of ['from', 'to'] as const) {
      if (stringAt(night, key) === undefined) {
        return `Factory config slice.night.${key} must be a HH:MM string.`;
      }
    }
  }
  return undefined;
}

/**
 * Validates the optional factory sections that are not consumed by the
 * HTTP app itself: version, instance, database.listen, slice, pressure,
 * export and backup retention. Every advertised key in
 * deploy/factory.example.yaml is checked here so the production serve
 * path fails loudly on a malformed value instead of ignoring it.
 *
 * @param root - Parsed factory.yaml root mapping.
 * @param database - Parsed database block, already known to be a mapping
 *   with a valid `url_env`.
 * @param backup - Parsed backup block, or undefined when absent.
 * @returns An error sentence, or undefined when all optional keys are valid.
 */
function validateOptionalFactorySections(
  root: Record<string, unknown>,
  database: Record<string, unknown> | undefined,
  backup: Record<string, unknown> | undefined,
): string | undefined {
  if (root.version !== undefined && root.version !== 1) {
    return 'Factory config version must be 1.';
  }
  if (root.instance !== undefined) {
    const instance = recordAt(root.instance);
    if (instance === undefined) {
      return 'Factory config instance must be a mapping.';
    }
    for (const key of ['name', 'language', 'theme'] as const) {
      if (stringAt(instance, key) === undefined) {
        return `Factory config instance.${key} must be a non-empty string.`;
      }
    }
  }
  if (database?.listen !== undefined) {
    const listen = stringAt(database, 'listen');
    if (listen !== 'direct' && listen !== 'pooled') {
      return 'Factory config database.listen must be direct or pooled.';
    }
  }
  if (root.slice !== undefined) {
    const error = validateSliceConfig(root.slice);
    if (error !== undefined) {
      return error;
    }
  }
  if (root.pressure !== undefined) {
    try {
      parsePressureThresholds(root.pressure);
    } catch (error) {
      if (error instanceof CutwrightError) {
        return error.finding.message;
      }
      throw error;
    }
  }
  if (root.export !== undefined) {
    const exportBlock = recordAt(root.export);
    if (exportBlock === undefined) {
      return 'Factory config export must be a mapping.';
    }
    if (stringAt(exportBlock, 'dir') === undefined) {
      return 'Factory config export.dir must be a non-empty string.';
    }
    const gitMirror = exportBlock.git_mirror;
    if (
      gitMirror !== undefined &&
      gitMirror !== null &&
      stringAt(exportBlock, 'git_mirror') === undefined
    ) {
      return 'Factory config export.git_mirror must be a non-empty string or null.';
    }
  }
  if (backup?.retention_days !== undefined) {
    const retentionDays = backup.retention_days;
    if (
      typeof retentionDays !== 'number' ||
      !Number.isInteger(retentionDays) ||
      retentionDays < 1
    ) {
      return 'Factory config backup.retention_days must be a positive whole number.';
    }
  }
  return undefined;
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
  const optionalError = validateOptionalFactorySections(root, database, recordAt(root.backup));
  if (optionalError !== undefined) {
    return optionalError;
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
      'Fix the YAML syntax in the factory config, then restart cutwright serve.',
    );
  }
  const parsed = parseFactoryServeConfig(loaded.data);
  if (typeof parsed === 'string') {
    return configOutcome(
      parsed,
      'Fix the named value in the factory config, then restart cutwright serve.',
    );
  }
  const connectionString = context.env[parsed.databaseUrlEnv];
  if (connectionString === undefined || connectionString === '') {
    return configOutcome(
      `Environment variable ${parsed.databaseUrlEnv} is not set.`,
      `Add ${parsed.databaseUrlEnv} by name to the service environment (/etc/cutwright/env); the value is never printed.`,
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
 * Resolves the workspace root local mode keeps its `.cutwright/local/`
 * state folder inside: `--workspace` when given, else the working folder.
 *
 * @param context - Run context (cwd and optional workspace).
 * @returns The absolute workspace root.
 */
function localWorkspaceRoot(context: CommandContext): string {
  const root =
    context.workspaceDir === undefined ? context.cwd : resolve(context.cwd, context.workspaceDir);
  return resolve(root);
}

/**
 * Whether a filesystem path exists (primary factory config discovery).
 *
 * @param path - Absolute path to test.
 * @returns True when the path can be stat'ed.
 */
async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the environment names a PostgreSQL server deployment, by env
 * var presence only (never reads or prints a value).
 *
 * @param env - Process environment.
 * @returns True when a database URL variable has a non-empty value.
 */
function postgresConfigured(env: Readonly<Record<string, string | undefined>>): boolean {
  return POSTGRES_ENV_NAMES.some((name) => {
    const value = env[name];
    return typeof value === 'string' && value.trim() !== '';
  });
}

/** One resolved serve mode and its factory config path. */
interface ResolvedServeMode {
  /** Chosen mode. */
  mode: 'dev' | 'local' | 'server';
  /** Factory config path for server mode. */
  configPath?: string;
}

/**
 * Chooses the serve mode from explicit flags and fresh-install defaults:
 * `--dev` keeps the dev file account store; `--local` and the fresh
 * default run local mode (no PostgreSQL, no login, files under
 * `.cutwright/local/`); `--config <factory.yaml>`, `--server`, a local
 * `factory.yaml`, or a configured PostgreSQL URL select server mode.
 *
 * @param args - Serve switches.
 * @param context - Run context (cwd and environment).
 * @returns The chosen mode, or a refusal outcome for conflicting flags.
 */
async function resolveServeMode(
  args: ServeArgs,
  context: CommandContext,
): Promise<ResolvedServeMode | CommandOutcome> {
  const wantsDev = args.dev === true;
  const wantsLocal = args.local === true;
  const wantsServer = args.server === true;
  const hasConfig = args.config !== undefined;
  const chosen = [wantsDev, wantsLocal, wantsServer || hasConfig].filter(Boolean).length;
  if (chosen > 1) {
    return {
      command: 'serve',
      findings: [
        finding('CR-E9505', {
          message: 'Choose one serve mode: --dev, --local, --server or --config <factory.yaml>.',
          hint: 'Pass exactly one of those flags; --config selects server mode with factory.yaml.',
        }),
      ],
    };
  }
  if (wantsDev) {
    return { mode: 'dev' };
  }
  if (wantsLocal) {
    return { mode: 'local' };
  }
  if (hasConfig) {
    return { mode: 'server', configPath: args.config ?? DEFAULT_FACTORY_CONFIG };
  }
  const defaultConfig = resolve(context.cwd, DEFAULT_FACTORY_CONFIG);
  if (wantsServer) {
    return { mode: 'server', configPath: DEFAULT_FACTORY_CONFIG };
  }
  if ((await pathExists(defaultConfig)) || postgresConfigured(context.env)) {
    return { mode: 'server', configPath: DEFAULT_FACTORY_CONFIG };
  }
  return { mode: 'local' };
}

/**
 * `cutwright serve [--local|--server] [--config <file>] [--dev]`: runs the
 * factory HTTP API (`@cutwright/server`) until interrupted.
 *
 * Fresh installs default to local mode (D-53): `--local` or no server
 * configuration serves one operator with no login and no PostgreSQL,
 * storing state under `<workspace>/.cutwright/local/`, while serving the
 * same routes and stations (the CLI keeps the local GPU and machine
 * lock path). `--dev` keeps the dev file account store shared with
 * `cutwright user`. Server mode runs when `--config <factory.yaml>` is
 * passed, when a factory.yaml or PostgreSQL URL is configured, or when
 * `--server` is passed; it builds the production app from factory.yaml:
 * the database pool, pool slots, media disk reserve and backup
 * directory all feed `GET /api/health`, so the shipped
 * `cutwright-serve.service` can report a real `ok`. Interrupt (SIGINT or
 * SIGTERM through the run signal) closes the server and reports the
 * frozen interrupted exit code 130.
 *
 * @param args - `--dev`, `--local`, `--server` and `--config` switches.
 * @param context - Run context (environment, workspace, signal).
 * @returns The outcome after shutdown, or the refusal finding.
 */
export async function serveCommand(
  args: ServeArgs,
  context: CommandContext,
): Promise<CommandOutcome> {
  const resolved = await resolveServeMode(args, context);
  if (!('mode' in resolved)) {
    return resolved;
  }
  const isDev = resolved.mode === 'dev';
  const isLocal = resolved.mode === 'local';
  let app: ServerApp;
  let database: DatabaseConnection | undefined;
  if (isDev) {
    app = createServerApp({ store: new FileAccountStore(accountsFileFor(context)) });
  } else if (isLocal) {
    app = createLocalServerApp({ workspaceDir: localWorkspaceRoot(context) });
  } else {
    const built = await buildProductionApp(resolved.configPath ?? DEFAULT_FACTORY_CONFIG, context);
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
  const modeLabel = isLocal ? ' (local)' : isDev ? ' (dev)' : '';
  context.writeErr?.(`cutwright serve: listening on http://${host}:${String(port)}${modeLabel}\n`);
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
    result: { host, port, dev: isDev, local: isLocal, stopped: true },
    findings: [],
    humanLines: [`cutwright serve: stopped (http://${host}:${String(port)})`],
    exitCode: EXIT_CODES.interrupted,
  };
}
