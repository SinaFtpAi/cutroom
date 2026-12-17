import { randomBytes, randomUUID } from 'node:crypto';

import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import {
  TABLE_COLUMNS,
  applyMigrations,
  createDatabase,
  migrationChecksum,
  migrationStatus,
  readMigrations,
} from '../src/index.js';
import type { Database } from '../src/index.js';

/**
 * Live Postgres tests for the migrations (P9.02 contract). They need a
 * throwaway database: `CUTWRIGHT_TEST_DATABASE_URL` (P9.01's
 * `scripts/test-db.sh` prints one). Without it they skip, and the skipped
 * suite's name says how to run them; with
 * `CUTWRIGHT_REQUIRE_TEST_DATABASE=1` a missing database fails instead, for
 * CI runs that must not skip. Each run works in its own `test_<random>`
 * schema and drops it afterwards, so runs never see each other's rows.
 */
const databaseUrl = process.env.CUTWRIGHT_TEST_DATABASE_URL;
const databaseRequired = process.env.CUTWRIGHT_REQUIRE_TEST_DATABASE === '1';

describe('test database guard', () => {
  it.runIf(databaseRequired && databaseUrl === undefined)(
    'fails because CUTWRIGHT_REQUIRE_TEST_DATABASE=1 and CUTWRIGHT_TEST_DATABASE_URL is unset',
    () => {
      expect.fail(
        'Set CUTWRIGHT_TEST_DATABASE_URL to a throwaway PostgreSQL 15+ database (scripts/test-db.sh).',
      );
    },
  );
});

describe.skipIf(databaseUrl === undefined)(
  'migrations on a live PostgreSQL (skipped unless CUTWRIGHT_TEST_DATABASE_URL is set)',
  () => {
    const schema = `test_${randomBytes(6).toString('hex')}`;
    let client: pg.Client;
    let database: Kysely<Database>;

    /**
     * Applies one migration file in its own transaction.
     *
     * @param version - Migration version, 1 for `0001_...`.
     */
    async function applyMigration(version: number): Promise<void> {
      const migration = readMigrations().find((candidate) => candidate.version === version);
      if (migration === undefined) {
        throw new Error(`no migration ${String(version)}`);
      }
      await client.query('BEGIN');
      try {
        await client.query(migration.sql);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }

    beforeAll(async () => {
      client = new pg.Client({ connectionString: databaseUrl });
      await client.connect();
      await client.query(`CREATE SCHEMA "${schema}"`);
      await client.query(`SET search_path TO "${schema}"`);
      database = new Kysely<Database>({
        dialect: new PostgresDialect({
          pool: new pg.Pool({
            connectionString: databaseUrl,
            max: 1,
            options: `-c search_path=${schema}`,
          }),
        }),
      });
    });

    afterAll(async () => {
      await database.destroy();
      await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await client.end();
    });

    it('applies 0001 to an empty schema, then 0002 and 0003 on top of seeded rows', async () => {
      await applyMigration(1);
      const userId = randomUUID();
      const workspaceId = randomUUID();
      const projectId = randomUUID();
      const creatorId = randomUUID();
      const formatId = randomUUID();
      const editId = randomUUID();
      const stationId = randomUUID();
      await database
        .insertInto('users')
        .values({ id: userId, name: 'operator', display_name: 'Operator', password_hash: null })
        .execute();
      await database.insertInto('workspaces').values({ id: workspaceId, name: 'demo' }).execute();
      await database
        .insertInto('projects')
        .values({ id: projectId, name: 'series', workspace_id: workspaceId, created_by: userId })
        .execute();
      await database
        .insertInto('creators')
        .values({
          id: creatorId,
          workspace_id: workspaceId,
          slug: 'demo',
          display_name: 'Demo',
          handle: null,
        })
        .execute();
      await database
        .insertInto('formats')
        .values({
          id: formatId,
          workspace_id: workspaceId,
          creator_id: creatorId,
          kind: 'reel',
          current_version_id: null,
        })
        .execute();
      await database
        .insertInto('edits')
        .values({
          id: editId,
          project_id: projectId,
          format_id: formatId,
          title: 'Reel 1',
          created_by: userId,
        })
        .execute();
      await database
        .insertInto('stations')
        .values({ id: stationId, edit_id: editId, name: 'captions', ordinal: 4 })
        .execute();

      await applyMigration(2);
      await applyMigration(3);

      const tables = await client.query<{ table_name: string }>(
        'SELECT table_name FROM information_schema.tables WHERE table_schema = $1 ORDER BY table_name',
        [schema],
      );
      expect(tables.rows.map((row) => row.table_name)).toEqual(Object.keys(TABLE_COLUMNS).sort());
      const stations = await database.selectFrom('stations').select(['state', 'rounds']).execute();
      expect(stations).toEqual([{ state: 'queued', rounds: 0 }]);
    });

    it('creates exactly the columns of TABLE_COLUMNS, in order', async () => {
      const columns = await client.query<{ table_name: string; column_name: string }>(
        `SELECT table_name, column_name FROM information_schema.columns
         WHERE table_schema = $1 ORDER BY table_name, ordinal_position`,
        [schema],
      );
      const byTable = new Map<string, string[]>();
      for (const row of columns.rows) {
        byTable.set(row.table_name, [...(byTable.get(row.table_name) ?? []), row.column_name]);
      }
      for (const [table, expected] of Object.entries(TABLE_COLUMNS)) {
        expect(byTable.get(table), table).toEqual([...expected]);
      }
    });

    it('rejects a range note without an end frame (check violation 23514)', async () => {
      const station = await database.selectFrom('stations').select('id').executeTakeFirstOrThrow();
      const author = await database.selectFrom('users').select('id').executeTakeFirstOrThrow();
      await expect(
        database
          .insertInto('notes')
          .values({
            id: randomUUID(),
            station_id: station.id,
            author_id: author.id,
            scope: 'range',
            start_frame: 120,
            end_frame: null,
            ref: null,
            topic: null,
            text: 'tighten',
            resolved_by_version_id: null,
          })
          .execute(),
      ).rejects.toMatchObject({ code: '23514' });
    });
  },
);

describe.skipIf(databaseUrl === undefined)(
  'migration runner on a live PostgreSQL (skipped unless CUTWRIGHT_TEST_DATABASE_URL is set)',
  () => {
    const schema = `test_${randomBytes(6).toString('hex')}`;
    let client: pg.Client;
    let database: Kysely<Database>;

    beforeAll(async () => {
      client = new pg.Client({ connectionString: databaseUrl });
      await client.connect();
      await client.query(`CREATE SCHEMA "${schema}"`);
      await client.query(`SET search_path TO "${schema}"`);
      // The runner must apply into this schema, which a default
      // search_path would miss: pin it the way the suite above does.
      database = new Kysely<Database>({
        dialect: new PostgresDialect({
          pool: new pg.Pool({
            connectionString: databaseUrl,
            max: 1,
            options: `-c search_path=${schema}`,
          }),
        }),
      });
    });

    afterAll(async () => {
      await database.destroy();
      await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await client.end();
    });

    it('applies every migration once, records checksums, and reports status', async () => {
      const before = await migrationStatus(database);
      expect(before.applied).toEqual([]);
      expect(before.pending.map((migration) => migration.version)).toEqual([1, 2, 3]);

      const first = await applyMigrations(database);
      expect(first.newlyApplied.map((row) => row.version)).toEqual([1, 2, 3]);
      expect(first.status.pending).toEqual([]);
      expect(first.status.applied.map((row) => row.version)).toEqual([1, 2, 3]);

      // A second run is a no-op: the shipped `db migrate` must be safe
      // to re-run after an install.
      const second = await applyMigrations(database);
      expect(second.newlyApplied).toEqual([]);

      // Editing an applied file afterwards is caught by checksum.
      await client.query('UPDATE schema_migrations SET checksum = $1 WHERE version = 1', [
        '0'.repeat(64),
      ]);
      await expect(migrationStatus(database)).rejects.toThrow(/checksum/);
    });
  },
);

/**
 * Creates one fresh schema and returns a handle scoped to it, tracking
 * the schema so the suite's cleanup can drop it even when a test fails.
 *
 * @param admin - Suite client that creates and later drops schemas.
 * @param schemas - Tracker collecting schemas for cleanup.
 * @param schema - Schema name to create.
 * @param connectionString - Database URL used by the returned handle.
 * @returns A connected handle scoped to that schema.
 */
async function createSchemaDatabase(
  admin: pg.Client,
  schemas: string[],
  schema: string,
  connectionString: string,
): Promise<Kysely<Database>> {
  await admin.query(`CREATE SCHEMA "${schema}"`);
  schemas.push(schema);
  return new Kysely<Database>({
    dialect: new PostgresDialect({
      pool: new pg.Pool({
        connectionString,
        max: 1,
        options: `-c search_path=${schema}`,
      }),
    }),
  });
}

describe.skipIf(databaseUrl === undefined)(
  'migration safety on a live PostgreSQL (skipped unless CUTWRIGHT_TEST_DATABASE_URL is set)',
  () => {
    const connectionString = databaseUrl ?? '';
    let admin: pg.Client;
    const schemas: string[] = [];
    const roles: string[] = [];

    beforeAll(async () => {
      admin = new pg.Client({ connectionString });
      await admin.connect();
    });

    afterEach(async () => {
      for (const schema of schemas.splice(0)) {
        await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      }
      for (const role of roles.splice(0)) {
        await admin.query(`DROP ROLE IF EXISTS "${role}"`);
      }
    });

    afterAll(async () => {
      await admin.end();
    });

    /**
     * Builds a Kysely handle that resolves unqualified names inside one
     * schema, optionally connecting as another role's URL.
     *
     * @param schema - Schema to put on `search_path`.
     * @param url - Connection URL override (restricted app role).
     * @returns The connected handle.
     */
    function databaseFor(schema: string, url: string = connectionString): Kysely<Database> {
      return new Kysely<Database>({
        dialect: new PostgresDialect({
          pool: new pg.Pool({
            connectionString: url,
            max: 1,
            options: `-c search_path=${schema}`,
          }),
        }),
      });
    }

    it('answers status read-only on a fresh database, including through a DDL-less app role', async () => {
      const schema = `test_${randomBytes(6).toString('hex')}`;
      const database = await createSchemaDatabase(admin, schemas, schema, connectionString);
      try {
        const before = await migrationStatus(database);
        expect(before.applied).toEqual([]);
        expect(before.pending.map((migration) => migration.version)).toEqual([1, 2, 3]);

        const role = `app_${randomBytes(6).toString('hex')}`;
        await admin.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'cutwright-test-password'`);
        roles.push(role);
        await admin.query(`GRANT USAGE ON SCHEMA "${schema}" TO "${role}"`);
        const restrictedUrl = new URL(connectionString);
        restrictedUrl.username = role;
        restrictedUrl.password = 'cutwright-test-password';
        const appDatabase = databaseFor(schema, restrictedUrl.toString());
        try {
          const appStatus = await migrationStatus(appDatabase);
          expect(appStatus.applied).toEqual([]);
          expect(appStatus.pending.map((migration) => migration.version)).toEqual([1, 2, 3]);
          // The restricted role really has no DDL: a CREATE must fail,
          // proving status succeeded without using any DDL privilege.
          await expect(
            sql`CREATE TABLE should_fail (id integer)`.execute(appDatabase),
          ).rejects.toThrow(/permission denied/i);
        } finally {
          await appDatabase.destroy();
        }

        const tables = await admin.query<{ table_name: string }>(
          'SELECT table_name FROM information_schema.tables WHERE table_schema = $1',
          [schema],
        );
        expect(tables.rows).toEqual([]);
      } finally {
        await database.destroy();
      }
    });

    it('refuses status and apply when an applied version has no migration file', async () => {
      const schema = `test_${randomBytes(6).toString('hex')}`;
      const database = await createSchemaDatabase(admin, schemas, schema, connectionString);
      try {
        await sql`
          CREATE TABLE schema_migrations (
            version integer PRIMARY KEY,
            name text NOT NULL,
            checksum text NOT NULL,
            applied_at timestamptz NOT NULL DEFAULT now()
          )
        `.execute(database);
        await sql`
          INSERT INTO schema_migrations (version, name, checksum)
          VALUES (99, 'future_release', ${'0'.repeat(64)})
        `.execute(database);

        await expect(migrationStatus(database)).rejects.toThrow(/no migration file|ahead/i);
        await expect(applyMigrations(database)).rejects.toThrow(/no migration file|ahead/i);
        const rows = await sql<{ version: number }>`
          SELECT version FROM schema_migrations ORDER BY version
        `.execute(database);
        expect(rows.rows.map((row) => row.version)).toEqual([99]);
      } finally {
        await database.destroy();
      }
    });

    it('refuses status and apply when applied migrations have a gap', async () => {
      const schema = `test_${randomBytes(6).toString('hex')}`;
      const database = await createSchemaDatabase(admin, schemas, schema, connectionString);
      try {
        const files = readMigrations();
        const first = files[0];
        const third = files[2];
        if (first === undefined || third === undefined) {
          throw new Error('expected migration files 1 and 3');
        }
        await sql`
          CREATE TABLE schema_migrations (
            version integer PRIMARY KEY,
            name text NOT NULL,
            checksum text NOT NULL,
            applied_at timestamptz NOT NULL DEFAULT now()
          )
        `.execute(database);
        await sql`
          INSERT INTO schema_migrations (version, name, checksum)
          VALUES
            (${first.version}, ${first.name}, ${migrationChecksum(first)}),
            (${third.version}, ${third.name}, ${migrationChecksum(third)})
        `.execute(database);

        await expect(migrationStatus(database)).rejects.toThrow(/prefix 1\.\.k|gap/i);
        await expect(applyMigrations(database)).rejects.toThrow(/prefix 1\.\.k|gap/i);
        const rows = await sql<{ version: number }>`
          SELECT version FROM schema_migrations ORDER BY version
        `.execute(database);
        expect(rows.rows.map((row) => row.version)).toEqual([1, 3]);
      } finally {
        await database.destroy();
      }
    });
  },
);

describe.skipIf(databaseUrl === undefined)(
  'database connection timeouts on a live PostgreSQL (skipped unless CUTWRIGHT_TEST_DATABASE_URL is set)',
  () => {
    it('leaves query timeouts disabled by default and enforces them when opted in', async () => {
      const connectionString = databaseUrl ?? '';
      const unbounded = createDatabase(connectionString, { poolSize: 1 });
      const bounded = createDatabase(connectionString, { poolSize: 1, queryTimeoutMillis: 100 });
      try {
        const defaultSetting = await sql<{ statement_timeout: string }>`
          SHOW statement_timeout
        `.execute(unbounded);
        expect(defaultSetting.rows[0]?.statement_timeout).toBe('0');
        await expect(sql`SELECT pg_sleep(0.2)`.execute(unbounded)).resolves.toBeDefined();

        const boundedSetting = await sql<{ statement_timeout: string }>`
          SHOW statement_timeout
        `.execute(bounded);
        expect(boundedSetting.rows[0]?.statement_timeout).toBe('100ms');
        await expect(sql`SELECT pg_sleep(1)`.execute(bounded)).rejects.toThrow(/timeout/i);
      } finally {
        await unbounded.destroy();
        await bounded.destroy();
      }
    });
  },
);
