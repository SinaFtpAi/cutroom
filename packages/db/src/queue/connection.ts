import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';

import type { Database } from '../schema.js';

/**
 * The database handle every queue function takes: one Kysely instance
 * over one `pg` pool per process, sized by the server config
 * (`factory.yaml` database.pool_size, section 11). This type is the
 * only database shape callers of `@cutwright/db` need, so the server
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
 * Opens the server database connection. Query timeouts are opt-in per
 * caller: a bound on one query (for example the health probe waiting on
 * a wedged server, which must fail and return its connection) must not
 * abort a migration or a worker claim that legitimately waits on a
 * lock. A zero or omitted `queryTimeoutMillis` leaves both server-side
 * `statement_timeout` and client-side `query_timeout` unset; a positive
 * value sets both so a hung query fails cleanly instead of holding the
 * shared work forever (P9.10 fix round).
 *
 * @param connectionString - PostgreSQL URL from the environment name in
 *   `factory.yaml` (`database.url_env`); the value itself never belongs
 *   in code or logs.
 * @param options - Pool sizing and the checkout and query time bounds
 *   for this process. The checkout bound defaults to
 *   {@link DEFAULT_CONNECTION_TIMEOUT_MS}; the query bound is disabled
 *   unless a caller passes a positive value (the health server passes
 *   its probe timeout, while migrations and workers pass 0 explicitly).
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
  const queryTimeoutMillis = options.queryTimeoutMillis ?? 0;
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
