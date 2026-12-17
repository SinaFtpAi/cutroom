import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';

import type { LoadFinding, LoadYamlResult } from '../src/index.js';
import {
  EditSchema,
  PresetSchema,
  WorkspaceSchema,
  loadYaml,
  loadYamlWithSchema,
} from '../src/index.js';

/**
 * Tests for YAML loading with locations and suggestions (task P1.04).
 *
 * The invalid fixtures under `tests/fixtures/invalid/` each produce exactly
 * one finding; the table below pins its code, line, column, key path and
 * suggestion. The remaining tests pin the expansion rules, the mapping of
 * every other zod issue kind, sorting, and the syntax-error paths using
 * inline documents.
 */
const invalidFixturesDirectory = fileURLToPath(
  new URL('../../../tests/fixtures/invalid/', import.meta.url),
);

/**
 * Reads one invalid fixture and returns its text.
 *
 * @param fileName - Fixture file name inside `tests/fixtures/invalid/`.
 * @returns The fixture text.
 */
function readInvalidFixture(fileName: string): string {
  return readFileSync(join(invalidFixturesDirectory, fileName), 'utf8');
}

/**
 * One fixture case: the schema it is loaded with and the single finding it
 * must produce.
 */
interface InvalidFixtureCase {
  fileName: string;
  schema: z.ZodType;
  env: Readonly<Record<string, string | undefined>>;
  code: string;
  line: number;
  column: number;
  keyPath: string | undefined;
  suggestion: string | undefined;
}

/**
 * The six invalid fixtures, one per code `CR-E1101` to `CR-E1106`.
 */
const invalidFixtureCases: InvalidFixtureCase[] = [
  {
    fileName: 'unknown-key.yaml',
    schema: WorkspaceSchema,
    env: {},
    code: 'CR-E1101',
    line: 7,
    column: 1,
    keyPath: 'fixture',
    suggestion: 'fixtures',
  },
  {
    fileName: 'wrong-type.yaml',
    schema: WorkspaceSchema,
    env: {},
    code: 'CR-E1102',
    line: 3,
    column: 11,
    keyPath: 'creators',
    suggestion: undefined,
  },
  {
    fileName: 'missing-required.yaml',
    schema: WorkspaceSchema,
    env: {},
    code: 'CR-E1103',
    line: 1,
    column: 1,
    keyPath: 'name',
    suggestion: undefined,
  },
  {
    fileName: 'invalid-enum.yaml',
    schema: PresetSchema,
    env: {},
    code: 'CR-E1104',
    line: 4,
    column: 11,
    keyPath: 'language.digits',
    suggestion: 'persian',
  },
  {
    fileName: 'syntax-error.yaml',
    schema: WorkspaceSchema,
    env: {},
    code: 'CR-E1105',
    line: 2,
    column: 1,
    keyPath: undefined,
    suggestion: undefined,
  },
  {
    fileName: 'env-not-allowed.yaml',
    schema: WorkspaceSchema,
    env: { STUDIO_NAME: 'studio' },
    code: 'CR-E1106',
    line: 2,
    column: 7,
    keyPath: 'name',
    suggestion: undefined,
  },
];

/**
 * A minimal valid workspace document as an array of lines.
 */
const validWorkspaceLines = [
  'version: 1',
  'name: studio',
  'creators:',
  '  - demo',
  'paths:',
  '  presets: presets',
  '  blocks: blocks',
];

/**
 * Joins YAML lines into a document with a trailing newline.
 *
 * @param lines - Document lines.
 * @returns The document text.
 */
function yamlDocument(lines: string[]): string {
  return [...lines, ''].join('\n');
}

/**
 * Unwraps a successful load result or fails the test with its findings.
 *
 * @param result - Load result to unwrap.
 * @returns The parsed data.
 */
function expectData<T>(result: LoadYamlResult<T>): T {
  if (!result.ok) {
    throw new Error(`expected a successful load, got ${JSON.stringify(result.findings)}`);
  }
  expect(result.findings).toEqual([]);
  return result.data;
}

/**
 * Unwraps the single finding of a failed load or fails the test.
 *
 * @param result - Load result expected to have exactly one finding.
 * @returns The single finding.
 */
function expectSingleFinding<T>(result: LoadYamlResult<T>): LoadFinding {
  if (result.ok) {
    throw new Error(`expected a failed load, got data ${JSON.stringify(result.data)}`);
  }
  expect(result.findings).toHaveLength(1);
  const foundFinding = result.findings[0];
  if (foundFinding === undefined) {
    throw new Error('expected exactly one finding');
  }
  return foundFinding;
}

describe('invalid fixtures', () => {
  for (const fixtureCase of invalidFixtureCases) {
    it(`produces exactly its expected finding for ${fixtureCase.fileName}`, () => {
      const fileLabel = `tests/fixtures/invalid/${fixtureCase.fileName}`;
      const result = loadYamlWithSchema(
        readInvalidFixture(fixtureCase.fileName),
        fixtureCase.schema,
        { file: fileLabel, env: fixtureCase.env },
      );
      const foundFinding = expectSingleFinding(result);
      expect(foundFinding.code).toBe(fixtureCase.code);
      expect(foundFinding.severity).toBe('error');
      expect(foundFinding.message.length).toBeGreaterThan(0);
      expect(foundFinding.hint.length).toBeGreaterThan(0);
      expect(foundFinding.location.file).toBe(fileLabel);
      expect(foundFinding.location.line).toBe(fixtureCase.line);
      expect(foundFinding.location.column).toBe(fixtureCase.column);
      expect(foundFinding.location.keyPath).toBe(fixtureCase.keyPath);
      if (fixtureCase.suggestion === undefined) {
        expect(foundFinding.data?.suggestion).toBeUndefined();
      } else {
        expect(foundFinding.data?.suggestion).toBe(fixtureCase.suggestion);
        expect(foundFinding.hint).toContain(fixtureCase.suggestion);
      }
    });
  }

  it('names the unknown key and its suggestion in the message and hint', () => {
    const result = loadYamlWithSchema(readInvalidFixture('unknown-key.yaml'), WorkspaceSchema, {
      file: 'unknown-key.yaml',
      env: {},
    });
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.message).toContain('fixture');
    expect(foundFinding.hint).toContain('fixtures');
  });

  it('names the missing variable for the environment fixture', () => {
    const result = loadYamlWithSchema(readInvalidFixture('env-not-allowed.yaml'), WorkspaceSchema, {
      file: 'env-not-allowed.yaml',
      env: { STUDIO_NAME: 'studio' },
    });
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.message).toContain('STUDIO_NAME');
    expect(foundFinding.data?.variable).toBe('STUDIO_NAME');
  });
});

describe('valid loading', () => {
  it('parses and validates a workspace document', () => {
    const result = loadYamlWithSchema(yamlDocument(validWorkspaceLines), WorkspaceSchema, {
      file: 'cutwright.workspace.yaml',
      env: {},
    });
    const data = expectData(result);
    expect(data.name).toBe('studio');
    expect(data.creators).toEqual(['demo']);
    expect(data.paths.presets).toBe('presets');
  });

  it('records value locations by key path on a successful load', () => {
    const result = loadYamlWithSchema(yamlDocument(validWorkspaceLines), WorkspaceSchema, {
      file: 'cutwright.workspace.yaml',
      env: {},
    });
    expectData(result);
    if (!result.ok) {
      throw new Error('expected a successful load');
    }
    expect(result.locations.name?.line).toBe(2);
    expect(result.locations.name?.column).toBe(7);
    expect(result.locations['creators[0]']?.line).toBe(4);
    expect(result.locations['paths.presets']?.line).toBe(6);
  });

  it('loads with the default options when none are given', () => {
    const result = loadYamlWithSchema(yamlDocument(validWorkspaceLines), WorkspaceSchema);
    expect(expectData(result).name).toBe('studio');
    const parsed = loadYaml('fixtures: plain/path\n');
    expect(parsed.findings).toEqual([]);
    expect(parsed.data).toEqual({ fixtures: 'plain/path' });
  });

  it('narrows the result type on the ok flag', () => {
    const result = loadYamlWithSchema(yamlDocument(validWorkspaceLines), WorkspaceSchema, {
      env: {},
    });
    expectTypeOf(result.ok).toEqualTypeOf<boolean>();
    if (result.ok) {
      expectTypeOf(result.data.name).toEqualTypeOf<string>();
    }
  });

  it('parses without a schema and expands allowed environment values', () => {
    const parsed = loadYaml(
      yamlDocument([
        'fixtures: ${CUTWRIGHT_FIXTURES}/clips',
        'paths:',
        '  presets: ${PRESETS_DIR}',
      ]),
      { env: { CUTWRIGHT_FIXTURES: '/srv/fixtures', PRESETS_DIR: 'shared/presets' } },
    );
    expect(parsed.findings).toEqual([]);
    expect(parsed.data).toEqual({
      fixtures: '/srv/fixtures/clips',
      paths: { presets: 'shared/presets' },
    });
  });

  it('resolves a valid alias while keeping the use-site location', () => {
    const result = loadYamlWithSchema(
      yamlDocument([
        'version: 1',
        'name: &studioName studio',
        'creators:',
        '  - *studioName',
        'paths:',
        '  presets: presets',
        '  blocks: blocks',
      ]),
      WorkspaceSchema,
      { file: 'cutwright.workspace.yaml', env: {} },
    );
    expect(expectData(result).creators).toEqual(['studio']);
  });

  it('expands a shared anchored collection once for every use site', () => {
    const parsed = loadYaml(
      yamlDocument([
        'first: &sharedList [one]',
        'second: *sharedList',
        'third: *sharedList',
        'primary: &sharedRecord',
        '  name: studio',
        'again: *sharedRecord',
        'onceMore: *sharedRecord',
      ]),
      { env: {} },
    );
    expect(parsed.findings).toEqual([]);
    expect(parsed.data).toEqual({
      first: ['one'],
      second: ['one'],
      third: ['one'],
      primary: { name: 'studio' },
      again: { name: 'studio' },
      onceMore: { name: 'studio' },
    });
  });
});

describe('environment expansion', () => {
  it('expands fixtures and paths values in a workspace file', () => {
    const result = loadYamlWithSchema(
      yamlDocument([
        'version: 1',
        'name: studio',
        'fixtures: ${CUTWRIGHT_FIXTURES}',
        'creators:',
        '  - demo',
        'paths:',
        '  presets: ${PRESETS_DIR}',
        '  blocks: blocks',
      ]),
      WorkspaceSchema,
      {
        file: 'cutwright.workspace.yaml',
        env: { CUTWRIGHT_FIXTURES: '/srv/fixtures', PRESETS_DIR: 'shared/presets' },
      },
    );
    const data = expectData(result);
    expect(data.fixtures).toBe('/srv/fixtures');
    expect(data.paths.presets).toBe('shared/presets');
  });

  it('expands an anchored object at an allowed site and rejects it at a disallowed alias site', () => {
    const parsed = loadYaml(yamlDocument(['fixtures: &shared', '  v: ${ROOT}', 'other: *shared']), {
      file: 'alias.yaml',
      env: { ROOT: '/srv' },
    });
    expect(parsed.data).toEqual({ fixtures: { v: '/srv' }, other: { v: '${ROOT}' } });
    expect(parsed.findings).toHaveLength(1);
    const foundFinding = parsed.findings[0];
    expect(foundFinding?.code).toBe('CR-E1106');
    expect(foundFinding?.data?.variable).toBe('ROOT');
    expect(foundFinding?.location.keyPath).toBe('other.v');
    expect(foundFinding?.location.line).toBe(3);
    expect(foundFinding?.location.column).toBe(8);
  });

  it('rejects an anchored object at a disallowed site and still expands it at an allowed alias site', () => {
    const parsed = loadYaml(yamlDocument(['other: &shared', '  v: ${ROOT}', 'fixtures: *shared']), {
      file: 'alias.yaml',
      env: { ROOT: '/srv' },
    });
    expect(parsed.data).toEqual({ other: { v: '${ROOT}' }, fixtures: { v: '/srv' } });
    expect(parsed.findings).toHaveLength(1);
    const foundFinding = parsed.findings[0];
    expect(foundFinding?.code).toBe('CR-E1106');
    expect(foundFinding?.data?.variable).toBe('ROOT');
    expect(foundFinding?.location.keyPath).toBe('other.v');
    expect(foundFinding?.location.line).toBe(2);
    expect(foundFinding?.location.column).toBe(6);
  });

  it('reports a missing variable at every allowed alias site', () => {
    const parsed = loadYaml(
      yamlDocument(['fixtures: &shared', '  v: ${MISSING}', 'paths:', '  presets: *shared']),
      { file: 'alias.yaml', env: {} },
    );
    expect(parsed.data).toEqual({
      fixtures: { v: '${MISSING}' },
      paths: { presets: { v: '${MISSING}' } },
    });
    expect(parsed.findings.map((foundFinding) => foundFinding.code)).toEqual([
      'CR-E1106',
      'CR-E1106',
    ]);
    expect(parsed.findings.map((foundFinding) => foundFinding.location.keyPath)).toEqual([
      'fixtures.v',
      'paths.presets.v',
    ]);
    expect(parsed.findings.map((foundFinding) => foundFinding.location.line)).toEqual([2, 4]);
  });

  it('guards self-referential aliases while still expanding per site', () => {
    const parsed = loadYaml(
      yamlDocument(['primary: &shared', '  label: ${ROOT}', '  self: *shared', 'again: *shared']),
      { file: 'alias.yaml', env: { ROOT: '/srv' } },
    );
    expect(parsed.findings.map((foundFinding) => foundFinding.location.keyPath)).toEqual([
      'primary.label',
      'again.label',
    ]);
    const data = parsed.data as {
      primary: { label: string; self: unknown };
      again: { label: string; self: unknown };
    };
    expect(data.primary.self).toBe(data.primary);
    expect(data.again.self).toBe(data.again);
  });

  it('expands every variable in one allowed string', () => {
    const parsed = loadYaml('fixtures: ${ROOT}/clips/${KIND}\n', {
      env: { ROOT: '/srv', KIND: 'reels' },
    });
    expect(parsed.findings).toEqual([]);
    expect(parsed.data).toEqual({ fixtures: '/srv/clips/reels' });
  });

  it('reports each missing variable in an allowed string', () => {
    const result = loadYamlWithSchema(
      yamlDocument([
        'version: 1',
        'name: studio',
        'fixtures: ${ROOT}/clips/${KIND}',
        'creators:',
        '  - demo',
        'paths:',
        '  presets: presets',
        '  blocks: blocks',
      ]),
      WorkspaceSchema,
      { file: 'cutwright.workspace.yaml', env: {} },
    );
    expect(result.ok).toBe(false);
    expect(result.findings.map((foundFinding) => foundFinding.code)).toEqual([
      'CR-E1106',
      'CR-E1106',
    ]);
    expect(result.findings.map((foundFinding) => foundFinding.data?.variable)).toEqual([
      'ROOT',
      'KIND',
    ]);
    expect(result.findings[0]?.location.keyPath).toBe('fixtures');
  });

  it('never prints an environment value in a finding', () => {
    const secretValue = 's3cr3t-value-that-must-not-leak';
    const result = loadYamlWithSchema(
      yamlDocument([
        'version: 1',
        'name: ${STUDIO_NAME}',
        'creators:',
        '  - demo',
        'paths:',
        '  presets: presets',
        '  blocks: blocks',
      ]),
      WorkspaceSchema,
      { file: 'cutwright.workspace.yaml', env: { STUDIO_NAME: secretValue } },
    );
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1106');
    expect(JSON.stringify(result.findings)).not.toContain(secretValue);
  });

  it('rejects expansion inside a list item', () => {
    const result = loadYamlWithSchema(
      yamlDocument([
        'version: 1',
        'name: studio',
        'creators:',
        '  - ${CREATOR}',
        'paths:',
        '  presets: presets',
        '  blocks: blocks',
      ]),
      WorkspaceSchema,
      { file: 'cutwright.workspace.yaml', env: { CREATOR: 'demo' } },
    );
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1106');
    expect(foundFinding.location.keyPath).toBe('creators[0]');
    expect(foundFinding.location.line).toBe(4);
  });

  it('honours an explicit empty list of allowed key paths', () => {
    const result = loadYamlWithSchema(
      yamlDocument([
        'version: 1',
        'name: studio',
        'fixtures: ${CUTWRIGHT_FIXTURES}',
        'creators:',
        '  - demo',
        'paths:',
        '  presets: presets',
        '  blocks: blocks',
      ]),
      WorkspaceSchema,
      {
        file: 'cutwright.workspace.yaml',
        env: { CUTWRIGHT_FIXTURES: '/srv/fixtures' },
        envAllowedKeyPaths: [],
      },
    );
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1106');
    expect(foundFinding.location.keyPath).toBe('fixtures');
  });

  it('treats a set but empty variable as set and lets the schema judge the result', () => {
    const result = loadYamlWithSchema(
      yamlDocument([
        'version: 1',
        'name: studio',
        'fixtures: ${CUTWRIGHT_FIXTURES}',
        'creators:',
        '  - demo',
        'paths:',
        '  presets: presets',
        '  blocks: blocks',
      ]),
      WorkspaceSchema,
      { file: 'cutwright.workspace.yaml', env: { CUTWRIGHT_FIXTURES: '' } },
    );
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1104');
    expect(foundFinding.location.keyPath).toBe('fixtures');
  });
});

describe('unknown keys', () => {
  it('suggests a key inside an optional nested object', () => {
    const result = loadYamlWithSchema(
      yamlDocument([
        'version: 1',
        'format:',
        '  width: 1080',
        '  height: 1920',
        '  heigth: 1920',
        '  fps: 30',
        '  export: reel',
      ]),
      PresetSchema,
      { file: 'preset.yaml', env: {} },
    );
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1101');
    expect(foundFinding.location.keyPath).toBe('format.heigth');
    expect(foundFinding.location.line).toBe(5);
    expect(foundFinding.location.column).toBe(3);
    expect(foundFinding.data?.suggestion).toBe('height');
  });

  it('suggests a key inside a list item object', () => {
    const result = loadYamlWithSchema(
      yamlDocument([
        'version: 1',
        'kind: reel',
        'preset: demo/reel',
        'title: A test title',
        'sources:',
        '  - id: A',
        '    path: footage/a.mov',
        '    patth: footage/a.mov',
      ]),
      EditSchema,
      { file: 'edit.yaml', env: {} },
    );
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1101');
    expect(foundFinding.location.keyPath).toBe('sources[0].patth');
    expect(foundFinding.location.line).toBe(8);
    expect(foundFinding.data?.suggestion).toBe('path');
  });

  it('suggests a key inside an object reached through a union', () => {
    const result = loadYamlWithSchema(
      yamlDocument([
        'version: 1',
        'kind: reel',
        'preset: demo/reel',
        'title: A test title',
        'sources:',
        '  - id: A',
        '    path: footage/a.mov',
        'export:',
        '  - presett: feed45',
      ]),
      EditSchema,
      { file: 'edit.yaml', env: {} },
    );
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1101');
    expect(foundFinding.location.keyPath).toBe('export[0].presett');
    expect(foundFinding.location.line).toBe(9);
    expect(foundFinding.data?.suggestion).toBe('preset');
  });

  it('suggests a key inside a record value object', () => {
    const schema = z.strictObject({
      items: z.record(z.string(), z.strictObject({ width: z.number() })),
    });
    const result = loadYamlWithSchema(
      yamlDocument(['items:', '  main:', '    width: 3', '    widht: 3']),
      schema,
      { file: 'record.yaml', env: {} },
    );
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1101');
    expect(foundFinding.location.keyPath).toBe('items.main.widht');
    expect(foundFinding.data?.suggestion).toBe('width');
  });

  it('suggests a key inside a tuple element object', () => {
    const schema = z.strictObject({
      pair: z.tuple([z.string(), z.strictObject({ highlight: z.string() })]),
    });
    const result = loadYamlWithSchema(
      yamlDocument(['pair:', '  - band', '  - highlight: blue', '    highligt: blue']),
      schema,
      { file: 'tuple.yaml', env: {} },
    );
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1101');
    expect(foundFinding.location.keyPath).toBe('pair[1].highligt');
    expect(foundFinding.data?.suggestion).toBe('highlight');
  });

  it('suggests a key inside a nullable object', () => {
    const schema = z.strictObject({
      child: z.strictObject({ width: z.number() }).nullable(),
    });
    const result = loadYamlWithSchema('child:\n  width: 1\n  widht: 1\n', schema, {
      env: {},
    });
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1101');
    expect(foundFinding.data?.suggestion).toBe('width');
  });

  it('suggests a key inside an object with a default', () => {
    const schema = z.strictObject({
      child: z.strictObject({ width: z.number() }).default({ width: 1 }),
    });
    const result = loadYamlWithSchema('child:\n  width: 1\n  widht: 1\n', schema, {
      env: {},
    });
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1101');
    expect(foundFinding.data?.suggestion).toBe('width');
  });
});

describe('schema issue mapping', () => {
  it('maps a nested wrong type to CR-E1102 at the value', () => {
    const result = loadYamlWithSchema(
      yamlDocument([
        'version: 1',
        'format:',
        '  width: wide',
        '  height: 1920',
        '  fps: 30',
        '  export: reel',
      ]),
      PresetSchema,
      { file: 'preset.yaml', env: {} },
    );
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1102');
    expect(foundFinding.location.keyPath).toBe('format.width');
    expect(foundFinding.location.line).toBe(3);
    expect(foundFinding.location.column).toBe(10);
  });

  it('maps a nested missing key to CR-E1103 at the parent object', () => {
    // A preset layer may omit nested keys (inheritance fills them), so
    // the complete-when-present workspace paths object carries this
    // mapping case now.
    const result = loadYamlWithSchema(
      yamlDocument(['version: 1', 'name: studio', 'creators: []', 'paths:', '  blocks: blocks']),
      WorkspaceSchema,
      { file: 'cutwright.workspace.yaml', env: {} },
    );
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1103');
    expect(foundFinding.location.keyPath).toBe('paths.presets');
    expect(foundFinding.location.line).toBe(5);
    expect(foundFinding.location.column).toBe(3);
    expect(foundFinding.hint).toContain('presets');
  });

  it('maps a missing tuple element to CR-E1103 at the pair', () => {
    const result = loadYamlWithSchema(
      yamlDocument([
        'version: 1',
        'cut:',
        '  gap_s: [0.12]',
        '  chapter_gap_s: [0.3, 0.4]',
        '  handle_in_s: 0.1',
        '  handle_out_s: 0.2',
        '  silence_db: -40',
        '  silence_min_s: 0.12',
        '  join_fade_s: 0.008',
        '  setup_atempo: 1.0',
      ]),
      PresetSchema,
      { file: 'preset.yaml', env: {} },
    );
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1103');
    expect(foundFinding.location.keyPath).toBe('cut.gap_s[1]');
    expect(foundFinding.location.line).toBe(3);
  });

  it('maps a missing root tuple element to CR-E1103 at the index', () => {
    const schema = z.tuple([z.number(), z.number()]);
    const result = loadYamlWithSchema('- 1\n', schema, { env: {} });
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1103');
    expect(foundFinding.location.keyPath).toBe('[1]');
    expect(foundFinding.hint).toContain('index 1');
  });

  it('maps an explicit null to CR-E1102, not to missing', () => {
    const lines = [...validWorkspaceLines];
    lines[1] = 'name:';
    const result = loadYamlWithSchema(yamlDocument(lines), WorkspaceSchema, { env: {} });
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1102');
    expect(foundFinding.location.keyPath).toBe('name');
    expect(foundFinding.location.line).toBe(2);
  });

  it('maps an enum value with no near match to CR-E1104 without a suggestion', () => {
    const result = loadYamlWithSchema(
      yamlDocument([
        'version: 1',
        'language:',
        '  ui: fa',
        '  digits: banana',
        '  latin_terms: latin',
      ]),
      PresetSchema,
      { file: 'preset.yaml', env: {} },
    );
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1104');
    expect(foundFinding.data?.suggestions).toEqual([]);
    expect(foundFinding.hint).toContain('persian');
    expect(foundFinding.hint).toContain('latin');
  });

  it('maps a non-string enum input to CR-E1104 without a suggestion', () => {
    const result = loadYamlWithSchema(
      yamlDocument(['version: 1', 'language:', '  ui: fa', '  digits: 42', '  latin_terms: latin']),
      PresetSchema,
      { file: 'preset.yaml', env: {} },
    );
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1104');
    expect(foundFinding.data?.suggestions).toEqual([]);
  });

  it('maps a wrong literal version to CR-E1104 listing the allowed value', () => {
    const lines = [...validWorkspaceLines];
    lines[0] = 'version: 2';
    const result = loadYamlWithSchema(yamlDocument(lines), WorkspaceSchema, { env: {} });
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1104');
    expect(foundFinding.location.keyPath).toBe('version');
    expect(foundFinding.hint).toContain('1');
  });

  it('maps an out-of-range number to CR-E1104', () => {
    const result = loadYamlWithSchema(
      yamlDocument([
        'version: 1',
        'format:',
        '  width: 0',
        '  height: 1920',
        '  fps: 30',
        '  export: reel',
      ]),
      PresetSchema,
      { file: 'preset.yaml', env: {} },
    );
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1104');
    expect(foundFinding.location.keyPath).toBe('format.width');
  });

  it('maps a custom refinement failure at a nested path to CR-E1104', () => {
    const result = loadYamlWithSchema(
      yamlDocument([
        'version: 1',
        'kind: reel',
        'preset: demo/reel',
        'title: A test title',
        'sources:',
        '  - id: A',
        '    path: footage/a.mov',
        'cues:',
        '  - block: series/counter',
        '    at: {}',
        '    layer: back',
      ]),
      EditSchema,
      { file: 'edit.yaml', env: {} },
    );
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1104');
    expect(foundFinding.location.keyPath).toBe('cues[0].at');
    expect(foundFinding.location.line).toBe(10);
    expect(foundFinding.location.column).toBe(9);
  });

  it('maps a custom refinement failure at the root to CR-E1104 at line one', () => {
    const schema = z
      .strictObject({ mode: z.string().optional() })
      .refine((value) => value.mode !== undefined, { error: 'Need a mode.' });
    const result = loadYamlWithSchema('other: x\n', schema, { file: 'root.yaml', env: {} });
    expect(result.ok).toBe(false);
    const codes = result.findings.map((foundFinding) => foundFinding.code);
    expect(codes).toContain('CR-E1104');
    const refinementFinding = result.findings.find(
      (foundFinding) => foundFinding.code === 'CR-E1104',
    );
    expect(refinementFinding?.location.line).toBe(1);
    expect(refinementFinding?.location.column).toBe(1);
    expect(refinementFinding?.location.keyPath).toBeUndefined();
    expect(refinementFinding?.message).toBe('Need a mode.');
  });

  it('maps a record value reached through a numeric-like key', () => {
    const schema = z.strictObject({ counts: z.record(z.string(), z.number()) });
    const result = loadYamlWithSchema('counts:\n  1: one\n  two: 2\n', schema, { env: {} });
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1102');
    expect(foundFinding.location.keyPath).toBe('counts.1');
    expect(foundFinding.location.line).toBe(2);
  });
});

describe('union issue mapping', () => {
  const unionSchema = z.strictObject({
    mode: z.union([z.literal('auto'), z.array(z.string())]),
  });

  it('maps a wrongly typed union input to CR-E1102 with the expected shapes', () => {
    const result = loadYamlWithSchema('mode: 5\n', unionSchema, { env: {} });
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1102');
    expect(foundFinding.location.keyPath).toBe('mode');
    expect(foundFinding.message).toContain('auto');
    expect(foundFinding.message).toContain('array');
  });

  it('maps a wrong string union input to CR-E1104', () => {
    const result = loadYamlWithSchema('mode: manuel\n', unionSchema, { env: {} });
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1104');
    expect(foundFinding.location.keyPath).toBe('mode');
  });

  it('maps a multiple-match union issue to CR-E1104', () => {
    // A plain union accepts the first matching branch; an xor reports
    // the multiple-match invalid_union issue with no branch failures.
    const schema = z.strictObject({
      mode: z.xor([z.string(), z.string().min(1)]),
    });
    const result = loadYamlWithSchema('mode: auto\n', schema, { env: {} });
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1104');
    expect(foundFinding.location.keyPath).toBe('mode');
  });

  it('suggests an unknown key found through a nested union', () => {
    const schema = z.strictObject({
      child: z.union([
        z.union([z.strictObject({ width: z.number() }), z.strictObject({ height: z.number() })]),
        z.strictObject({ depth: z.number() }),
      ]),
    });
    const result = loadYamlWithSchema('child:\n  width: 1\n  widht: 1\n', schema, {
      env: {},
    });
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1101');
    expect(foundFinding.location.keyPath).toBe('child.widht');
    expect(foundFinding.data?.suggestion).toBe('width');
  });

  it('describes a numeric literal expectation in a union message', () => {
    const schema = z.strictObject({
      mode: z.union([z.literal(1), z.array(z.string())]),
    });
    const result = loadYamlWithSchema('mode: true\n', schema, { env: {} });
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1102');
    expect(foundFinding.message).toContain('1');
    expect(foundFinding.message).toContain('array');
  });

  it('falls back to the generic union finding when object keys are each allowed somewhere', () => {
    const schema = z.strictObject({
      child: z.union([
        z.strictObject({ width: z.number() }),
        z.strictObject({ height: z.number() }),
      ]),
    });
    const result = loadYamlWithSchema('child:\n  width: 1\n  height: 2\n', schema, {
      env: {},
    });
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1102');
    expect(foundFinding.location.keyPath).toBe('child');
  });
});

describe('sorting', () => {
  it('reports every issue sorted by line', () => {
    const result = loadYamlWithSchema(
      yamlDocument([
        'version: 2',
        'name: ${STUDIO_NAME}',
        'boguskey: 1',
        'creators: demo',
        'paths:',
        '  presets: presets',
        '  blocks: blocks',
      ]),
      WorkspaceSchema,
      { file: 'cutwright.workspace.yaml', env: { STUDIO_NAME: 'studio' } },
    );
    expect(result.ok).toBe(false);
    expect(result.findings.map((foundFinding) => foundFinding.location.line)).toEqual([1, 2, 3, 4]);
    expect(result.findings.map((foundFinding) => foundFinding.code)).toEqual([
      'CR-E1104',
      'CR-E1106',
      'CR-E1101',
      'CR-E1102',
    ]);
  });

  it('breaks same-position ties by key path', () => {
    const result = loadYamlWithSchema(
      yamlDocument(['version: 1', 'paths:', '  presets: presets', '  blocks: blocks']),
      WorkspaceSchema,
      { file: 'cutwright.workspace.yaml', env: {} },
    );
    expect(result.ok).toBe(false);
    expect(result.findings.map((foundFinding) => foundFinding.location.keyPath)).toEqual([
      'creators',
      'name',
    ]);
    expect(result.findings.map((foundFinding) => foundFinding.code)).toEqual([
      'CR-E1103',
      'CR-E1103',
    ]);
  });

  it('breaks same-position and same-key ties by code', () => {
    const result = loadYamlWithSchema(
      yamlDocument([
        'version: 1',
        'language:',
        '  ui: fa',
        '  digits: ${DIGITS}',
        '  latin_terms: latin',
      ]),
      PresetSchema,
      { file: 'preset.yaml', env: { DIGITS: 'persian' } },
    );
    expect(result.ok).toBe(false);
    expect(result.findings.map((foundFinding) => foundFinding.code)).toEqual([
      'CR-E1104',
      'CR-E1106',
    ]);
    expect(result.findings[0]?.location.line).toBe(4);
    expect(result.findings[1]?.location.line).toBe(4);
  });

  it('keeps fully tied findings in their original order', () => {
    const parsed = loadYaml('fixtures: ${FIRST}/${SECOND}/${THIRD}\n', { env: {} });
    expect(parsed.findings.map((foundFinding) => foundFinding.data?.variable)).toEqual([
      'FIRST',
      'SECOND',
      'THIRD',
    ]);
  });
});

describe('syntax errors and degenerate documents', () => {
  it('reports a tab indentation error at the parser position', () => {
    const result = loadYamlWithSchema('version: 1\n\tname: studio\n', WorkspaceSchema, {
      file: 'cutwright.workspace.yaml',
      env: {},
    });
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1105');
    expect(foundFinding.location.line).toBe(2);
    expect(foundFinding.location.column).toBe(1);
    expect(foundFinding.location.keyPath).toBeUndefined();
  });

  it('reports every parser error when several are found', () => {
    const result = loadYamlWithSchema('version: 1\nname: studio\n- oops\n', WorkspaceSchema, {
      file: 'cutwright.workspace.yaml',
      env: {},
    });
    expect(result.ok).toBe(false);
    expect(result.findings.length).toBeGreaterThan(1);
    for (const foundFinding of result.findings) {
      expect(foundFinding.code).toBe('CR-E1105');
    }
  });

  it('reports an unresolved alias at the alias position', () => {
    const result = loadYamlWithSchema(
      yamlDocument([
        'version: 1',
        'name: *missing',
        'creators:',
        '  - demo',
        'paths:',
        '  presets: presets',
        '  blocks: blocks',
      ]),
      WorkspaceSchema,
      { file: 'cutwright.workspace.yaml', env: {} },
    );
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1105');
    expect(foundFinding.location.line).toBe(2);
    expect(foundFinding.location.column).toBe(7);
    expect(foundFinding.message).toContain('missing');
  });

  it('reports an excessive alias count instead of expanding it', () => {
    const bombLines = ['a0: &a0 [x]'];
    for (let index = 1; index < 12; index += 1) {
      bombLines.push(
        `a${String(index)}: &a${String(index)} [*a${String(index - 1)}, *a${String(index - 1)}]`,
      );
    }
    const parsed = loadYaml(yamlDocument(bombLines), { env: {} });
    expect(parsed.data).toBeUndefined();
    expect(parsed.findings).toHaveLength(1);
    expect(parsed.findings[0]?.code).toBe('CR-E1105');
    expect(parsed.findings[0]?.location.line).toBe(1);
    expect(parsed.findings[0]?.location.column).toBe(1);
  });

  it('reports an empty document as a wrong type at line one', () => {
    const result = loadYamlWithSchema('', WorkspaceSchema, {
      file: 'cutwright.workspace.yaml',
      env: {},
    });
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1102');
    expect(foundFinding.location.line).toBe(1);
    expect(foundFinding.location.column).toBe(1);
    expect(foundFinding.location.keyPath).toBeUndefined();
  });

  it('reports a scalar root document as a wrong type at line one', () => {
    const result = loadYamlWithSchema('42\n', WorkspaceSchema, {
      file: 'cutwright.workspace.yaml',
      env: {},
    });
    const foundFinding = expectSingleFinding(result);
    expect(foundFinding.code).toBe('CR-E1102');
    expect(foundFinding.location.line).toBe(1);
    expect(foundFinding.location.column).toBe(1);
  });

  it('returns undefined data from parse-only loading on a syntax error', () => {
    const parsed = loadYaml('version: 1\n\tname: studio\n', { env: {} });
    expect(parsed.data).toBeUndefined();
    expect(parsed.findings.map((foundFinding) => foundFinding.code)).toEqual(['CR-E1105']);
  });
});
