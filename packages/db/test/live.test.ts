import { randomBytes, randomUUID } from 'node:crypto';

import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { TABLE_COLUMNS, applyMigrations, migrationStatus, readMigrations } from '../src/index.js';
import type { Database } from '../src/index.js';

/**
 * Live Postgres tests for the migrations (P9.02 contract). They need a
 * throwaway database: `CUTROOM_TEST_DATABASE_URL` (P9.01's
 * `scripts/test-db.sh` prints one). Without it they skip, and the skipped
 * suite's name says how to run them; with
 * `CUTROOM_REQUIRE_TEST_DATABASE=1` a missing database fails instead, for
 * CI runs that must not skip. Each run works in its own `test_<random>`
 * schema and drops it afterwards, so runs never see each other's rows.
 */
const databaseUrl = process.env.CUTROOM_TEST_DATABASE_URL;
const databaseRequired = process.env.CUTROOM_REQUIRE_TEST_DATABASE === '1';

describe('test database guard', () => {
  it.runIf(databaseRequired && databaseUrl === undefined)(
    'fails because CUTROOM_REQUIRE_TEST_DATABASE=1 and CUTROOM_TEST_DATABASE_URL is unset',
    () => {
      expect.fail(
        'Set CUTROOM_TEST_DATABASE_URL to a throwaway PostgreSQL 15+ database (scripts/test-db.sh).',
      );
    },
  );
});

describe.skipIf(databaseUrl === undefined)(
  'migrations on a live PostgreSQL (skipped unless CUTROOM_TEST_DATABASE_URL is set)',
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
  'migration runner on a live PostgreSQL (skipped unless CUTROOM_TEST_DATABASE_URL is set)',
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
