/**
 * A small reader for the DDL subset the migrations use, so unit tests can
 * check the migrations without a running Postgres. It is not a SQL
 * parser: it splits statements, checks quotes and parentheses balance,
 * and pulls out tables, columns, foreign keys, indexes and `IN (...)`
 * vocabularies. The live test (`live.test.ts`) is the real syntax check.
 */

/** One column of a `CREATE TABLE`. */
export interface SqlColumn {
  name: string;
  /** The definition after the name, for example `uuid NOT NULL REFERENCES users (id)`. */
  definition: string;
}

/** One `CREATE TABLE`. */
export interface SqlTable {
  name: string;
  columns: SqlColumn[];
  /** Table constraints such as `PRIMARY KEY (a, b)` and `CHECK (...)`. */
  constraints: string[];
}

/** One foreign key, inline or added by `ALTER TABLE`. */
export interface SqlForeignKey {
  table: string;
  column: string;
  references: string;
}

/** One `CREATE [UNIQUE] INDEX`. */
export interface SqlIndex {
  name: string;
  table: string;
  columns: string[];
}

/**
 * Removes `--` comments and splits SQL into statements at top-level
 * semicolons, failing on an unclosed quote, unbalanced parentheses or a
 * statement without its semicolon.
 *
 * @param sql - One migration file.
 * @returns The statements, trimmed, without their semicolons.
 */
export function splitStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let depth = 0;
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < sql.length; index += 1) {
    const character = sql[index] ?? '';
    if (quote !== null) {
      current += character;
      if (character === quote) {
        quote = null;
      }
      continue;
    }
    if (character === '-' && sql[index + 1] === '-') {
      const lineEnd = sql.indexOf('\n', index);
      index = lineEnd === -1 ? sql.length : lineEnd;
      current += '\n';
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
    } else if (character === '(') {
      depth += 1;
    } else if (character === ')') {
      depth -= 1;
      if (depth < 0) {
        throw new Error(`unbalanced ")" in: ${current.trim()}`);
      }
    } else if (character === ';' && depth === 0) {
      statements.push(current.trim());
      current = '';
      continue;
    }
    current += character;
  }
  if (quote !== null) {
    throw new Error(`unclosed ${quote} quote in: ${current.trim()}`);
  }
  if (depth !== 0) {
    throw new Error(`unbalanced "(" in: ${current.trim()}`);
  }
  if (current.trim() !== '') {
    throw new Error(`statement without a closing semicolon: ${current.trim()}`);
  }
  return statements;
}

/**
 * Splits text at top-level commas (commas inside parentheses or quotes
 * stay).
 *
 * @param text - A parenthesised list body.
 * @returns The parts, trimmed.
 */
export function splitTopLevel(text: string): string[] {
  const parts: string[] = [];
  let current = '';
  let depth = 0;
  let quote: "'" | '"' | null = null;
  for (const character of text) {
    if (quote !== null) {
      if (character === quote) {
        quote = null;
      }
    } else if (character === "'" || character === '"') {
      quote = character;
    } else if (character === '(') {
      depth += 1;
    } else if (character === ')') {
      depth -= 1;
    } else if (character === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
      continue;
    }
    current += character;
  }
  if (current.trim() !== '') {
    parts.push(current.trim());
  }
  return parts;
}

/**
 * Strips the double quotes of a quoted identifier.
 *
 * @param identifier - `name` or `"name"`.
 * @returns The bare name.
 */
export function unquote(identifier: string): string {
  return identifier.replace(/^"(.*)"$/u, '$1');
}

/** Table constraint keywords that start a non-column entry. */
const CONSTRAINT_START = /^(?:CHECK|PRIMARY\s+KEY|UNIQUE|CONSTRAINT|FOREIGN\s+KEY)\b/u;

/**
 * Reads one `CREATE TABLE name (...)` statement.
 *
 * @param statement - A statement from {@link splitStatements}.
 * @returns The table, or `undefined` for another statement kind.
 */
export function parseCreateTable(statement: string): SqlTable | undefined {
  const header = /^CREATE TABLE ("?[a-z_]+"?) \(/u.exec(statement);
  if (header?.[1] === undefined || !statement.endsWith(')')) {
    return undefined;
  }
  const body = statement.slice(header[0].length, -1);
  const columns: SqlColumn[] = [];
  const constraints: string[] = [];
  for (const entry of splitTopLevel(body)) {
    if (CONSTRAINT_START.test(entry)) {
      constraints.push(entry);
      continue;
    }
    const nameMatch = /^("[^"]+"|[a-z_][a-z0-9_]*)\s+([\s\S]*)$/u.exec(entry);
    if (nameMatch?.[1] === undefined || nameMatch[2] === undefined) {
      throw new Error(`cannot read column entry: ${entry}`);
    }
    columns.push({ name: unquote(nameMatch[1]), definition: nameMatch[2].replace(/\s+/gu, ' ') });
  }
  return { name: unquote(header[1]), columns, constraints };
}

/**
 * Reads one `CREATE [UNIQUE] INDEX name ON table (cols) [WHERE ...]`.
 *
 * @param statement - A statement from {@link splitStatements}.
 * @returns The index, or `undefined` for another statement kind.
 */
export function parseCreateIndex(statement: string): SqlIndex | undefined {
  const match = /^CREATE (?:UNIQUE )?INDEX ([a-z0-9_]+) ON ([a-z_]+) \(([^)]+)\)/u.exec(statement);
  if (match?.[1] === undefined || match[2] === undefined || match[3] === undefined) {
    return undefined;
  }
  return {
    name: match[1],
    table: match[2],
    columns: splitTopLevel(match[3]).map(unquote),
  };
}

/**
 * Reads one `ALTER TABLE t ADD CONSTRAINT n FOREIGN KEY (c) REFERENCES r (id)`.
 *
 * @param statement - A statement from {@link splitStatements}.
 * @returns The foreign key, or `undefined` for another statement kind.
 */
export function parseAlterForeignKey(statement: string): SqlForeignKey | undefined {
  const match =
    /^ALTER TABLE ([a-z_]+)\s+ADD CONSTRAINT [a-z_]+\s+FOREIGN KEY \(([a-z_]+)\) REFERENCES ([a-z_]+) \(/u.exec(
      statement,
    );
  if (match?.[1] === undefined || match[2] === undefined || match[3] === undefined) {
    return undefined;
  }
  return { table: match[1], column: match[2], references: match[3] };
}

/**
 * The table an inline `REFERENCES t (...)` column points at.
 *
 * @param column - A column from {@link parseCreateTable}.
 * @returns The referenced table, or `undefined` when the column has no
 * inline foreign key.
 */
export function inlineReference(column: SqlColumn): string | undefined {
  return /\bREFERENCES ([a-z_]+) \(/u.exec(column.definition)?.[1];
}

/**
 * The quoted string list of a `CHECK (<column> IN ('a', 'b'))` in a
 * column definition.
 *
 * @param column - A column from {@link parseCreateTable}.
 * @returns The allowed values in order, or `undefined` when the column has
 * no such check.
 */
export function inListValues(column: SqlColumn): string[] | undefined {
  const match = /CHECK \("?[a-z_]+"? IN \(([^)]*)\)\)/u.exec(column.definition);
  if (match?.[1] === undefined) {
    return undefined;
  }
  return splitTopLevel(match[1]).map((value) => value.replace(/^'(.*)'$/u, '$1'));
}
