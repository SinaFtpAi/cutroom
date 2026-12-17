import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, expectTypeOf, it } from 'vitest';

import { AGENT_ROLES, USAGE_WINDOW_KINDS } from '@cutwright/core';
import {
  NOTE_SCOPES,
  NOTE_TOPICS,
  PROJECT_PRIORITIES,
  PROJECT_ROLES,
  STATION_EVENT_KINDS,
  STATION_NAMES,
  STATION_STATES,
} from '@cutwright/schema';

import { PROJECT_PRIORITY_RANK, TABLE_COLUMNS, readMigrations } from '../src/index.js';
import type { Database, TableName } from '../src/index.js';
import {
  inListValues,
  inlineReference,
  parseAlterForeignKey,
  parseCreateIndex,
  parseCreateTable,
  splitStatements,
} from './sql.js';
import type { SqlForeignKey, SqlIndex, SqlTable } from './sql.js';

/** Repository root, from `packages/db/test/`. */
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

/**
 * Everything the migrations create, in statement order.
 */
interface ParsedMigrations {
  statements: string[];
  tables: SqlTable[];
  indexes: SqlIndex[];
  foreignKeys: SqlForeignKey[];
}

/**
 * Parses every migration with the test DDL reader.
 *
 * @returns The statements, tables, indexes and foreign keys, in order.
 */
function parseAll(): ParsedMigrations {
  const statements = readMigrations().flatMap((migration) => splitStatements(migration.sql));
  const tables: SqlTable[] = [];
  const indexes: SqlIndex[] = [];
  const foreignKeys: SqlForeignKey[] = [];
  for (const statement of statements) {
    const table = parseCreateTable(statement);
    if (table !== undefined) {
      tables.push(table);
      for (const column of table.columns) {
        const references = inlineReference(column);
        if (references !== undefined) {
          foreignKeys.push({ table: table.name, column: column.name, references });
        }
      }
    }
    const index = parseCreateIndex(statement);
    if (index !== undefined) {
      indexes.push(index);
    }
    const foreignKey = parseAlterForeignKey(statement);
    if (foreignKey !== undefined) {
      foreignKeys.push(foreignKey);
    }
  }
  return { statements, tables, indexes, foreignKeys };
}

const parsed = parseAll();

/**
 * Looks up one parsed table, failing the test when it is missing.
 *
 * @param name - Table name.
 * @returns The parsed table.
 */
function tableNamed(name: string): SqlTable {
  const table = parsed.tables.find((candidate) => candidate.name === name);
  if (table === undefined) {
    throw new Error(`no CREATE TABLE ${name}`);
  }
  return table;
}

/**
 * The `IN (...)` vocabulary of one column, failing when it has none.
 *
 * @param table - Table name.
 * @param column - Column name.
 * @returns The allowed values.
 */
function vocabulary(table: string, column: string): string[] {
  const found = tableNamed(table).columns.find((candidate) => candidate.name === column);
  const values = found === undefined ? undefined : inListValues(found);
  if (values === undefined) {
    throw new Error(`${table}.${column} has no CHECK (... IN (...))`);
  }
  return values;
}

/**
 * The table names section 11 of `plan/architecture.md` lists: every
 * backticked name in the first column of its table.
 *
 * @returns The names in document order.
 */
function architectureTables(): string[] {
  const architecture = readFileSync(join(repoRoot, 'plan', 'architecture.md'), 'utf8');
  const start = architecture.indexOf('## 11. Server database');
  const end = architecture.indexOf('## 12.', start);
  const section = architecture.slice(start, end);
  return section
    .split('\n')
    .filter(
      (line) => line.startsWith('| ') && !line.startsWith('| Table') && !line.startsWith('|---'),
    )
    .flatMap((line) => {
      const firstCell = line.split('|')[1] ?? '';
      const secondCell = line.split('|')[2] ?? '';
      // The reserved row names its tables in the second cell.
      const cell = firstCell.includes('reserved') ? (secondCell.split('(')[0] ?? '') : firstCell;
      return [...cell.matchAll(/`([a-z_]+)`/gu)].map((match) => match[1] ?? '');
    });
}

describe('migration files', () => {
  it('run 0001, 0002, 0003 in order with snake case names', () => {
    expect(readMigrations().map((migration) => migration.fileName)).toEqual([
      '0001_people_projects_edits.sql',
      '0002_jobs_runs_media.sql',
      '0003_agents_learning.sql',
    ]);
  });

  it('use only additive DDL: CREATE TABLE, CREATE INDEX and ALTER TABLE ... ADD', () => {
    expect(parsed.statements.length).toBeGreaterThan(0);
    for (const statement of parsed.statements) {
      expect(statement, statement).toMatch(
        /^(?:CREATE TABLE |CREATE (?:UNIQUE )?INDEX |ALTER TABLE [a-z_]+\s+ADD CONSTRAINT )/u,
      );
      // `ON DELETE CASCADE` is a foreign key rule, not a data change.
      expect(statement, statement).not.toMatch(
        /\b(?:DROP|RENAME|TRUNCATE)\b|^(?:DELETE|UPDATE)\b/u,
      );
    }
  });

  it('create every table of architecture section 11 exactly once', () => {
    const created = parsed.tables.map((table) => table.name);
    expect(new Set(created).size).toBe(created.length);
    expect([...created].sort()).toEqual([...architectureTables()].sort());
  });

  it('reference only tables an earlier statement created', () => {
    const seen = new Set<string>();
    for (const statement of parsed.statements) {
      const table = parseCreateTable(statement);
      if (table !== undefined) {
        seen.add(table.name);
        for (const column of table.columns) {
          const references = inlineReference(column);
          if (references !== undefined) {
            expect(seen.has(references), `${table.name}.${column.name} -> ${references}`).toBe(
              true,
            );
          }
        }
      }
      const foreignKey = parseAlterForeignKey(statement);
      if (foreignKey !== undefined) {
        expect(seen.has(foreignKey.references), foreignKey.column).toBe(true);
      }
    }
  });

  it('index every foreign key column as the leading column of an index or key', () => {
    for (const foreignKey of parsed.foreignKeys) {
      const table = tableNamed(foreignKey.table);
      const column = table.columns.find((candidate) => candidate.name === foreignKey.column);
      const inlineKey =
        column !== undefined && /\b(?:PRIMARY KEY|UNIQUE)\b/u.test(column.definition);
      const leadingInConstraint = table.constraints.some((constraint) =>
        new RegExp(`^(?:PRIMARY KEY|UNIQUE) \\(${foreignKey.column}\\b`, 'u').test(constraint),
      );
      const leadingInIndex = parsed.indexes.some(
        (index) => index.table === foreignKey.table && index.columns[0] === foreignKey.column,
      );
      expect(
        inlineKey || leadingInConstraint || leadingInIndex,
        `${foreignKey.table}.${foreignKey.column} needs an index`,
      ).toBe(true);
    }
  });

  it('keep the indexes P9.02 names: the claim query, issue fingerprints, version history', () => {
    expect(parsed.indexes).toContainEqual({
      name: 'jobs_pool_state_not_before_idx',
      table: 'jobs',
      columns: ['pool', 'state', 'not_before'],
    });
    expect(parsed.indexes).toContainEqual({
      name: 'edit_versions_edit_id_created_at_idx',
      table: 'edit_versions',
      columns: ['edit_id', 'created_at'],
    });
    const fingerprint = tableNamed('issues').columns.find(
      (column) => column.name === 'fingerprint',
    );
    expect(fingerprint?.definition).toMatch(/\bUNIQUE\b/u);
  });

  it('leave uuid ids without a default, because the application writes UUID v7', () => {
    for (const table of parsed.tables) {
      for (const column of table.columns) {
        if (/^uuid(?!\[)/u.test(column.definition)) {
          expect(column.definition, `${table.name}.${column.name}`).not.toMatch(/\bDEFAULT\b/u);
        }
      }
    }
  });
});

describe('TypeScript table types', () => {
  it('list every table the migrations create, and no other', () => {
    expect(Object.keys(TABLE_COLUMNS).sort()).toEqual(
      parsed.tables.map((table) => table.name).sort(),
    );
  });

  it('list every column of every table, in migration order', () => {
    for (const table of parsed.tables) {
      expect(TABLE_COLUMNS[table.name as TableName], table.name).toEqual(
        table.columns.map((column) => column.name),
      );
    }
  });

  it('leave no column of the Database type out of TABLE_COLUMNS', () => {
    type MissingColumns = {
      [Table in TableName]: Exclude<keyof Database[Table], (typeof TABLE_COLUMNS)[Table][number]>;
    }[TableName];
    expectTypeOf<MissingColumns>().toBeNever();
  });
});

describe('closed vocabularies match the shared constants', () => {
  it.each<[string, string, readonly string[]]>([
    ['stations', 'name', STATION_NAMES],
    ['stations', 'state', STATION_STATES],
    ['station_events', 'from_state', STATION_STATES],
    ['station_events', 'to_state', STATION_STATES],
    ['station_events', 'event', STATION_EVENT_KINDS],
    ['notes', 'scope', NOTE_SCOPES],
    ['notes', 'topic', NOTE_TOPICS],
    ['feedback_events', 'station', STATION_NAMES],
    ['feedback_events', 'topic', NOTE_TOPICS],
    ['proposal_evals', 'station', STATION_NAMES],
    ['project_members', 'role', PROJECT_ROLES],
    ['projects', 'priority', PROJECT_PRIORITIES],
    ['agent_runs', 'role', AGENT_ROLES],
    ['agent_runs', 'outcome', ['changed', 'no-change', 'failed']],
    ['agent_usage', 'window', USAGE_WINDOW_KINDS],
    ['run_nodes', 'status', ['pending', 'running', 'done', 'failed', 'waiting-human', 'skipped']],
  ])('%s.%s', (table, column, expected) => {
    expect(vocabulary(table, column)).toEqual([...expected]);
  });

  it('limits format_versions.stations to the station names', () => {
    const check = tableNamed('format_versions').constraints.find((constraint) =>
      constraint.includes('stations <@'),
    );
    const names = [...(check ?? '').matchAll(/'([a-z-]+)'/gu)].map((match) => match[1]);
    expect(names).toEqual([...STATION_NAMES]);
  });

  it('ranks project priorities so ORDER BY priority DESC puts urgent first', () => {
    const ranks = PROJECT_PRIORITIES.map((priority) => PROJECT_PRIORITY_RANK[priority]);
    expect(ranks).toEqual([3, 2, 1, 0]);
    const jobsPriority = tableNamed('jobs').columns.find((column) => column.name === 'priority');
    expect(jobsPriority?.definition).toContain('CHECK (priority BETWEEN 0 AND 3)');
    expect(jobsPriority?.definition).toContain(`DEFAULT ${String(PROJECT_PRIORITY_RANK.normal)}`);
  });
});

describe('readMigrations', () => {
  /**
   * Runs `readMigrations` on a temp folder holding the given files.
   *
   * @param fileNames - Files to create, each with a trivial statement.
   * @returns What `readMigrations` returned.
   */
  function readFolder(fileNames: string[]): ReturnType<typeof readMigrations> {
    const directory = mkdtempSync(join(tmpdir(), 'cutwright-db-migrations-'));
    try {
      for (const fileName of fileNames) {
        writeFileSync(join(directory, fileName), 'CREATE TABLE t (id uuid PRIMARY KEY);\n');
      }
      return readMigrations(directory);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }

  it('reads versions and names and ignores files that are not SQL', () => {
    const migrations = readFolder(['0002_b.sql', '0001_a_b.sql', 'README.md']);
    expect(migrations.map(({ version, name }) => ({ version, name }))).toEqual([
      { version: 1, name: 'a_b' },
      { version: 2, name: 'b' },
    ]);
  });

  it.each([
    [['0001_a.sql', '0003_c.sql'], /expected 2/u],
    [['0001_a.sql', '0001_b.sql'], /expected 2/u],
    [['0002_a.sql'], /expected 1/u],
    [['1_a.sql'], /must look like/u],
    [['0001_Bad-Name.sql'], /must look like/u],
  ])('rejects %j', (fileNames, message) => {
    expect(() => readFolder(fileNames)).toThrow(message);
  });
});
