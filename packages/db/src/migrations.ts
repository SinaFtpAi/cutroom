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
 * Creates the bookkeeping table when absent. Runs only on the apply
 * path, which connects with the migrator role that owns DDL; status
 * stays read-only so the app role can check a fresh database without
 * creating anything.
 *
 * @param database - The connected database handle (migrator role).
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
 * Reads the migration status of one database without writing anything:
 * an absent `schema_migrations` table (checked with `to_regclass`)
 * means no migration was applied, so every file is pending. Applied
 * rows must be exactly the file prefix 1..k with matching checksums:
 * an applied version with no file on disk (the database is ahead of
 * this release, for example after a rollback) or a gap (applied 1 and
 * 3) is a mismatch error, so neither status nor apply blesses or
 * migrates out-of-order state.
 *
 * @param database - The connected database handle (app or migrator role).
 * @param directory - Migration folder; the package's own by default.
 * @returns Applied rows and pending files.
 * @throws {Error} When an applied migration has no file, is out of
 *   prefix order, or has a checksum differing from its file.
 */
export async function migrationStatus(
  database: DatabaseConnection,
  directory: string = MIGRATIONS_DIRECTORY,
): Promise<MigrationStatus> {
  const files = readMigrations(directory);
  const { rows: presenceRows } = await sql<{ present: boolean }>`
    SELECT to_regclass('schema_migrations') IS NOT NULL AS present
  `.execute(database);
  const tablePresent = presenceRows[0]?.present === true;
  let applied: AppliedMigration[] = [];
  if (tablePresent) {
    const { rows } = await sql<AppliedMigrationRow>`
      SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version
    `.execute(database);
    applied = rows.map((row) => ({
      version: row.version,
      name: row.name,
      checksum: row.checksum,
      appliedAt: row.applied_at instanceof Date ? row.applied_at : new Date(row.applied_at),
    }));
  }
  const fileByVersion = new Map(files.map((migration) => [migration.version, migration]));
  let expectedVersion = 1;
  for (const row of applied) {
    const file = fileByVersion.get(row.version);
    if (file === undefined) {
      throw new Error(
        `Applied migration ${String(row.version)} (${row.name}) has no migration file in this release; ` +
          'the database is ahead of the running code or a file is missing, so migration status and apply refuse to continue.',
      );
    }
    if (row.version !== expectedVersion) {
      throw new Error(
        `Applied migrations must be the file prefix 1..k with no gap; expected version ${String(expectedVersion)} but found ${String(row.version)} (${row.name}).`,
      );
    }
    if (migrationChecksum(file) !== row.checksum) {
      throw new Error(
        `Migration ${String(row.version)} (${row.name}) was applied with different SQL than ${file.fileName} now holds; ` +
          'applied migrations never change, so write a new migration instead.',
      );
    }
    expectedVersion += 1;
  }
  const appliedVersions = new Set(applied.map((row) => row.version));
  const pending = files.filter((migration) => !appliedVersions.has(migration.version));
  return { applied, pending };
}

/**
 * Applies every pending migration, oldest first, each in its own
 * transaction together with its bookkeeping row: a failed migration
 * rolls back whole and records nothing, so a retry starts clean.
 * Creates the bookkeeping table only here, then verifies applied rows
 * with {@link migrationStatus} (refusing unknown or gapped versions)
 * and skips them, which makes a second run a no-op.
 *
 * @param database - The connected database handle (migrator role).
 * @param directory - Migration folder; the package's own by default.
 * @returns The migrations this run applied and the resulting status.
 * @throws {Error} When applied state is unknown, gapped, checksum
 *   mismatched, or a migration fails.
 */
export async function applyMigrations(
  database: DatabaseConnection,
  directory: string = MIGRATIONS_DIRECTORY,
): Promise<{ newlyApplied: AppliedMigration[]; status: MigrationStatus }> {
  await ensureMigrationTable(database);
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
