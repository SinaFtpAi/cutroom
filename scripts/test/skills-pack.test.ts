import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * Contract tests for task P11.20: the skill link graph check, generated
 * references and the CI drift check.
 */

/** Repository root, derived from this test file location (`scripts/test/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** Narrowed result of the skill graph check. */
interface GraphResult {
  ok: boolean;
  problems: string[];
  skills: readonly { name: string; description: string; versionRange: string }[];
}

/** Narrowed graph module exports used by this test. */
interface GraphModule {
  checkGraph: (skillsDir: string, options?: { plannedSkills?: readonly string[] }) => GraphResult;
  renderSkillIndex: (skillsDir: string, options?: { plannedSkills?: readonly string[] }) => string;
  parseFrontmatter: (markdown: string) => { data: Record<string, string>; body: string };
}

/** Narrowed drift module exports used by this test. */
interface DriftModule {
  checkDrift: (targetRepoRoot: string) => Promise<{
    ok: boolean;
    stale: string[];
    missing: string[];
    unexpected: string[];
  }>;
}

/** Narrowed reference generator exports used by this test. */
interface ReferencesModule {
  renderSchemaKeysPage: (
    title: string,
    schemaFiles: readonly { file: string; schema: unknown }[],
  ) => string;
}

/**
 * Loads `scripts/skills/graph.mjs` by URL and narrows its exports.
 *
 * @returns The narrowed graph module.
 */
async function loadGraphModule(): Promise<GraphModule> {
  const moduleUrl = new URL('../skills/graph.mjs', import.meta.url).href;
  const loaded: unknown = await import(/* @vite-ignore */ moduleUrl);
  if (typeof loaded !== 'object' || loaded === null) {
    throw new Error('graph.mjs must export functions');
  }
  const record = loaded as Record<string, unknown>;
  if (
    typeof record.checkGraph !== 'function' ||
    typeof record.renderSkillIndex !== 'function' ||
    typeof record.parseFrontmatter !== 'function'
  ) {
    throw new Error('graph.mjs is missing an expected export');
  }
  return record as unknown as GraphModule;
}

/** Loads `scripts/skills/drift.mjs` by URL and narrows its exports. */
async function loadDriftModule(): Promise<DriftModule> {
  const moduleUrl = new URL('../skills/drift.mjs', import.meta.url).href;
  const loaded: unknown = await import(/* @vite-ignore */ moduleUrl);
  if (typeof loaded !== 'object' || loaded === null) {
    throw new Error('drift.mjs must export checkDrift');
  }
  const record = loaded as Record<string, unknown>;
  if (typeof record.checkDrift !== 'function') {
    throw new Error('drift.mjs is missing checkDrift');
  }
  return record as unknown as DriftModule;
}

/** Loads `scripts/skills/gen-references.mjs` by URL and narrows its exports. */
async function loadReferencesModule(): Promise<ReferencesModule> {
  const moduleUrl = new URL('../skills/gen-references.mjs', import.meta.url).href;
  const loaded: unknown = await import(/* @vite-ignore */ moduleUrl);
  if (typeof loaded !== 'object' || loaded === null) {
    throw new Error('gen-references.mjs must export functions');
  }
  const record = loaded as Record<string, unknown>;
  if (typeof record.renderSchemaKeysPage !== 'function') {
    throw new Error('gen-references.mjs is missing renderSchemaKeysPage');
  }
  return record as unknown as ReferencesModule;
}

/**
 * Writes one file under a scratch fixture root, creating parent folders.
 *
 * @param root - Fixture root.
 * @param relativePath - Path below the root.
 * @param content - File text.
 */
function writeFixture(root: string, relativePath: string, content: string): void {
  const filePath = join(root, relativePath);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
}

/**
 * Builds one valid skill document for a fixture.
 *
 * @param name - Skill name and folder.
 * @param description - Frontmatter description.
 * @param body - Markdown body.
 * @returns The document text.
 */
function skillDocument(name: string, description: string, body: string): string {
  return [
    '---',
    `name: ${name}`,
    `description: ${description}`,
    "cutwright-version: '>=0.1.0'",
    '---',
    '',
    `# ${name}`,
    '',
    body,
    '',
  ].join('\n');
}

describe('skill pack graph (P11.20)', () => {
  it('passes on the committed pack with every skill reachable from cutwright', async () => {
    const graph = await loadGraphModule();
    const result = graph.checkGraph(join(repoRoot, 'skills'));
    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.skills.map((skill) => skill.name)).toContain('cutwright');
    expect(result.skills.length).toBeGreaterThanOrEqual(22);
  });

  it('fails on a broken markdown link and a broken backticked skill link', async () => {
    const graph = await loadGraphModule();
    const root = mkdtempSync(join(tmpdir(), 'cutwright-graph-'));
    try {
      writeFixture(
        root,
        'skills/cutwright/SKILL.md',
        skillDocument('cutwright', 'Use for Cutwright work.', 'See [missing](references/nope.md).'),
      );
      writeFixture(
        root,
        'skills/cutwright-other/SKILL.md',
        skillDocument(
          'cutwright-other',
          'Use for other work.',
          'Read `../cutwright-gone/SKILL.md`.',
        ),
      );
      const result = graph.checkGraph(join(root, 'skills'));
      expect(result.ok).toBe(false);
      expect(result.problems.some((problem) => problem.includes('broken link'))).toBe(true);
      expect(
        result.problems.some((problem) => problem.includes('../cutwright-gone/SKILL.md')),
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('accepts a link to a skill the pack plan still lists as planned', async () => {
    const graph = await loadGraphModule();
    const root = mkdtempSync(join(tmpdir(), 'cutwright-graph-'));
    try {
      writeFixture(
        root,
        'skills/cutwright/SKILL.md',
        skillDocument(
          'cutwright',
          'Use for Cutwright work.',
          'Read `../cutwright-blocks/SKILL.md`.',
        ),
      );
      const result = graph.checkGraph(join(root, 'skills'), {
        plannedSkills: ['cutwright-blocks'],
      });
      expect(result.problems).toEqual([]);
      expect(result.ok).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails on an orphan skill not reachable from cutwright', async () => {
    const graph = await loadGraphModule();
    const root = mkdtempSync(join(tmpdir(), 'cutwright-graph-'));
    try {
      writeFixture(
        root,
        'skills/cutwright/SKILL.md',
        skillDocument('cutwright', 'Use for Cutwright work.', 'Only this skill.'),
      );
      writeFixture(
        root,
        'skills/cutwright-lonely/SKILL.md',
        skillDocument('cutwright-lonely', 'Use for a lonely job.', 'No links here.'),
      );
      const result = graph.checkGraph(join(root, 'skills'));
      expect(result.ok).toBe(false);
      expect(result.problems.some((problem) => problem.includes('orphan skill'))).toBe(true);
      expect(result.problems.some((problem) => problem.includes('cutwright-lonely'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails when two skills claim the same job or name', async () => {
    const graph = await loadGraphModule();
    const root = mkdtempSync(join(tmpdir(), 'cutwright-graph-'));
    try {
      writeFixture(
        root,
        'skills/cutwright/SKILL.md',
        skillDocument(
          'cutwright',
          'Use for Cutwright work.',
          'See cutwright-one and cutwright-two.',
        ),
      );
      writeFixture(
        root,
        'skills/cutwright-one/SKILL.md',
        skillDocument('cutwright-one', 'Edit a reel end to end.', 'Related cutwright.'),
      );
      writeFixture(
        root,
        'skills/cutwright-two/SKILL.md',
        skillDocument('cutwright-two', 'Edit a reel end to end.', 'Related cutwright.'),
      );
      const result = graph.checkGraph(join(root, 'skills'));
      expect(result.ok).toBe(false);
      expect(result.problems.some((problem) => problem.includes('same job'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails when frontmatter lacks a name match or a Cutwright version range', async () => {
    const graph = await loadGraphModule();
    const root = mkdtempSync(join(tmpdir(), 'cutwright-graph-'));
    try {
      writeFixture(
        root,
        'skills/cutwright/SKILL.md',
        ['---', 'name: wrong-name', 'description: Use it.', '---', '', '# Cutwright', ''].join(
          '\n',
        ),
      );
      const result = graph.checkGraph(join(root, 'skills'));
      expect(result.ok).toBe(false);
      expect(result.problems.some((problem) => problem.includes('name'))).toBe(true);
      expect(result.problems.some((problem) => problem.includes('version range'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('renders an index that links every skill and names version ranges', async () => {
    const graph = await loadGraphModule();
    const index = graph.renderSkillIndex(join(repoRoot, 'skills'));
    expect(index).toContain('Generated by `node scripts/skills/gen-references.mjs`');
    expect(index).toContain('[cutwright](cutwright/SKILL.md)');
    expect(index).toContain('[cutwright-debug](cutwright-debug/SKILL.md)');
    expect(index).toContain('>=0.1.0');
  });
});

describe('generated skill references (P11.20)', () => {
  it('keeps every generated reference and the skill index in sync with the sources', async () => {
    const drift = await loadDriftModule();
    const result = await drift.checkDrift(repoRoot);
    expect(result.stale).toEqual([]);
    expect(result.missing).toEqual([]);
    expect(result.unexpected).toEqual([]);
    expect(result.ok).toBe(true);
  }, 120_000);

  it('changes the spec key page when a schema key changes', async () => {
    const references = await loadReferencesModule();
    const editSchema = JSON.parse(
      readFileSync(join(repoRoot, 'schemas', 'edit.schema.json'), 'utf8'),
    ) as Record<string, unknown>;
    const original = references.renderSchemaKeysPage('Edit spec', [
      { file: 'schemas/edit.schema.json', schema: editSchema },
    ]);
    const changedSchema = structuredClone(editSchema);
    const properties = changedSchema.properties as Record<string, unknown>;
    properties.added_test_key = {
      type: 'string',
      description: 'A key added by the drift test.',
    };
    const changed = references.renderSchemaKeysPage('Edit spec', [
      { file: 'schemas/edit.schema.json', schema: changedSchema },
    ]);
    expect(original).not.toContain('added_test_key');
    expect(changed).toContain('added_test_key');
    expect(changed).not.toBe(original);
  });

  it('writes the required references with real code truth', () => {
    const specKeys = readFileSync(
      join(repoRoot, 'skills', 'cutwright-spec', 'references', 'generated', 'spec-keys.md'),
      'utf8',
    );
    expect(specKeys).toContain('`segments[].in`');
    expect(specKeys).toContain('`at.word`');

    const presetKeys = readFileSync(
      join(repoRoot, 'skills', 'cutwright-presets', 'references', 'generated', 'preset-keys.md'),
      'utf8',
    );
    expect(presetKeys).toContain('`format.fps`');

    const findings = readFileSync(
      join(repoRoot, 'skills', 'cutwright-debug', 'references', 'generated', 'findings.md'),
      'utf8',
    );
    expect(findings).toContain('`CR-E1101`');
    expect(findings).toContain('Remove the key or replace it with a valid key');

    const cli = readFileSync(
      join(repoRoot, 'skills', 'cutwright', 'references', 'generated', 'cli.md'),
      'utf8',
    );
    expect(cli).toContain('`blocks search`');
    expect(cli).toContain('`--on-device`');
    expect(cli).toContain('`skills install`');

    const mcpTools = readFileSync(
      join(repoRoot, 'skills', 'cutwright', 'references', 'generated', 'mcp-tools.md'),
      'utf8',
    );
    expect(mcpTools).toContain('`preset_explain`');
    expect(mcpTools).toContain('`action_');

    const blocks = readFileSync(
      join(repoRoot, 'skills', 'cutwright-graphics', 'references', 'generated', 'blocks.md'),
      'utf8',
    );
    expect(blocks).toContain('`series/counter`');
    expect(blocks).toContain('`value`');

    const hyperframes = readFileSync(
      join(
        repoRoot,
        'skills',
        'cutwright-blocks',
        'references',
        'generated',
        'hyperframes-features.md',
      ),
      'utf8',
    );
    expect(hyperframes).toContain('## Through Cutwright');
    expect(hyperframes).toContain('## In blocks');
    expect(hyperframes).toContain('## Off');
    expect(hyperframes).toContain('`render`');
    expect(hyperframes).toContain('--quality');
    expect(hyperframes).toContain('0.10.42');
  });
});
