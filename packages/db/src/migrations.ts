import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
