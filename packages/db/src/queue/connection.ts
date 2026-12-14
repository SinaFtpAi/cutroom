import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';

import type { Database } from '../schema.js';

/**
 * The database handle every queue function takes: one Kysely instance
 * over one `pg` pool per process, sized by the server config
 * (`factory.yaml` database.pool_size, section 11). This type is the
 * only database shape callers of `@cutroom/db` need, so the server
 * never imports `kysely` itself.
 */
export type DatabaseConnection = Kysely<Database>;

/**
 * Default bound on one pool checkout while connecting: during a
 * database outage a health probe must fail inside seconds, not sit in
 * the pool queue (bounded health probe, P9.10 fix round).
 */
export const DEFAULT_CONNECTION_TIMEOUT_MS = 5000;

/**
 * Opens the server database connection.
 *
 * @param connectionString - PostgreSQL URL from the environment name in
 *   `factory.yaml` (`database.url_env`); the value itself never belongs
 *   in code or logs.
 * @param options - Pool sizing and the checkout time bound for this
 *   process. `connectionTimeoutMillis: 0` disables the bound (the
 *   `pg` default); every caller serving traffic keeps the default.
 * @returns A connected Kysely handle; callers destroy it at shutdown.
 */
export function createDatabase(
  connectionString: string,
  options: { poolSize?: number; connectionTimeoutMillis?: number } = {},
): DatabaseConnection {
  return new Kysely<Database>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({
        connectionString,
        max: options.poolSize ?? 8,
        connectionTimeoutMillis: options.connectionTimeoutMillis ?? DEFAULT_CONNECTION_TIMEOUT_MS,
      }),
    }),
  });
}
