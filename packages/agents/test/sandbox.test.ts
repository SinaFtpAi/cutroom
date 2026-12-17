import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { CutwrightError } from '@cutwright/core';
import type { Finding } from '@cutwright/core';
import type { Note } from '@cutwright/schema';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildAgentJob, createFakeAdapter } from '../src/index.js';
import type { AgentSandbox, SandboxBundleContents } from '../src/sandbox/index.js';
import { createSandbox, disposeSandbox, scanSandboxFiles } from '../src/sandbox/index.js';

/** The wrong caption wording the `fix-caption` scenario repairs. */
const OLD_CAPTION_WORDING = 'نسخه‌ی قدیمی';

/**
 * One open range note the bundle carries into the sandbox.
 *
 * @param overrides - Field overrides for the note under test.
 * @returns A stored note at frames 120 to 240.
 */
function rangeNote(overrides: Partial<Note> = {}): Note {
  return {
    id: 'note-1',
    stationId: 'station-1',
    authorId: 'user-1',
    scope: 'range',
    startFrame: 120,
    endFrame: 240,
    text: 'Soften the caption.',
    resolvedByVersionId: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    ...overrides,
  };
}

/**
 * One current finding the bundle carries into the sandbox.
 *
 * @returns A warning finding with code CR-W2103 shape.
 */
function sampleFinding(): Finding {
  return {
    code: 'CR-W2103',
    severity: 'warning',
    message: 'A caption is long.',
    hint: 'Split it.',
  };
}

/**
 * Bundle contents with every part set, so sandbox tests can assert the
 * exact file layout each part lands in.
 *
 * @param overrides - Part overrides for the case under test.
 * @returns Contents ready for {@link createSandbox}.
 */
function bundleContents(overrides: Partial<SandboxBundleContents> = {}): SandboxBundleContents {
  return {
    skillText: '# Captions skill\n',
    playbookText: '# Playbook: captions\n',
    presetText: 'format: reel\n',
    examples: [{ name: 'golden-a.yaml', text: 'title: Golden A\n' }],
    stills: [{ name: 'range-120.png', data: 'fake-png-bytes' }],
    transcriptText: 'Spoken words.\n',
    notes: [rangeNote()],
    findings: [sampleFinding()],
    ...overrides,
  };
}

/**
 * Reads one sandbox file as UTF-8 text.
 *
 * @param sandbox - Sandbox under test.
 * @param relativePath - Sandbox-relative file path.
 * @returns The file text.
 */
async function readSandboxFile(sandbox: AgentSandbox, relativePath: string): Promise<string> {
  return readFile(join(sandbox.dir, relativePath), 'utf8');
}

describe('agent sandbox (P12.03)', () => {
  let sourceDir: string;
  let outsideDir: string;
  let sandboxes: AgentSandbox[];

  beforeEach(async () => {
    sandboxes = [];
    sourceDir = await mkdtemp(join(tmpdir(), 'cutwright-sandbox-source-'));
    outsideDir = await mkdtemp(join(tmpdir(), 'cutwright-sandbox-outside-'));
    await writeFile(join(outsideDir, 'secret.yaml'), 'secret: true\n', 'utf8');
    await writeFile(
      join(sourceDir, 'edit.yaml'),
      `version: 1\ntitle: Demo\ncaptions:\n  overrides:\n    L01: ${OLD_CAPTION_WORDING}\n`,
      'utf8',
    );
    await writeFile(join(sourceDir, 'script.yaml'), 'lines:\n  - L01\n', 'utf8');
    await mkdir(join(sourceDir, 'edit'), { recursive: true });
    await writeFile(join(sourceDir, 'edit', 'choices.json'), '{"L01":"take-2"}\n', 'utf8');
    await mkdir(join(sourceDir, 'refs'), { recursive: true });
    await writeFile(join(sourceDir, 'refs', 'guide.md'), '# Guide\n', 'utf8');
    // A text file without an extension is not one of the sandbox text
    // extensions, so it stays behind with the media.
    await writeFile(join(sourceDir, 'LICENSE'), 'MIT\n', 'utf8');
    // Binary media and hidden state are not edit text files: the sandbox
    // must leave both behind.
    await writeFile(join(sourceDir, 'footage.mp4'), Buffer.from([0, 1, 2, 3]));
    await mkdir(join(sourceDir, '.cutwright'), { recursive: true });
    await writeFile(join(sourceDir, '.cutwright', 'state.yaml'), 'state: 1\n', 'utf8');
    // A symlink out of the edit must never be followed into the sandbox.
    await symlink(join(outsideDir, 'secret.yaml'), join(sourceDir, 'escape.yaml'));
  });

  afterEach(async () => {
    for (const sandbox of sandboxes) {
      await rm(sandbox.dir, { recursive: true, force: true });
    }
    await rm(sourceDir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });

  /**
   * Creates one sandbox from the test source edit and tracks it for
   * cleanup.
   *
   * @param contents - Bundle contents to write, with every part set by default.
   * @returns The created sandbox.
   */
  async function makeSandbox(
    contents: SandboxBundleContents = bundleContents(),
  ): Promise<AgentSandbox> {
    const sandbox = await createSandbox({ sourceEditDir: sourceDir, contents });
    sandboxes.push(sandbox);
    return sandbox;
  }

  it('copies only the authored edit files and writes every bundle part inside the sandbox', async () => {
    const sandbox = await makeSandbox();
    // Selection is explicit (the authored list plus files edit.yaml
    // references): refs/guide.md is text, but the edit never names it,
    // so it stays outside like every other unreferenced file.
    expect(sandbox.copiedFiles).toEqual(['edit.yaml', 'edit/choices.json', 'script.yaml']);
    expect(existsSync(join(sandbox.dir, 'refs', 'guide.md'))).toBe(false);
    expect(existsSync(join(sandbox.dir, 'footage.mp4'))).toBe(false);
    expect(existsSync(join(sandbox.dir, 'LICENSE'))).toBe(false);
    expect(existsSync(join(sandbox.dir, '.cutwright', 'state.yaml'))).toBe(false);
    expect(existsSync(join(sandbox.dir, 'escape.yaml'))).toBe(false);
    expect(sandbox.bundle).toEqual({
      skill: '.bundle/skill.md',
      playbook: '.bundle/playbook.md',
      preset: '.bundle/preset.yaml',
      examples: ['.bundle/examples/golden-a.yaml'],
      notes: [rangeNote()],
      stills: ['.bundle/stills/range-120.png'],
      transcript: '.bundle/transcript.txt',
      findings: [sampleFinding()],
    });
    await expect(readSandboxFile(sandbox, '.bundle/skill.md')).resolves.toBe('# Captions skill\n');
    await expect(readSandboxFile(sandbox, '.bundle/examples/golden-a.yaml')).resolves.toBe(
      'title: Golden A\n',
    );
    await expect(readSandboxFile(sandbox, '.bundle/stills/range-120.png')).resolves.toBe(
      'fake-png-bytes',
    );
    await expect(readSandboxFile(sandbox, '.bundle/transcript.txt')).resolves.toBe(
      'Spoken words.\n',
    );
    const notesOnDisk = JSON.parse(await readSandboxFile(sandbox, '.bundle/notes.json')) as unknown;
    expect(notesOnDisk).toEqual([rangeNote()]);
    expect(await readSandboxFile(sandbox, 'edit.yaml')).toContain(OLD_CAPTION_WORDING);
  });

  it('omits the transcript path when the edit has no transcript', async () => {
    const contents = bundleContents();
    delete contents.transcriptText;
    const sandbox = await makeSandbox(contents);
    expect(sandbox.bundle.transcript).toBeUndefined();
    expect(existsSync(join(sandbox.dir, '.bundle', 'transcript.txt'))).toBe(false);
  });

  it('hashes the same bundle contents to the same input bundle hash', async () => {
    const first = await makeSandbox();
    const second = await makeSandbox();
    expect(first.inputBundleSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(second.inputBundleSha256).toBe(first.inputBundleSha256);
    const third = await makeSandbox(bundleContents({ skillText: '# Other skill\n' }));
    expect(third.inputBundleSha256).not.toBe(first.inputBundleSha256);
  });

  it('points the MCP server at the sandbox, never at the source edit', async () => {
    const sandbox = await makeSandbox();
    const job = buildAgentJob({
      id: 'job-1',
      role: 'station',
      station: 'captions',
      sandboxDir: sandbox.dir,
      bundle: sandbox.bundle,
      model: 'fake-model',
      account: 'fake',
      maxSeconds: 60,
    });
    expect(job.mcp).toEqual({
      command: 'cutwright',
      args: ['mcp', '--edit', sandbox.dir, '--scope', 'captions'],
    });
    expect(sandbox.dir).not.toBe(sourceDir);
    // Every bundle path resolves inside the sandbox, so no bundle read
    // can reach the source edit or any other outside folder.
    const bundlePaths = [
      sandbox.bundle.skill,
      sandbox.bundle.playbook,
      sandbox.bundle.preset,
      ...sandbox.bundle.examples,
      ...sandbox.bundle.stills,
    ];
    for (const bundlePath of bundlePaths) {
      expect(resolve(sandbox.dir, bundlePath).startsWith(`${resolve(sandbox.dir)}/`)).toBe(true);
    }
  });

  it('keeps agent writes in the sandbox copy, leaving the source edit untouched', async () => {
    const sandbox = await makeSandbox();
    const job = buildAgentJob({
      id: 'job-1',
      role: 'station',
      station: 'captions',
      sandboxDir: sandbox.dir,
      bundle: sandbox.bundle,
      model: 'fake-model',
      account: 'fake',
      maxSeconds: 60,
    });
    const adapter = createFakeAdapter({ scenario: 'fix-caption' });
    const result = await adapter.run(job, new AbortController().signal);
    expect(result.outcome).toBe('changed');
    expect(await readSandboxFile(sandbox, 'edit.yaml')).toContain('نسخه‌ی تازه');
    expect(await readFile(join(sourceDir, 'edit.yaml'), 'utf8')).toContain(OLD_CAPTION_WORDING);
  });

  it('refuses a source folder with no edit.yaml', async () => {
    const emptyDir = await mkdtemp(join(tmpdir(), 'cutwright-sandbox-empty-'));
    sandboxes.push({ dir: emptyDir } as AgentSandbox);
    await expect(
      createSandbox({ sourceEditDir: emptyDir, contents: bundleContents() }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E1103' } });
  });

  it('refuses a bundle example name that escapes the sandbox', async () => {
    await expect(
      createSandbox({
        sourceEditDir: sourceDir,
        contents: bundleContents({ examples: [{ name: '../escape.md', text: 'x\n' }] }),
      }),
    ).rejects.toBeInstanceOf(CutwrightError);
  });

  it('refuses a source that is a file or does not exist', async () => {
    await expect(
      createSandbox({ sourceEditDir: join(sourceDir, 'edit.yaml'), contents: bundleContents() }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E1103' } });
    await expect(
      createSandbox({
        sourceEditDir: join(sourceDir, 'no-such-folder'),
        contents: bundleContents(),
      }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E1103' } });
  });

  it('refuses duplicate bundle example names', async () => {
    await expect(
      createSandbox({
        sourceEditDir: sourceDir,
        contents: bundleContents({
          examples: [
            { name: 'golden-a.yaml', text: 'one\n' },
            { name: 'golden-a.yaml', text: 'two\n' },
          ],
        }),
      }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E1104' } });
  });

  it('refuses empty bundle texts', async () => {
    await expect(
      createSandbox({
        sourceEditDir: sourceDir,
        contents: bundleContents({ skillText: '' }),
      }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E1103' } });
    await expect(
      createSandbox({
        sourceEditDir: sourceDir,
        contents: bundleContents({ playbookText: '  \n' }),
      }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E1103' } });
    await expect(
      createSandbox({
        sourceEditDir: sourceDir,
        contents: bundleContents({ presetText: '' }),
      }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E1103' } });
  });

  it('refuses a bad temp root with CR-E1104 instead of a raw filesystem error', async () => {
    await expect(
      createSandbox({
        sourceEditDir: sourceDir,
        contents: bundleContents(),
        tempRoot: join(sourceDir, 'no-such-temp-root'),
      }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E1104' } });
  });

  it('refuses prefix-colliding bundle names early and leaves no temp sandbox behind', async () => {
    const customTempRoot = await mkdtemp(join(tmpdir(), 'cutwright-sandbox-temp-root-'));
    try {
      await expect(
        createSandbox({
          sourceEditDir: sourceDir,
          contents: bundleContents({
            examples: [
              { name: 'a', text: 'one\n' },
              { name: 'a/b', text: 'two\n' },
            ],
          }),
          tempRoot: customTempRoot,
        }),
      ).rejects.toMatchObject({ finding: { code: 'CR-E1104' } });
      const remainingEntries = await readdir(customTempRoot);
      expect(remainingEntries.filter((entry) => entry.startsWith('cutwright-sandbox-'))).toEqual(
        [],
      );
    } finally {
      await rm(customTempRoot, { recursive: true, force: true });
    }
  });

  it('deletes the sandbox on dispose and refuses a folder it did not create', async () => {
    const sandbox = await makeSandbox();
    const sandboxDir = sandbox.dir;
    // A forged record with an empty prefix, or a matching basename
    // over a different folder identity, must never delete anything.
    await expect(disposeSandbox({ ...sandbox, prefix: '' })).rejects.toBeInstanceOf(CutwrightError);
    expect(existsSync(sandboxDir)).toBe(true);
    const plainDir = await mkdtemp(join(tmpdir(), 'cutwright-sandbox-plain-'));
    sandboxes.push({ dir: plainDir } as AgentSandbox);
    await expect(disposeSandbox({ ...sandbox, dir: plainDir })).rejects.toBeInstanceOf(
      CutwrightError,
    );
    expect(existsSync(plainDir)).toBe(true);

    await disposeSandbox(sandbox);
    expect(existsSync(sandboxDir)).toBe(false);
  });

  it('refuses a hidden bundle file name the audit hash could not see', async () => {
    await expect(
      createSandbox({
        sourceEditDir: sourceDir,
        contents: bundleContents({ examples: [{ name: '.hidden.md', text: 'x\n' }] }),
      }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E1104' } });
  });

  it('refuses an oversized bundle part before creating a temp folder', async () => {
    await expect(
      createSandbox({
        sourceEditDir: sourceDir,
        contents: bundleContents({ skillText: 'x'.repeat(5 * 1024 * 1024 + 1) }),
      }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E1104' } });
  });

  it('leaves credential-like exports and unreferenced files outside the sandbox', async () => {
    await writeFile(join(sourceDir, 'api-secret.yaml'), 'token: not-for-agents\n', 'utf8');
    await mkdir(join(sourceDir, 'edit'), { recursive: true });
    await writeFile(join(sourceDir, 'edit', 'words.json'), '[]\n', 'utf8');
    const sandbox = await makeSandbox();
    expect(sandbox.copiedFiles).toContain('edit/words.json');
    expect(sandbox.copiedFiles).not.toContain('api-secret.yaml');
    expect(existsSync(join(sandbox.dir, 'api-secret.yaml'))).toBe(false);
  });

  it('does not copy a sensitive file even when edit.yaml references it', async () => {
    const referencedSource = await mkdtemp(join(tmpdir(), 'cutwright-sandbox-ref-'));
    sandboxes.push({ dir: referencedSource } as AgentSandbox);
    try {
      await writeFile(
        join(referencedSource, 'edit.yaml'),
        'version: 1\ntitle: Demo\nscript: token-export.yaml\n',
        'utf8',
      );
      await writeFile(join(referencedSource, 'token-export.yaml'), '- hello\n', 'utf8');
      const sandbox = await createSandbox({
        sourceEditDir: referencedSource,
        contents: bundleContents(),
      });
      sandboxes.push(sandbox);
      expect(sandbox.copiedFiles).toEqual(['edit.yaml']);
      expect(existsSync(join(sandbox.dir, 'token-export.yaml'))).toBe(false);
    } finally {
      await rm(referencedSource, { recursive: true, force: true });
    }
  });

  it('never copies a symlink standing at an authored path', async () => {
    await symlink(join(outsideDir, 'secret.yaml'), join(sourceDir, 'edit', 'words.json'));
    const sandbox = await makeSandbox();
    expect(sandbox.copiedFiles).not.toContain('edit/words.json');
    expect(existsSync(join(sandbox.dir, 'edit', 'words.json'))).toBe(false);
  });

  it('does not copy an arbitrary text file named by an edit reference', async () => {
    const referencedSource = await mkdtemp(join(tmpdir(), 'cutwright-sandbox-arbitrary-ref-'));
    sandboxes.push({ dir: referencedSource } as AgentSandbox);
    try {
      await writeFile(
        join(referencedSource, 'edit.yaml'),
        'version: 1\ntitle: Demo\nscript: notes.yaml\n',
        'utf8',
      );
      await writeFile(join(referencedSource, 'notes.yaml'), '- not the script\n', 'utf8');
      const sandbox = await createSandbox({
        sourceEditDir: referencedSource,
        contents: bundleContents(),
      });
      sandboxes.push(sandbox);
      expect(sandbox.copiedFiles).toEqual(['edit.yaml']);
      expect(existsSync(join(sandbox.dir, 'notes.yaml'))).toBe(false);
    } finally {
      await rm(referencedSource, { recursive: true, force: true });
    }
  });

  it('refuses a bundle whose parts exceed the aggregate byte cap', async () => {
    const partText = 'x'.repeat(4 * 1024 * 1024);
    const examples = Array.from({ length: 17 }, (_item, index) => ({
      name: `example-${String(index)}.md`,
      text: partText,
    }));
    await expect(
      createSandbox({
        sourceEditDir: sourceDir,
        contents: bundleContents({ examples }),
      }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E1104' } });
  });

  it('counts folders, symlinks and special entries against the tree limit', async () => {
    const tree = await mkdtemp(join(tmpdir(), 'cutwright-sandbox-tree-limit-'));
    try {
      await mkdir(join(tree, 'folder-a'));
      await symlink(join(outsideDir, 'secret.yaml'), join(tree, 'link-a.yaml'));
      await symlink(join(outsideDir, 'secret.yaml'), join(tree, 'link-b.yaml'));
      await expect(scanSandboxFiles(tree, { maxFiles: 2 })).rejects.toMatchObject({
        finding: { code: 'CR-E1104' },
      });
    } finally {
      await rm(tree, { recursive: true, force: true });
    }
  });

  it('refuses a forged dev:ino record for a folder createSandbox did not create', async () => {
    const sandbox = await makeSandbox();
    const forgedDir = await mkdtemp(join(tmpdir(), 'cutwright-sandbox-forged-'));
    sandboxes.push({ dir: forgedDir } as AgentSandbox);
    await writeFile(join(forgedDir, 'keep.txt'), 'keep\n', 'utf8');
    const forgedStat = await lstat(forgedDir);
    await expect(
      disposeSandbox({
        ...sandbox,
        dir: forgedDir,
        dirIdentity: `${String(forgedStat.dev)}:${String(forgedStat.ino)}`,
      }),
    ).rejects.toBeInstanceOf(CutwrightError);
    expect(existsSync(join(forgedDir, 'keep.txt'))).toBe(true);
  });

  it('ignores repeated disposal of the same sandbox', async () => {
    const sandbox = await makeSandbox();
    await disposeSandbox(sandbox);
    expect(existsSync(sandbox.dir)).toBe(false);
    await expect(disposeSandbox(sandbox)).resolves.toBeUndefined();
  });
});
