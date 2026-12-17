import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CutwrightError } from '@cutwright/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createFakeAdapter, loadFakeScenario, parseFakeScenario } from '../src/adapters/fake.js';
import type { AgentJob } from '../src/index.js';

/**
 * The wrong Persian caption wording the `fix-caption` scenario repairs.
 * The ZWNJ (U+200C) between نسخه and ی is part of the string the scenario
 * must match exactly, so the replacement cannot silently pass on a
 * different spelling.
 */
const OLD_CAPTION_WORDING = 'نسخه‌ی قدیمی';
const NEW_CAPTION_WORDING = 'نسخه‌ی تازه';

/** Repository root, two folders above this test file's package folder. */
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/**
 * Builds one frozen-contract agent job pointing at a sandbox folder.
 *
 * @param sandboxDir - Folder the fake adapter may write in.
 * @returns A minimal `captions` station job for the fake adapter.
 */
function captionJob(sandboxDir: string): AgentJob {
  return {
    id: 'job-1',
    role: 'station',
    station: 'captions',
    sandboxDir,
    bundle: {
      skill: 'skill.md',
      playbook: 'playbook.md',
      preset: 'preset.yaml',
      examples: [],
      notes: [],
      stills: [],
      findings: [],
    },
    mcp: { command: 'cutwright', args: ['mcp', '--edit', sandboxDir, '--scope', 'captions'] },
    model: 'fake-model',
    account: 'fake',
    maxSeconds: 60,
  };
}

/**
 * Writes a scenario YAML file into a folder and returns its path.
 *
 * @param directory - Folder that receives the scenario file.
 * @param name - Scenario file name inside the folder.
 * @param text - YAML source text.
 * @returns The scenario file path.
 */
async function writeScenarioFile(directory: string, name: string, text: string): Promise<string> {
  const scenarioPath = join(directory, name);
  await writeFile(scenarioPath, text, 'utf8');
  return scenarioPath;
}

/**
 * Reads a sandbox file as UTF-8 text.
 *
 * @param sandboxDir - Sandbox folder.
 * @param relativePath - Sandbox-relative file path.
 * @returns The file text.
 */
async function readSandboxFile(sandboxDir: string, relativePath: string): Promise<string> {
  return readFile(join(sandboxDir, relativePath), 'utf8');
}

describe('fake agent adapter (P12.01)', () => {
  let sandboxDir: string;
  let scenarioDir: string;

  beforeEach(async () => {
    sandboxDir = await mkdtemp(join(tmpdir(), 'cutwright-fake-sandbox-'));
    scenarioDir = await mkdtemp(join(tmpdir(), 'cutwright-fake-scenarios-'));
    await writeFile(
      join(sandboxDir, 'edit.yaml'),
      `version: 1\ntitle: Demo\ncaptions:\n  overrides:\n    L01: ${OLD_CAPTION_WORDING}\n`,
      'utf8',
    );
  });

  afterEach(async () => {
    await rm(sandboxDir, { recursive: true, force: true });
    await rm(scenarioDir, { recursive: true, force: true });
  });

  it('is always available and reports no usage windows', async () => {
    const adapter = createFakeAdapter({ scenarioPath: join(scenarioDir, 'unused.yaml') });
    expect(adapter.name).toBe('fake');
    await expect(adapter.available()).resolves.toEqual({ ok: true });
    await expect(adapter.usage('fake')).resolves.toEqual([]);
  });

  it('replays the fix-caption fixture and repairs one caption in the sandbox', async () => {
    const adapter = createFakeAdapter({ scenario: 'fix-caption' });
    const result = await adapter.run(captionJob(sandboxDir), new AbortController().signal);
    expect(result.outcome).toBe('changed');
    expect(result.changedFiles).toEqual(['edit.yaml']);
    expect(result.summary).toBe('Fixed the caption wording for segment L01.');
    expect(result.tokensIn).toBe(120);
    expect(result.tokensOut).toBe(40);
    expect(result.reportEvents).toEqual([]);
    const repaired = await readSandboxFile(sandboxDir, 'edit.yaml');
    expect(repaired).toContain(NEW_CAPTION_WORDING);
    expect(repaired).not.toContain(OLD_CAPTION_WORDING);
  });

  it('applies write, append and delete changes in scenario order', async () => {
    const scenarioPath = await writeScenarioFile(
      scenarioDir,
      'mixed.yaml',
      [
        'scenario: mixed',
        'changes:',
        '  - path: notes/fixed.txt',
        '    write: "first line\\n"',
        '  - path: notes/fixed.txt',
        '    append: "second line\\n"',
        '  - path: edit/segments.yaml',
        '    write: "segments: []\\n"',
        '  - path: draft.yaml',
        '    delete: true',
      ].join('\n'),
    );
    await writeFile(join(sandboxDir, 'draft.yaml'), 'old draft\n', 'utf8');
    const adapter = createFakeAdapter({ scenarioPath });
    const result = await adapter.run(captionJob(sandboxDir), new AbortController().signal);
    expect(result.outcome).toBe('changed');
    expect(result.changedFiles).toEqual(['notes/fixed.txt', 'edit/segments.yaml', 'draft.yaml']);
    await expect(readSandboxFile(sandboxDir, 'notes/fixed.txt')).resolves.toBe(
      'first line\nsecond line\n',
    );
    await expect(readSandboxFile(sandboxDir, 'edit/segments.yaml')).resolves.toBe('segments: []\n');
    await expect(readFile(join(sandboxDir, 'draft.yaml'), 'utf8')).rejects.toThrow();
  });

  it('replaces only the first occurrence of the find text', async () => {
    const scenarioPath = await writeScenarioFile(
      scenarioDir,
      'replace-first.yaml',
      [
        'scenario: replace-first',
        'changes:',
        '  - path: edit.yaml',
        '    replace:',
        `      find: "${OLD_CAPTION_WORDING}"`,
        `      with: "${NEW_CAPTION_WORDING}"`,
      ].join('\n'),
    );
    await writeFile(
      join(sandboxDir, 'edit.yaml'),
      `${OLD_CAPTION_WORDING} and ${OLD_CAPTION_WORDING}\n`,
      'utf8',
    );
    const adapter = createFakeAdapter({ scenarioPath });
    const result = await adapter.run(captionJob(sandboxDir), new AbortController().signal);
    expect(result.outcome).toBe('changed');
    await expect(readSandboxFile(sandboxDir, 'edit.yaml')).resolves.toBe(
      `${NEW_CAPTION_WORDING} and ${OLD_CAPTION_WORDING}\n`,
    );
  });

  it('applies nothing when any change cannot be applied (atomic scenario)', async () => {
    const scenarioPath = await writeScenarioFile(
      scenarioDir,
      'atomic.yaml',
      [
        'scenario: atomic',
        'changes:',
        '  - path: edit.yaml',
        '    replace:',
        `      find: "${OLD_CAPTION_WORDING}"`,
        `      with: "${NEW_CAPTION_WORDING}"`,
        '  - path: edit.yaml',
        '    replace:',
        '      find: "text that is not there"',
        '      with: "never written"',
      ].join('\n'),
    );
    const adapter = createFakeAdapter({ scenarioPath });
    const result = await adapter.run(captionJob(sandboxDir), new AbortController().signal);
    expect(result.outcome).toBe('failed');
    expect(result.changedFiles).toEqual([]);
    expect(result.summary).toContain('text that is not there');
    // The first, applicable change must not have been written either.
    await expect(readSandboxFile(sandboxDir, 'edit.yaml')).resolves.toContain(OLD_CAPTION_WORDING);
  });

  it('applies nothing when a later change writes to a directory', async () => {
    const before = await readSandboxFile(sandboxDir, 'edit.yaml');
    await mkdir(join(sandboxDir, 'blocked'), { recursive: true });
    const scenarioPath = await writeScenarioFile(
      scenarioDir,
      'dir-target.yaml',
      [
        'scenario: dir-target',
        'changes:',
        '  - path: edit.yaml',
        '    replace:',
        `      find: "${OLD_CAPTION_WORDING}"`,
        `      with: "${NEW_CAPTION_WORDING}"`,
        '  - {path: blocked, write: "never written\\n"}',
      ].join('\n'),
    );
    const adapter = createFakeAdapter({ scenarioPath });
    const result = await adapter.run(captionJob(sandboxDir), new AbortController().signal);
    expect(result.outcome).toBe('failed');
    expect(result.changedFiles).toEqual([]);
    expect(result.summary).toContain('blocked');
    // The first, applicable change must not have been written either.
    await expect(readSandboxFile(sandboxDir, 'edit.yaml')).resolves.toBe(before);
  });

  it('applies nothing when a later change appends to a directory', async () => {
    const before = await readSandboxFile(sandboxDir, 'edit.yaml');
    await mkdir(join(sandboxDir, 'blocked'), { recursive: true });
    const scenarioPath = await writeScenarioFile(
      scenarioDir,
      'append-dir.yaml',
      [
        'scenario: append-dir',
        'changes:',
        '  - path: edit.yaml',
        '    replace:',
        `      find: "${OLD_CAPTION_WORDING}"`,
        `      with: "${NEW_CAPTION_WORDING}"`,
        '  - {path: blocked, append: "never written\\n"}',
      ].join('\n'),
    );
    const adapter = createFakeAdapter({ scenarioPath });
    const result = await adapter.run(captionJob(sandboxDir), new AbortController().signal);
    expect(result.outcome).toBe('failed');
    expect(result.changedFiles).toEqual([]);
    expect(result.summary).toContain('blocked');
    await expect(readSandboxFile(sandboxDir, 'edit.yaml')).resolves.toBe(before);
  });

  it('applies nothing when a later change path has a file as its parent', async () => {
    const before = await readSandboxFile(sandboxDir, 'edit.yaml');
    const scenarioPath = await writeScenarioFile(
      scenarioDir,
      'parent-file.yaml',
      [
        'scenario: parent-file',
        'changes:',
        '  - path: edit.yaml',
        '    replace:',
        `      find: "${OLD_CAPTION_WORDING}"`,
        `      with: "${NEW_CAPTION_WORDING}"`,
        '  - {path: edit.yaml/inner.txt, write: "never written\\n"}',
      ].join('\n'),
    );
    const adapter = createFakeAdapter({ scenarioPath });
    const result = await adapter.run(captionJob(sandboxDir), new AbortController().signal);
    expect(result.outcome).toBe('failed');
    expect(result.changedFiles).toEqual([]);
    expect(result.summary).toContain('edit.yaml/inner.txt');
    await expect(readSandboxFile(sandboxDir, 'edit.yaml')).resolves.toBe(before);
  });

  it('refuses a change path that escapes the sandbox', async () => {
    const scenarioPath = await writeScenarioFile(
      scenarioDir,
      'escape.yaml',
      ['scenario: escape', 'changes:', '  - path: ../outside.yaml', '    write: "escaped\\n"'].join(
        '\n',
      ),
    );
    const adapter = createFakeAdapter({ scenarioPath });
    const result = await adapter.run(captionJob(sandboxDir), new AbortController().signal);
    expect(result.outcome).toBe('failed');
    expect(result.changedFiles).toEqual([]);
    await expect(readFile(join(sandboxDir, '..', 'outside.yaml'), 'utf8')).rejects.toThrow();
  });

  it('refuses an absolute change path', async () => {
    const scenarioPath = await writeScenarioFile(
      scenarioDir,
      'absolute.yaml',
      [
        'scenario: absolute',
        'changes:',
        `  - path: "${join(sandboxDir, 'edit.yaml')}"`,
        '    write: "overwritten\\n"',
      ].join('\n'),
    );
    const adapter = createFakeAdapter({ scenarioPath });
    const result = await adapter.run(captionJob(sandboxDir), new AbortController().signal);
    expect(result.outcome).toBe('failed');
    await expect(readSandboxFile(sandboxDir, 'edit.yaml')).resolves.toContain(OLD_CAPTION_WORDING);
  });

  it('reports a scripted failure without applying its changes', async () => {
    const scenarioPath = await writeScenarioFile(
      scenarioDir,
      'fails.yaml',
      [
        'scenario: fails',
        'outcome: failed',
        'summary: "The scripted agent could not fix the caption."',
        'changes:',
        '  - path: edit.yaml',
        '    write: "never written\\n"',
      ].join('\n'),
    );
    const adapter = createFakeAdapter({ scenarioPath });
    const result = await adapter.run(captionJob(sandboxDir), new AbortController().signal);
    expect(result.outcome).toBe('failed');
    expect(result.summary).toBe('The scripted agent could not fix the caption.');
    expect(result.changedFiles).toEqual([]);
    await expect(readSandboxFile(sandboxDir, 'edit.yaml')).resolves.toContain(OLD_CAPTION_WORDING);
  });

  it('reports no-change for a scenario with no changes', async () => {
    const scenarioPath = await writeScenarioFile(
      scenarioDir,
      'no-change.yaml',
      'scenario: no-change\nchanges: []\n',
    );
    const adapter = createFakeAdapter({ scenarioPath });
    const result = await adapter.run(captionJob(sandboxDir), new AbortController().signal);
    expect(result.outcome).toBe('no-change');
    expect(result.changedFiles).toEqual([]);
  });

  it('passes report events and token counts through from the scenario', async () => {
    const scenarioPath = await writeScenarioFile(
      scenarioDir,
      'reports.yaml',
      [
        'scenario: reports',
        'tokensIn: 10',
        'tokensOut: 5',
        'reportEvents:',
        '  - {kind: slow, text: "The transcript load was slow."}',
        'changes:',
        '  - path: edit.yaml',
        '    replace:',
        `      find: "${OLD_CAPTION_WORDING}"`,
        `      with: "${NEW_CAPTION_WORDING}"`,
      ].join('\n'),
    );
    const adapter = createFakeAdapter({ scenarioPath });
    const result = await adapter.run(captionJob(sandboxDir), new AbortController().signal);
    expect(result.tokensIn).toBe(10);
    expect(result.tokensOut).toBe(5);
    expect(result.reportEvents).toEqual([{ kind: 'slow', text: 'The transcript load was slow.' }]);
  });

  it('does nothing when the signal is already aborted', async () => {
    const adapter = createFakeAdapter({ scenario: 'fix-caption' });
    const controller = new AbortController();
    controller.abort();
    const result = await adapter.run(captionJob(sandboxDir), controller.signal);
    expect(result.outcome).toBe('failed');
    expect(result.summary).toContain('Abort');
    await expect(readSandboxFile(sandboxDir, 'edit.yaml')).resolves.toContain(OLD_CAPTION_WORDING);
  });

  it('throws a typed finding when the scenario file is missing', async () => {
    const adapter = createFakeAdapter({ scenarioPath: join(scenarioDir, 'missing.yaml') });
    const run = adapter.run(captionJob(sandboxDir), new AbortController().signal);
    await expect(run).rejects.toBeInstanceOf(CutwrightError);
    await expect(run).rejects.toMatchObject({ finding: { code: 'CR-E8004' } });
  });

  it('throws a typed finding for invalid scenario YAML', async () => {
    const scenarioPath = await writeScenarioFile(
      scenarioDir,
      'broken.yaml',
      'scenario: [unclosed\n',
    );
    const adapter = createFakeAdapter({ scenarioPath });
    const run = adapter.run(captionJob(sandboxDir), new AbortController().signal);
    await expect(run).rejects.toBeInstanceOf(CutwrightError);
    await expect(run).rejects.toMatchObject({ finding: { code: 'CR-E1105' } });
  });

  it('throws a typed finding for an unknown scenario key', async () => {
    const scenarioPath = await writeScenarioFile(
      scenarioDir,
      'unknown-key.yaml',
      'scenario: unknown-key\nsurprise: true\nchanges: []\n',
    );
    const adapter = createFakeAdapter({ scenarioPath });
    const run = adapter.run(captionJob(sandboxDir), new AbortController().signal);
    await expect(run).rejects.toMatchObject({ finding: { code: 'CR-E1101' } });
  });

  it('throws a typed finding when one change names two operations', async () => {
    const scenarioPath = await writeScenarioFile(
      scenarioDir,
      'two-ops.yaml',
      [
        'scenario: two-ops',
        'changes:',
        '  - path: edit.yaml',
        '    write: "a\\n"',
        '    append: "b\\n"',
      ].join('\n'),
    );
    const adapter = createFakeAdapter({ scenarioPath });
    const run = adapter.run(captionJob(sandboxDir), new AbortController().signal);
    await expect(run).rejects.toMatchObject({ finding: { code: 'CR-E1104' } });
  });

  it('loads the committed fix-caption fixture through the parser', async () => {
    const fixturePath = join(repoRoot, 'tests', 'fixtures', 'agents', 'fix-caption.yaml');
    const scenario = await loadFakeScenario(fixturePath);
    expect(scenario.scenario).toBe('fix-caption');
    expect(scenario.changes).toEqual([
      {
        path: 'edit.yaml',
        replace: { find: OLD_CAPTION_WORDING, with: NEW_CAPTION_WORDING },
      },
    ]);
    // A scenario written in a test folder parses through the same path.
    const parsed = parseFakeScenario('scenario: inline\nchanges: []\n', 'inline.yaml');
    expect(parsed.changes).toEqual([]);
    expect(parsed.outcome).toBeUndefined();
  });

  it('appends to a missing file by creating it', async () => {
    const scenarioPath = await writeScenarioFile(
      scenarioDir,
      'append-new.yaml',
      [
        'scenario: append-new',
        'changes:',
        '  - {path: created.txt, append: "created by append\\n"}',
      ].join('\n'),
    );
    const adapter = createFakeAdapter({ scenarioPath });
    const result = await adapter.run(captionJob(sandboxDir), new AbortController().signal);
    expect(result.outcome).toBe('changed');
    await expect(readSandboxFile(sandboxDir, 'created.txt')).resolves.toBe('created by append\n');
  });

  it('fails cleanly when deleting or replacing a missing file', async () => {
    const deletePath = await writeScenarioFile(
      scenarioDir,
      'delete-missing.yaml',
      'scenario: delete-missing\nchanges:\n  - {path: ghost.yaml, delete: true}\n',
    );
    const deleteResult = await createFakeAdapter({ scenarioPath: deletePath }).run(
      captionJob(sandboxDir),
      new AbortController().signal,
    );
    expect(deleteResult.outcome).toBe('failed');
    expect(deleteResult.summary).toContain('ghost.yaml');

    const replacePath = await writeScenarioFile(
      scenarioDir,
      'replace-missing.yaml',
      'scenario: replace-missing\nchanges:\n  - {path: ghost.yaml, replace: {find: "a", with: "b"}}\n',
    );
    const replaceResult = await createFakeAdapter({ scenarioPath: replacePath }).run(
      captionJob(sandboxDir),
      new AbortController().signal,
    );
    expect(replaceResult.outcome).toBe('failed');
    expect(replaceResult.summary).toContain('ghost.yaml');
  });

  it('throws a typed finding when created without a scenario source', () => {
    try {
      createFakeAdapter({});
      expect.unreachable('createFakeAdapter should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(CutwrightError);
      expect((error as CutwrightError).finding.code).toBe('CR-E1103');
    }
  });

  it('creates the sandbox subfolder a write names', async () => {
    const scenarioPath = await writeScenarioFile(
      scenarioDir,
      'nested.yaml',
      [
        'scenario: nested',
        'changes:',
        '  - {path: edit/nested/deep.yaml, write: "deep: true\\n"}',
      ].join('\n'),
    );
    await mkdir(join(sandboxDir, 'edit'), { recursive: true });
    const adapter = createFakeAdapter({ scenarioPath });
    const result = await adapter.run(captionJob(sandboxDir), new AbortController().signal);
    expect(result.outcome).toBe('changed');
    await expect(readSandboxFile(sandboxDir, 'edit/nested/deep.yaml')).resolves.toBe(
      'deep: true\n',
    );
  });
});

/**
 * Malformed fixture shapes and the finding code each must raise. Every
 * case pins one validation branch of the scenario parser: a fixture
 * author who mistypes a key or an operation gets a typed finding, never
 * a silently misapplied edit.
 */
const MALFORMED_SCENARIOS: readonly { name: string; text: string; code: string }[] = [
  { name: 'a fixture without changes', text: 'scenario: x\n', code: 'CR-E1103' },
  { name: 'changes that is not a list', text: 'changes: nope\n', code: 'CR-E1102' },
  { name: 'a change that is not an object', text: 'changes: [42]\n', code: 'CR-E1102' },
  { name: 'a change without a path', text: 'changes:\n  - {write: "x"}\n', code: 'CR-E1103' },
  {
    name: 'a change without an operation',
    text: 'changes:\n  - {path: edit.yaml}\n',
    code: 'CR-E1104',
  },
  {
    name: 'a delete that is not true',
    text: 'changes:\n  - {path: edit.yaml, delete: false}\n',
    code: 'CR-E1104',
  },
  {
    name: 'a replace without with',
    text: 'changes:\n  - path: edit.yaml\n    replace: {find: "a"}\n',
    code: 'CR-E1103',
  },
  {
    name: 'a replace that is not an object',
    text: 'changes:\n  - {path: edit.yaml, replace: "x"}\n',
    code: 'CR-E1102',
  },
  {
    name: 'a write that is not a string',
    text: 'changes:\n  - {path: edit.yaml, write: 42}\n',
    code: 'CR-E1102',
  },
  { name: 'an unknown outcome', text: 'outcome: exploded\nchanges: []\n', code: 'CR-E1104' },
  {
    name: 'no-change outcome with changes',
    text: 'outcome: no-change\nchanges:\n  - {path: a.txt, write: "x"}\n',
    code: 'CR-E1104',
  },
  { name: 'negative tokensIn', text: 'tokensIn: -1\nchanges: []\n', code: 'CR-E1102' },
  { name: 'a non-string scenario name', text: 'scenario: 42\nchanges: []\n', code: 'CR-E1102' },
  { name: 'a non-string summary', text: 'summary: 42\nchanges: []\n', code: 'CR-E1102' },
  {
    name: 'reportEvents that is not a list',
    text: 'reportEvents: nope\nchanges: []\n',
    code: 'CR-E1102',
  },
  {
    name: 'a report event that is not an object',
    text: 'reportEvents: [42]\nchanges: []\n',
    code: 'CR-E1102',
  },
  {
    name: 'a report event without text',
    text: 'reportEvents:\n  - {kind: slow}\nchanges: []\n',
    code: 'CR-E1103',
  },
  {
    name: 'a report event with a negative frame',
    text: 'reportEvents:\n  - {kind: slow, text: "t", frame: -1}\nchanges: []\n',
    code: 'CR-E1102',
  },
  {
    name: 'a report event with a non-string code',
    text: 'reportEvents:\n  - {kind: slow, text: "t", code: 42}\nchanges: []\n',
    code: 'CR-E1102',
  },
  {
    name: 'a report event with non-object data',
    text: 'reportEvents:\n  - {kind: slow, text: "t", data: [1]}\nchanges: []\n',
    code: 'CR-E1102',
  },
  { name: 'a fixture that is a list', text: '- just\n- a list\n', code: 'CR-E1102' },
  {
    name: 'changed outcome with no changes',
    text: 'outcome: changed\nchanges: []\n',
    code: 'CR-E1104',
  },
  { name: 'an empty summary', text: 'summary: ""\nchanges: []\n', code: 'CR-E1104' },
  { name: 'a whitespace-only summary', text: 'summary: "   "\nchanges: []\n', code: 'CR-E1104' },
  { name: 'a blank scenario name', text: 'scenario: "  "\nchanges: []\n', code: 'CR-E1104' },
  {
    name: 'a scenario name that differs from the fixture file',
    text: 'scenario: other-name\nchanges: []\n',
    code: 'CR-E1104',
  },
  {
    name: 'a report event with an empty kind',
    text: 'reportEvents:\n  - {kind: "", text: "t"}\nchanges: []\n',
    code: 'CR-E1104',
  },
  {
    name: 'a report event with whitespace-only text',
    text: 'reportEvents:\n  - {kind: slow, text: "  "}\nchanges: []\n',
    code: 'CR-E1104',
  },
  {
    name: 'an unknown key in a change',
    text: 'changes:\n  - {path: a.txt, write: "x", surprise: true}\n',
    code: 'CR-E1101',
  },
  {
    name: 'an unknown key in a replace',
    text: 'changes:\n  - path: a.txt\n    replace: {find: "a", with: "b", surprise: true}\n',
    code: 'CR-E1101',
  },
  {
    name: 'an unknown key in a report event',
    text: 'reportEvents:\n  - {kind: slow, text: "t", surprise: true}\nchanges: []\n',
    code: 'CR-E1101',
  },
];

describe('fake scenario parsing (P12.01)', () => {
  for (const malformed of MALFORMED_SCENARIOS) {
    it(`rejects ${malformed.name} with ${malformed.code}`, () => {
      try {
        parseFakeScenario(malformed.text, 'inline.yaml');
        expect.unreachable('parseFakeScenario should have thrown');
      } catch (error) {
        expect(error).toBeInstanceOf(CutwrightError);
        expect((error as CutwrightError).finding.code).toBe(malformed.code);
        expect((error as CutwrightError).finding.location?.file).toBe('inline.yaml');
      }
    });
  }

  it('keeps every report event field a fixture scripts', () => {
    const parsed = parseFakeScenario(
      [
        'reportEvents:',
        '  - {kind: slow, text: "t", code: "CR-E1", nodeKind: captions, frame: 12, data: {scene: intro}}',
        'changes: []',
      ].join('\n'),
      'inline.yaml',
    );
    expect(parsed.reportEvents).toEqual([
      {
        kind: 'slow',
        text: 't',
        code: 'CR-E1',
        nodeKind: 'captions',
        frame: 12,
        data: { scene: 'intro' },
      },
    ]);
  });
});
