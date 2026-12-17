import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * Contract tests for task P11.11 documentation generation (feature F-71):
 * `scripts/gen-docs.mjs` renders the spec and preset references from the
 * committed JSON Schemas and their descriptions, renders the finding
 * reference from the code registry, and a docs test fails whenever a
 * schema key or finding code is absent from the generated pages.
 *
 * The generator is loaded by URL and narrowed from `unknown` because the
 * strict TypeScript config cannot type a bare `.mjs` import (TS7016).
 */

/** Repository root, derived from this test file location (`scripts/test/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** Narrowed type of the dynamically loaded `scripts/gen-docs.mjs`. */
interface DocsGeneratorModule {
  renderReferenceDocs: (targetRepoRoot: string) => Readonly<Record<string, string>>;
  findUndocumentedSchemaKeys: (schema: unknown, markdownText: string) => string[];
  findUndocumentedFindingCodes: (registrySourceText: string, markdownText: string) => string[];
  formatSchemaType: (schema: unknown) => string;
}

/** One schema kind and the generated reference page that documents it. */
interface SchemaPageTarget {
  kind: string;
  page: string;
}

/** All user-file schemas and their generated pages under `docs/reference/`. */
const schemaPageTargets: readonly SchemaPageTarget[] = [
  { kind: 'workspace', page: 'workspace.md' },
  { kind: 'preset', page: 'preset.md' },
  { kind: 'edit', page: 'spec.md' },
  { kind: 'block', page: 'block.md' },
  { kind: 'cues', page: 'cues.md' },
];

/**
 * Loads `scripts/gen-docs.mjs` by URL and narrows its exported functions.
 *
 * @returns The narrowed docs generator module.
 */
async function loadDocsGeneratorModule(): Promise<DocsGeneratorModule> {
  const moduleUrl = new URL('../gen-docs.mjs', import.meta.url).href;
  const loaded: unknown = await import(/* @vite-ignore */ moduleUrl);
  if (typeof loaded !== 'object' || loaded === null || Array.isArray(loaded)) {
    throw new Error('gen-docs.mjs module must be a plain object');
  }
  const record = loaded as Record<string, unknown>;
  const renderReferenceDocs = record.renderReferenceDocs;
  const findUndocumentedSchemaKeys = record.findUndocumentedSchemaKeys;
  const findUndocumentedFindingCodes = record.findUndocumentedFindingCodes;
  const formatSchemaType = record.formatSchemaType;
  if (
    typeof renderReferenceDocs !== 'function' ||
    typeof findUndocumentedSchemaKeys !== 'function' ||
    typeof findUndocumentedFindingCodes !== 'function' ||
    typeof formatSchemaType !== 'function'
  ) {
    throw new Error(
      'gen-docs.mjs must export renderReferenceDocs, findUndocumentedSchemaKeys, findUndocumentedFindingCodes and formatSchemaType',
    );
  }
  return {
    renderReferenceDocs: renderReferenceDocs as DocsGeneratorModule['renderReferenceDocs'],
    findUndocumentedSchemaKeys:
      findUndocumentedSchemaKeys as DocsGeneratorModule['findUndocumentedSchemaKeys'],
    findUndocumentedFindingCodes:
      findUndocumentedFindingCodes as DocsGeneratorModule['findUndocumentedFindingCodes'],
    formatSchemaType: formatSchemaType as DocsGeneratorModule['formatSchemaType'],
  };
}

/**
 * Collects every regular file below one directory, recursively, as sorted
 * absolute paths.
 *
 * @param directory - Directory to walk.
 * @returns Sorted absolute file paths.
 */
function collectFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const entryPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFiles(entryPath));
    } else if (entry.isFile()) {
      files.push(entryPath);
    }
  }
  return files.sort();
}

/**
 * Reads one generated reference page from `docs/reference/`.
 *
 * @param fileName - File name relative to `docs/reference/`.
 * @returns The page text.
 */
function readReferencePage(fileName: string): string {
  return readFileSync(join(repoRoot, 'docs', 'reference', fileName), 'utf8');
}

describe('docs generator exports', () => {
  it('fails on a schema key that is missing from the reference page', async () => {
    const generator = await loadDocsGeneratorModule();
    const schema: unknown = {
      type: 'object',
      properties: {
        known: { type: 'string', description: 'Known key.' },
        new_key: { type: 'string', description: 'New key.' },
      },
      required: ['known'],
    };
    const incompletePage = '- `known` (string, required): Known key.\n';
    expect(generator.findUndocumentedSchemaKeys(schema, incompletePage)).toEqual(['new_key']);
    expect(
      generator.findUndocumentedSchemaKeys(
        schema,
        `${incompletePage}- \`new_key\` (string, optional): New key.\n`,
      ),
    ).toEqual([]);
  });

  it('wraps non-atomic array item type labels in parentheses', async () => {
    const generator = await loadDocsGeneratorModule();
    expect(
      generator.formatSchemaType({
        type: 'array',
        items: { anyOf: [{ type: 'string' }, { type: 'object' }] },
      }),
    ).toBe('(string | object)[]');
    expect(
      generator.formatSchemaType({
        type: 'array',
        items: { enum: ['back', 'front', 'wall', 'full'] },
      }),
    ).toBe('(back | front | wall | full)[]');
    expect(generator.formatSchemaType({ type: 'array', items: { type: 'string' } })).toBe(
      'string[]',
    );
    const schema: unknown = {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          items: { anyOf: [{ type: 'string' }, { type: 'object' }] },
          description: 'Chosen items.',
        },
      },
    };
    expect(
      generator.findUndocumentedSchemaKeys(
        schema,
        '- `items` ((string | object)[], optional): Chosen items.\n',
      ),
    ).toEqual([]);
  });

  it('fails on a finding code that is missing from the finding reference', async () => {
    const generator = await loadDocsGeneratorModule();
    const registrySource = [
      "export const FINDING_CODE_RANGES = [{ range: 'E1xxx', category: 'Schema and lint' }];",
      'export const FINDINGS = {',
      "  'CR-E1101': { severity: 'error', title: 'Unknown key', hint: 'Remove the unknown key.' },",
      '};',
      '',
    ].join('\n');
    const incompletePage =
      '- `CR-E1001` (error, [page](../findings/CR-E1001.md)): **Other**. Other hint.\n';
    expect(generator.findUndocumentedFindingCodes(registrySource, incompletePage)).toEqual([
      'CR-E1101',
    ]);
    expect(
      generator.findUndocumentedFindingCodes(
        registrySource,
        '- `CR-E1101` (error, [page](../findings/CR-E1101.md)): **Unknown key**. Remove the unknown key.\n',
      ),
    ).toEqual([]);
  });
});

describe('generated reference docs (task P11.11)', () => {
  it('documents every schema key from schemas/*.schema.json', async () => {
    const generator = await loadDocsGeneratorModule();
    for (const target of schemaPageTargets) {
      const schemaPath = join(repoRoot, 'schemas', `${target.kind}.schema.json`);
      const schema: unknown = JSON.parse(readFileSync(schemaPath, 'utf8'));
      const page = readReferencePage(target.page);
      expect(generator.findUndocumentedSchemaKeys(schema, page), target.kind).toEqual([]);
    }
  });

  it('documents every finding code from the finding registry', async () => {
    const generator = await loadDocsGeneratorModule();
    const registrySource = readFileSync(
      join(repoRoot, 'packages', 'core', 'src', 'findings', 'registry.ts'),
      'utf8',
    );
    expect(
      generator.findUndocumentedFindingCodes(registrySource, readReferencePage('findings.md')),
    ).toEqual([]);
  });

  it('keeps the committed docs/reference pages byte-identical to the generator output', async () => {
    const generator = await loadDocsGeneratorModule();
    const expected = generator.renderReferenceDocs(repoRoot);
    const expectedPaths = Object.keys(expected).sort();
    expect(expectedPaths.length).toBeGreaterThan(0);
    const actualFiles = collectFiles(join(repoRoot, 'docs', 'reference'))
      .map((filePath) => relative(repoRoot, filePath).split('\\').join('/'))
      .sort();
    expect(actualFiles).toEqual(expectedPaths);
    for (const relativePath of expectedPaths) {
      expect(readFileSync(join(repoRoot, relativePath), 'utf8'), relativePath).toBe(
        expected[relativePath],
      );
    }
  });

  it('describes plan output and keeps cache and disk estimates in the run summary', () => {
    const quickstart = readFileSync(join(repoRoot, 'docs', 'quickstart.md'), 'utf8').replace(
      /\s+/g,
      ' ',
    );
    const runbook = readFileSync(join(repoRoot, 'docs', 'runbook.md'), 'utf8').replace(/\s+/g, ' ');
    expect(quickstart).toContain(
      '`plan` prints the edit path and one line per node with its id and kind.',
    );
    expect(quickstart).toContain(
      '`plan` does not read previous run state, so every node reports that it has no cached result.',
    );
    expect(quickstart).not.toContain('`plan` lists the nodes to run, how many are cached');
    expect(quickstart).toContain(
      'the plan summary before any node starts: nodes to run, cached count, estimated time and estimated disk from the source footage.',
    );
    expect(runbook).toContain(
      'the `cutwright run` plan summary reports estimated disk from the source footage',
    );
    expect(runbook).toContain(
      'The `cutwright run` plan summary reports how many nodes are cached before execution starts',
    );
    expect(runbook).not.toContain('`cutwright plan`');
  });

  it('links the documentation set from docs/README.md and the server runbook from the workstation runbook', () => {
    const docsIndex = readFileSync(join(repoRoot, 'docs', 'README.md'), 'utf8');
    for (const target of [
      'quickstart.md',
      'setup.md',
      'runbook.md',
      'runbook-server.md',
      'glossary.md',
      'reference/spec.md',
      'reference/preset.md',
      'reference/findings.md',
    ]) {
      expect(docsIndex, target).toContain(`(${target})`);
    }
    const workstationRunbook = readFileSync(join(repoRoot, 'docs', 'runbook.md'), 'utf8');
    expect(workstationRunbook).toContain('[Cutwright server runbook](runbook-server.md)');
    const quickstart = readFileSync(join(repoRoot, 'docs', 'quickstart.md'), 'utf8');
    expect(quickstart).toContain('[setup](setup.md)');
  });
});
