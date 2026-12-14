import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { sql } from 'kysely';

import type { DatabaseConnection } from './queue/connection.js';

/**
 * The forward-only SQL migrations under `packages/db/migrations/`
 * (`plan/architecture.md` section 11). P9.02 runs them with the migrator
 * role and records each one's checksum in `schema_migrations`; this module
 * only finds and orders them, so the runner, the CLI and the tests read
 * one list.
 */

/**
 * Folder holding the migration files.
 */
export const MIGRATIONS_DIRECTORY = fileURLToPath(new URL('../migrations/', import.meta.url));

/**
 * A migration file name: a four-digit version, an underscore, a lowercase
 * snake case name, `.sql`.
 */
export const MIGRATION_FILE_PATTERN = /^(\d{4})_([a-z0-9]+(?:_[a-z0-9]+)*)\.sql$/u;

/**
 * One migration file.
 */
export interface Migration {
  /** Version number, 1 for `0001_...`. */
  version: number;
  /** The part of the file name after the version, without `.sql`. */
  name: string;
  fileName: string;
  sql: string;
}

/**
 * Reads every migration in version order and checks the folder is
 * well-formed: every `.sql` file matches {@link MIGRATION_FILE_PATTERN},
 * and versions run 1, 2, 3 with no gap or repeat, so a merge that adds two
 * migrations with one number fails here instead of at deploy time.
 *
 * @param directory - Folder to read; the package's own by default.
 * @returns The migrations, oldest first.
 * @throws {Error} When a `.sql` file name is malformed, or a version is
 * missing or repeated.
 */
export function readMigrations(directory: string = MIGRATIONS_DIRECTORY): Migration[] {
  const fileNames = readdirSync(directory)
    .filter((fileName) => fileName.endsWith('.sql'))
    .sort();
  return fileNames.map((fileName, index) => {
    const match = MIGRATION_FILE_PATTERN.exec(fileName);
    if (match?.[1] === undefined || match[2] === undefined) {
      throw new Error(`Migration file name "${fileName}" must look like 0001_snake_case_name.sql.`);
    }
    const version = Number(match[1]);
    if (version !== index + 1) {
      throw new Error(
        `Migration "${fileName}" has version ${String(version)}; expected ${String(index + 1)}, ` +
          'because versions run 1, 2, 3 with no gap or repeat.',
      );
    }
    return {
      version,
      name: match[2],
      fileName,
      sql: readFileSync(join(directory, fileName), 'utf8'),
    };
  });
}

/**
 * One row of the `schema_migrations` bookkeeping table the runner
 * below maintains: the applied version, its file name stem, the
 * SHA-256 of the SQL that ran, and when it ran. The table lives
 * outside the `Database` schema type because no application query
 * reads it; only migration status and apply do.
 */
export interface AppliedMigration {
  /** Migration version, 1 for `0001_...`. */
  version: number;
  /** The part of the file name after the version, without `.sql`. */
  name: string;
  /** SHA-256 hex of the migration SQL as applied. */
  checksum: string;
  /** When the migration was applied. */
  appliedAt: Date;
}

/** Applied rows plus the migration files still waiting, oldest first. */
export interface MigrationStatus {
  /** Migrations the database records as applied, oldest first. */
  applied: AppliedMigration[];
  /** Migration files with no applied row, oldest first. */
  pending: Migration[];
}

/** Row shape read back from `schema_migrations` by the runner. */
interface AppliedMigrationRow {
  version: number;
  name: string;
  checksum: string;
  applied_at: Date | string;
}

/**
 * The checksum this runner stores for one migration: SHA-256 of its
 * SQL exactly as read, so an edited already-applied file is caught
 * instead of silently diverging from the database.
 *
 * @param migration - The migration to checksum.
 * @returns Its SHA-256 hex digest.
 */
export function migrationChecksum(migration: Migration): string {
  return createHash('sha256').update(migration.sql).digest('hex');
}

/**
 * Creates the bookkeeping table when absent. Runs on every status
 * and apply, so a fresh database answers status with every migration
 * pending instead of an error; callers connect with the migrator
 * role, which owns DDL (the app role never reaches this table).
 *
 * @param database - The connected database handle.
 */
async function ensureMigrationTable(database: DatabaseConnection): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version integer PRIMARY KEY,
      name text NOT NULL,
      checksum text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `.execute(database);
}

/**
 * Reads the migration status of one database: applied rows checked
 * against the files on disk (a checksum mismatch means an applied
 * file was edited afterwards, which forward-only migration forbids),
 * plus every file still pending.
 *
 * @param database - The connected database handle.
 * @param directory - Migration folder; the package's own by default.
 * @returns Applied rows and pending files.
 * @throws {Error} When an applied migration's checksum differs from
 *   its file, so status never blesses a diverged schema.
 */
export async function migrationStatus(
  database: DatabaseConnection,
  directory: string = MIGRATIONS_DIRECTORY,
): Promise<MigrationStatus> {
  await ensureMigrationTable(database);
  const files = readMigrations(directory);
  const { rows } = await sql<AppliedMigrationRow>`
    SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version
  `.execute(database);
  const applied = rows.map((row) => ({
    version: row.version,
    name: row.name,
    checksum: row.checksum,
    appliedAt: row.applied_at instanceof Date ? row.applied_at : new Date(row.applied_at),
  }));
  const fileByVersion = new Map(files.map((migration) => [migration.version, migration]));
  for (const row of applied) {
    const file = fileByVersion.get(row.version);
    if (file !== undefined && migrationChecksum(file) !== row.checksum) {
      throw new Error(
        `Migration ${String(row.version)} (${row.name}) was applied with different SQL than ${file.fileName} now holds; ` +
          'applied migrations never change, so write a new migration instead.',
      );
    }
  }
  const appliedVersions = new Set(applied.map((row) => row.version));
  const pending = files.filter((migration) => !appliedVersions.has(migration.version));
  return { applied, pending };
}

/**
 * Applies every pending migration, oldest first, each in its own
 * transaction together with its bookkeeping row: a failed migration
 * rolls back whole and records nothing, so a retry starts clean.
 * Already-applied migrations are verified (see {@link migrationStatus})
 * and skipped, which makes a second run a no-op.
 *
 * @param database - The connected database handle (migrator role).
 * @param directory - Migration folder; the package's own by default.
 * @returns The migrations this run applied and the resulting status.
 * @throws {Error} When a checksum mismatches or a migration fails.
 */
export async function applyMigrations(
  database: DatabaseConnection,
  directory: string = MIGRATIONS_DIRECTORY,
): Promise<{ newlyApplied: AppliedMigration[]; status: MigrationStatus }> {
  const before = await migrationStatus(database, directory);
  const newlyApplied: AppliedMigration[] = [];
  for (const migration of before.pending) {
    const checksum = migrationChecksum(migration);
    await database.transaction().execute(async (trx) => {
      await sql.raw(migration.sql).execute(trx);
      await sql`
        INSERT INTO schema_migrations (version, name, checksum)
        VALUES (${migration.version}, ${migration.name}, ${checksum})
      `.execute(trx);
    });
    newlyApplied.push({
      version: migration.version,
      name: migration.name,
      checksum,
      appliedAt: new Date(),
    });
  }
  const status = newlyApplied.length === 0 ? before : await migrationStatus(database, directory);
  return { newlyApplied, status };
}
