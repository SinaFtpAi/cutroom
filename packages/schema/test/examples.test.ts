import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { LoadYamlResult } from '../src/index.js';
import {
  EditSchema,
  PresetSchema,
  WorkspaceSchema,
  loadYaml,
  loadYamlWithSchema,
} from '../src/index.js';

/**
 * Tests for the minimal examples and the invalid fixtures (task P1.05).
 *
 * Every YAML file under `examples/reel-min/` and `examples/story-min/`
 * must validate with its schema, carry the yaml-language-server schema
 * comment where a schema exists, and reference no media. Every fixture
 * under `tests/fixtures/invalid/` must be rejected, so a new fixture
 * cannot land without an expectation here.
 */
const examplesDirectory = fileURLToPath(new URL('../../../examples/', import.meta.url));
const invalidFixturesDirectory = fileURLToPath(
  new URL('../../../tests/fixtures/invalid/', import.meta.url),
);
const schemasDirectory = fileURLToPath(new URL('../../../schemas/', import.meta.url));

/**
 * Reads one repository file relative to the examples directory.
 *
 * @param relativePath - Path below `examples/`.
 * @returns The file text.
 */
function readExampleFile(relativePath: string): string {
  return readFileSync(join(examplesDirectory, relativePath), 'utf8');
}

/**
 * Lists every file below one example directory, relative to `examples/`.
 *
 * @param directory - Example directory name below `examples/`.
 * @returns Sorted relative paths of all files in the example.
 */
function listExampleFiles(directory: string): string[] {
  const found: string[] = [];
  /**
   * Walks one directory depth-first collecting file paths.
   *
   * @param relativeDirectory - Directory to walk, relative to `examples/`.
   */
  function walk(relativeDirectory: string): void {
    for (const entry of readdirSync(join(examplesDirectory, relativeDirectory), {
      withFileTypes: true,
    })) {
      const relativePath = `${relativeDirectory}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(relativePath);
      } else {
        found.push(relativePath);
      }
    }
  }
  walk(directory);
  return found.sort();
}

/**
 * Unwraps a successful load result or fails the test with its findings.
 *
 * @param result - Load result to unwrap.
 * @param label - File label used in the failure message.
 * @returns The parsed data.
 */
function expectData<T>(result: LoadYamlResult<T>, label: string): T {
  if (!result.ok) {
    throw new Error(`expected ${label} to validate, got ${JSON.stringify(result.findings)}`);
  }
  expect(result.findings).toEqual([]);
  return result.data;
}

/**
 * One minimal example: its directory, creator and schema comment paths.
 */
interface ExampleCase {
  directory: string;
  kind: 'reel' | 'story';
  creatorId: string;
  presetPath: string;
  presetFile: string;
  extendsValue: string;
  exportName: string;
  files: string[];
}

/**
 * The two minimal examples, one per edit kind.
 */
const exampleCases: ExampleCase[] = [
  {
    directory: 'reel-min',
    kind: 'reel',
    creatorId: 'demo',
    presetPath: 'demo/reel',
    presetFile: 'presets/demo/reel.yaml',
    extendsValue: 'base/reel',
    exportName: 'reel',
    files: [
      'reel-min/blocks/registry/pop/block.yaml',
      'reel-min/blocks/registry/pop/compositions/components/pop.html',
      'reel-min/cutwright.workspace.yaml',
      'reel-min/edit.yaml',
      'reel-min/presets/demo/reel.yaml',
      'reel-min/script.yaml',
    ],
  },
  {
    directory: 'story-min',
    kind: 'story',
    creatorId: 'demo',
    presetPath: 'demo/story',
    presetFile: 'presets/demo/story.yaml',
    extendsValue: 'base/story',
    exportName: 'story',
    files: [
      'story-min/cutwright.workspace.yaml',
      'story-min/edit.yaml',
      'story-min/presets/demo/story.yaml',
      'story-min/script.yaml',
    ],
  },
];

/**
 * The schema comment each example file must start with, by file name.
 * Paths are relative to the file carrying the comment so editor
 * language servers resolve them from any checkout location.
 *
 * @param fileName - File name below the example directory.
 * @returns The expected first line, or `undefined` for `script.yaml`,
 *   which has no schema in `plan/architecture.md` section 3.
 */
function expectedSchemaComment(fileName: string): string | undefined {
  if (fileName === 'cutwright.workspace.yaml') {
    return '# yaml-language-server: $schema=../../schemas/workspace.schema.json';
  }
  if (fileName === 'edit.yaml') {
    return '# yaml-language-server: $schema=../../schemas/edit.schema.json';
  }
  if (fileName.endsWith('.yaml') && fileName.startsWith('presets/')) {
    return '# yaml-language-server: $schema=../../../schemas/preset.schema.json';
  }
  return undefined;
}

describe('minimal examples', () => {
  for (const exampleCase of exampleCases) {
    describe(exampleCase.directory, () => {
      it('contains exactly the expected YAML files and no media', () => {
        expect(listExampleFiles(exampleCase.directory)).toEqual(exampleCase.files);
      });

      it('validates its workspace, preset and edit files', () => {
        const workspace = expectData(
          loadYamlWithSchema(
            readExampleFile(`${exampleCase.directory}/cutwright.workspace.yaml`),
            WorkspaceSchema,
            { file: `${exampleCase.directory}/cutwright.workspace.yaml`, env: {} },
          ),
          'workspace',
        );
        expect(workspace.creators).toEqual([exampleCase.creatorId]);
        expect(workspace.paths.presets).toBe('presets');
        expect(workspace.paths.blocks).toBe('blocks');

        const preset = expectData(
          loadYamlWithSchema(
            readExampleFile(`${exampleCase.directory}/${exampleCase.presetFile}`),
            PresetSchema,
            { file: `${exampleCase.directory}/${exampleCase.presetFile}`, env: {} },
          ),
          'preset',
        );
        expect(preset.extends).toBe(exampleCase.extendsValue);
        expect(preset.creator?.id).toBe(exampleCase.creatorId);

        const edit = expectData(
          loadYamlWithSchema(readExampleFile(`${exampleCase.directory}/edit.yaml`), EditSchema, {
            file: `${exampleCase.directory}/edit.yaml`,
            env: {},
          }),
          'edit',
        );
        expect(edit.kind).toBe(exampleCase.kind);
        expect(edit.preset).toBe(exampleCase.presetPath);
        expect(edit.title.trim()).not.toBe('');
        expect(edit.sources).toHaveLength(1);
        expect(edit.sources[0]?.id).toBe('A');
        expect(edit.script).toBe('script.yaml');
        const segments = edit.segments;
        if (!Array.isArray(segments) || segments.length < 1) {
          throw new Error(`expected inline segments in ${exampleCase.directory}/edit.yaml`);
        }
        expect(segments[0]?.id).toBe('L01');
        expect(segments[0]?.out).toBeGreaterThan(segments[0]?.in ?? 0);
        expect(edit.export).toEqual([exampleCase.exportName]);
      });

      it('parses its script as a list of numbered line strings', () => {
        const parsed = loadYaml(readExampleFile(`${exampleCase.directory}/script.yaml`), {
          file: `${exampleCase.directory}/script.yaml`,
          env: {},
        });
        expect(parsed.findings).toEqual([]);
        if (!Array.isArray(parsed.data) || parsed.data.length < 1) {
          throw new Error(`expected script lines in ${exampleCase.directory}/script.yaml`);
        }
        for (const line of parsed.data) {
          expect(typeof line).toBe('string');
          expect((line as string).trim()).not.toBe('');
        }
      });

      it('carries a resolvable yaml-language-server schema comment on schema-backed files', () => {
        const schemaBacked: Record<string, string> = {
          'cutwright.workspace.yaml': 'workspace.schema.json',
          'edit.yaml': 'edit.schema.json',
        };
        for (const file of exampleCase.files) {
          const relativeBelowExample = file.slice(exampleCase.directory.length + 1);
          const expectedComment = expectedSchemaComment(relativeBelowExample);
          const text = readExampleFile(file);
          const firstLine = text.split('\n')[0];
          if (expectedComment === undefined) {
            // script.yaml has no schema in architecture section 3, so it
            // must not point editors at a schema file that does not exist.
            expect(firstLine?.startsWith('# yaml-language-server:'), file).toBe(false);
            continue;
          }
          expect(firstLine, file).toBe(expectedComment);
          const schemaFileName =
            schemaBacked[relativeBelowExample] ??
            (relativeBelowExample.startsWith('presets/') ? 'preset.schema.json' : undefined);
          if (schemaFileName !== undefined) {
            expect(
              readFileSync(join(schemasDirectory, schemaFileName), 'utf8').length,
            ).toBeGreaterThan(0);
          }
        }
      });
    });
  }
});

/**
 * One invalid fixture: the schema that must reject it and its env.
 */
interface InvalidFixtureCase {
  schema: z.ZodType;
  env: Readonly<Record<string, string | undefined>>;
}

/**
 * Every fixture under `tests/fixtures/invalid/`, with the schema that
 * must reject it. `load.test.ts` pins the exact finding per fixture;
 * this table only pins rejection, so the directory listing cannot gain
 * a fixture nobody expects.
 */
const invalidFixtureCases: Record<string, InvalidFixtureCase> = {
  'env-not-allowed.yaml': { schema: WorkspaceSchema, env: { STUDIO_NAME: 'studio' } },
  'invalid-enum.yaml': { schema: PresetSchema, env: {} },
  'missing-required.yaml': { schema: WorkspaceSchema, env: {} },
  'syntax-error.yaml': { schema: WorkspaceSchema, env: {} },
  'unknown-key.yaml': { schema: WorkspaceSchema, env: {} },
  'wrong-type.yaml': { schema: WorkspaceSchema, env: {} },
};

describe('invalid fixtures', () => {
  it('rejects every fixture in tests/fixtures/invalid', () => {
    expect(readdirSync(invalidFixturesDirectory).sort()).toEqual(
      Object.keys(invalidFixtureCases).sort(),
    );
    for (const [fileName, fixtureCase] of Object.entries(invalidFixtureCases)) {
      const result = loadYamlWithSchema(
        readFileSync(join(invalidFixturesDirectory, fileName), 'utf8'),
        fixtureCase.schema,
        { file: `tests/fixtures/invalid/${fileName}`, env: fixtureCase.env },
      );
      expect(result.ok, fileName).toBe(false);
      expect(result.findings.length, fileName).toBeGreaterThan(0);
    }
  });
});
