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
 * Default bound on one database query on this process's pool: a query
 * that hangs after its connection checkout (for example a health probe
 * waiting on a wedged server) must fail and return its connection
 * instead of holding the shared work forever (bounded health probe,
 * P9.10 fix round). Server-side `statement_timeout` cancels the query
 * cleanly; client-side `query_timeout` stops a silent socket wait.
 */
export const DEFAULT_QUERY_TIMEOUT_MS = 5000;

/**
 * Opens the server database connection.
 *
 * @param connectionString - PostgreSQL URL from the environment name in
 *   `factory.yaml` (`database.url_env`); the value itself never belongs
 *   in code or logs.
 * @param options - Pool sizing and the checkout and query time bounds
 *   for this process. A zero timeout disables that bound; callers
 *   serving traffic keep the default. The health server passes a query
 *   bound at or below its probe timeout so a stuck query cannot wedge
 *   the shared health probe.
 * @returns A connected Kysely handle; callers destroy it at shutdown.
 */
export function createDatabase(
  connectionString: string,
  options: {
    poolSize?: number;
    connectionTimeoutMillis?: number;
    queryTimeoutMillis?: number;
  } = {},
): DatabaseConnection {
  const queryTimeoutMillis = options.queryTimeoutMillis ?? DEFAULT_QUERY_TIMEOUT_MS;
  return new Kysely<Database>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({
        connectionString,
        max: options.poolSize ?? 8,
        connectionTimeoutMillis: options.connectionTimeoutMillis ?? DEFAULT_CONNECTION_TIMEOUT_MS,
        ...(queryTimeoutMillis > 0
          ? { statement_timeout: queryTimeoutMillis, query_timeout: queryTimeoutMillis }
          : {}),
      }),
    }),
  });
}
