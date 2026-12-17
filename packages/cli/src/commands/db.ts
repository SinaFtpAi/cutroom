import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { finding } from '@cutwright/core';
import { applyMigrations, createDatabase, migrationStatus } from '@cutwright/db';
import { loadYaml } from '@cutwright/schema';

import type { CommandContext, CommandOutcome } from '../render.js';

/**
 * The `db migrate` and `db status` commands (P9.10): the deployment
 * scripts and the server runbook call them by name, so they are real
 * commands, not documentation. Both read the connection string from
 * the environment variable factory.yaml names (`database.url_env`
 * for status, `database.migrator_url_env` for migrate); the value
 * itself never reaches a message, a result or argv. Migrate runs
 * with the migrator role only, and only when an operator asks (C16);
 * the runner lives in `@cutwright/db`, the one package holding SQL
 * (P9.10 fix round: the shipped installer called a `db` command the
 * CLI never registered).
 */

/** Default env var name for the app database URL (`database.url_env`). */
const DEFAULT_DATABASE_URL_ENV = 'CUTWRIGHT_DATABASE_URL';

/** Default env var name for the migrator database URL (`database.migrator_url_env`). */
const DEFAULT_MIGRATOR_URL_ENV = 'CUTWRIGHT_MIGRATOR_URL';

/** Arguments of {@link dbMigrateCommand} and {@link dbStatusCommand}. */
export interface DbCommandArgs {
  /** `--config <file>`: factory.yaml naming the env vars that carry the URLs. */
  config?: string;
  /**
   * `--dry-run`: report pending migrations and change nothing. Migrate
   * applies nothing; status is already read-only and stays so.
   */
  dryRun?: boolean;
}

/** The env var names one factory.yaml resolves for the db commands. */
interface DbEnvNames {
  /** Env var name carrying the app role URL (status fallback). */
  databaseUrlEnv: string;
  /** Env var name carrying the migrator role URL (migrate, status). */
  migratorUrlEnv: string;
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
 * Resolves the env var names for one db command: the defaults when
 * no `--config` is given, else the names factory.yaml declares
 * (`database.url_env`, `database.migrator_url_env`), each falling
 * back to its default when the key is absent.
 *
 * @param configPath - The `--config` value, or undefined for defaults.
 * @param context - Run context (cwd for a relative config path).
 * @param command - Envelope command name for a refusal outcome.
 * @returns The resolved names, or the refusal outcome to return.
 */
async function dbEnvNamesFor(
  configPath: string | undefined,
  context: CommandContext,
  command: string,
): Promise<DbEnvNames | CommandOutcome> {
  const fallback: DbEnvNames = {
    databaseUrlEnv: DEFAULT_DATABASE_URL_ENV,
    migratorUrlEnv: DEFAULT_MIGRATOR_URL_ENV,
  };
  if (configPath === undefined) {
    return fallback;
  }
  const resolvedPath = resolve(context.cwd, configPath);
  let configText: string;
  try {
    configText = await readFile(resolvedPath, 'utf8');
  } catch {
    return {
      command,
      findings: [
        finding('CR-E9505', {
          message: `Could not read factory config at ${resolvedPath}.`,
          hint: 'Pass an existing factory.yaml with --config (copy deploy/factory.example.yaml and fill it in).',
        }),
      ],
    };
  }
  const loaded = loadYaml(configText, { file: resolvedPath, env: {}, envAllowedKeyPaths: [] });
  if (loaded.findings.length > 0 || loaded.data === undefined) {
    return {
      command,
      findings: [
        finding('CR-E9505', {
          message: `Factory config at ${resolvedPath} is not valid YAML.`,
          hint: 'Fix the YAML syntax in the factory config, then run the db command again.',
        }),
      ],
    };
  }
  const database = recordAt(recordAt(loaded.data)?.database);
  return {
    databaseUrlEnv:
      (database === undefined ? undefined : stringAt(database, 'url_env')) ??
      DEFAULT_DATABASE_URL_ENV,
    migratorUrlEnv:
      (database === undefined ? undefined : stringAt(database, 'migrator_url_env')) ??
      DEFAULT_MIGRATOR_URL_ENV,
  };
}

/**
 * Reads one connection URL from its env var name, or builds the
 * refusal outcome naming the variable (never its value).
 *
 * @param envNames - The environment to read.
 * @param envName - The env var name to read.
 * @param command - Envelope command name for a refusal outcome.
 * @param hint - Where the operator sets the value, by name only.
 * @returns The URL, or the refusal outcome to return.
 */
function connectionUrlFor(
  envNames: Record<string, string | undefined>,
  envName: string,
  command: string,
  hint: string,
): string | CommandOutcome {
  const value = envNames[envName];
  if (value === undefined || value === '') {
    return {
      command,
      findings: [
        finding('CR-E9505', {
          message: `Environment variable ${envName} is not set.`,
          hint,
        }),
      ],
    };
  }
  return value;
}

/**
 * `cutwright db migrate [--config <file>] [--dry-run]`: applies every
 * pending migration with the migrator role from the env var
 * factory.yaml names as `database.migrator_url_env` (default
 * `CUTWRIGHT_MIGRATOR_URL`, held in the root-only migrator env file,
 * never in the service env file). Each migration and its bookkeeping
 * row commit together, so a second run applies nothing. With
 * `--dry-run` it reports the pending migrations and applies nothing.
 *
 * @param args - `--config` and `--dry-run` switches.
 * @param context - Run context (environment, cwd).
 * @returns The applied versions, or the refusal finding.
 */
export async function dbMigrateCommand(
  args: DbCommandArgs,
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'db migrate';
  const envNames = await dbEnvNamesFor(args.config, context, command);
  if (!('migratorUrlEnv' in envNames)) {
    return envNames;
  }
  const connection = connectionUrlFor(
    context.env,
    envNames.migratorUrlEnv,
    command,
    `Add ${envNames.migratorUrlEnv} by name to the root-only migrator env file (/etc/cutwright/migrator.env, mode 0600); the value is never printed.`,
  );
  if (typeof connection !== 'string') {
    return connection;
  }
  // A migration or a lock wait may run for minutes; query timeouts are
  // opt-in, so the migrator connection stays unbounded explicitly.
  const database = createDatabase(connection, { poolSize: 1, queryTimeoutMillis: 0 });
  try {
    if (args.dryRun === true) {
      const status = await migrationStatus(database);
      const pendingVersions = status.pending.map((migration) => migration.version);
      return {
        command,
        result: {
          dryRun: true,
          applied: [],
          skipped: status.applied.length,
          pending: pendingVersions,
        },
        findings: [],
        humanLines: [
          pendingVersions.length === 0
            ? 'dry run: database already migrated; nothing would be applied'
            : `dry run: migrations pending ${pendingVersions.join(', ')}; nothing applied`,
        ],
      };
    }
    const { newlyApplied, status } = await applyMigrations(database);
    return {
      command,
      result: {
        applied: newlyApplied.map((row) => row.version),
        skipped: status.applied.length - newlyApplied.length,
        pending: status.pending.map((migration) => migration.version),
      },
      findings: [],
      humanLines: [
        newlyApplied.length === 0
          ? 'database already migrated; nothing applied'
          : `applied migrations ${newlyApplied.map((row) => String(row.version)).join(', ')}`,
      ],
    };
  } catch (error) {
    const action = args.dryRun === true ? 'migration dry run' : 'migration';
    return {
      command,
      findings: [
        finding('CR-E9505', {
          message: `Database ${action} failed: ${error instanceof Error ? error.message : String(error)}`,
          hint: 'Check the migrator connection by env var name, then run cutwright db migrate again; a failed migration applied nothing.',
        }),
      ],
    };
  } finally {
    await database.destroy().catch(() => undefined);
  }
}

/**
 * `cutwright db status [--config <file>] [--dry-run]`: reports applied
 * and pending migrations without writing anything. Reads with the
 * migrator URL when it is set and falls back to the app URL otherwise;
 * the read uses `to_regclass` and never creates `schema_migrations`, so
 * a fresh database answers all pending even through the DML-only app
 * role (and `--dry-run` is accepted as the frozen spelling of this
 * read-only check). Pending migrations are a finding, so a restore
 * verified with this command fails loudly until every migration is
 * applied.
 *
 * @param args - `--config` and `--dry-run` switches.
 * @param context - Run context (environment, cwd).
 * @returns Applied and pending versions, or the refusal finding.
 */
export async function dbStatusCommand(
  args: DbCommandArgs,
  context: CommandContext,
): Promise<CommandOutcome> {
  const command = 'db status';
  const envNames = await dbEnvNamesFor(args.config, context, command);
  if (!('migratorUrlEnv' in envNames)) {
    return envNames;
  }
  const statusEnvName =
    context.env[envNames.migratorUrlEnv] !== undefined &&
    context.env[envNames.migratorUrlEnv] !== ''
      ? envNames.migratorUrlEnv
      : envNames.databaseUrlEnv;
  const connection = connectionUrlFor(
    context.env,
    statusEnvName,
    command,
    `Add ${statusEnvName} by name to its env file (the migrator file for ${envNames.migratorUrlEnv}, the service env file for ${envNames.databaseUrlEnv}); values are never printed.`,
  );
  if (typeof connection !== 'string') {
    return connection;
  }
  // Status is read-only, but a lock wait on a busy database should not
  // fail the check; keep the query timeout disabled explicitly.
  const database = createDatabase(connection, { poolSize: 1, queryTimeoutMillis: 0 });
  try {
    const status = await migrationStatus(database);
    const pendingVersions = status.pending.map((migration) => migration.version);
    return {
      command,
      result: {
        applied: status.applied.map((row) => ({ version: row.version, name: row.name })),
        pending: pendingVersions,
        ok: pendingVersions.length === 0,
        ...(args.dryRun === true ? { dryRun: true } : {}),
      },
      findings:
        pendingVersions.length === 0
          ? []
          : [
              finding('CR-E9505', {
                message: `Migrations pending: ${pendingVersions.join(', ')}.`,
                hint: 'Run cutwright db migrate with the migrator env var set (only when the instance owner asks), then check db status again.',
                data: { pending: pendingVersions },
              }),
            ],
      humanLines: [
        pendingVersions.length === 0
          ? `database migrated (${String(status.applied.length)} applied)`
          : `migrations pending: ${pendingVersions.join(', ')}`,
      ],
    };
  } catch (error) {
    return {
      command,
      findings: [
        finding('CR-E9505', {
          message: `Could not read database migration status: ${error instanceof Error ? error.message : String(error)}`,
          hint: 'Check the database connection by env var name, then run cutwright db status again.',
        }),
      ],
    };
  } finally {
    await database.destroy().catch(() => undefined);
  }
}
