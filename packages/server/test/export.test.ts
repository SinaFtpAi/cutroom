import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { CutroomError } from '@cutroom/core';

import {
  EXPORT_IO_CODE,
  ExportService,
  GIT_MIRROR_CODE,
  PULL_FOLDER_CODE,
  STALE_VERSION_CODE,
  VersionService,
  importExportDirectory,
  pullEdit,
  pushEdit,
  readExportDirectory,
} from '../src/index.js';

/** Temporary roots created by each test. */
const tempDirs: string[] = [];

afterEach(() => {
  for (const directory of tempDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * Creates one scratch directory removed after the test.
 *
 * @param prefix - Prefix for the temporary folder.
 * @returns Its absolute path.
 */
function tempDir(prefix = 'cutroom-export-'): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(directory);
  return directory;
}

/**
 * Extracts the finding code from a promise expected to reject.
 *
 * @param promise - Promise under test.
 * @param expectedCode - Expected finding code.
 * @returns The CutroomError.
 */
async function expectFinding(
  promise: Promise<unknown>,
  expectedCode: string,
): Promise<CutroomError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(CutroomError);
    const cutroomError = error as CutroomError;
    expect(cutroomError.finding.code).toBe(expectedCode);
    return cutroomError;
  }
  throw new Error(`expected finding ${expectedCode}`);
}

/**
 * Builds a VersionService with a deterministic clock.
 *
 * @returns The service.
 */
function makeVersions(): VersionService {
  let tick = Date.parse('2026-12-14T10:00:00.000Z');
  return new VersionService({
    now: () => {
      tick += 1000;
      return new Date(tick);
    },
  });
}

/** Edit ids used by export fixtures. */
const REEL_EDIT_ID = '0193b0c4-7a2e-7c3d-8f00-0000000000e1';
const STORY_EDIT_ID = '0193b0c4-7a2e-7c3d-8f00-0000000000e2';

/**
 * Seeds two formats and two edits into one service.
 *
 * @param service - Service to seed.
 * @returns The created format ids by creator/kind.
 */
async function seedCatalog(service: VersionService): Promise<Record<string, string>> {
  const reelFormat = await service.createFormat({
    workspaceId: '0193b0c4-7a2e-7c3d-8f00-0000000000b1',
    creatorId: '0193b0c4-7a2e-7c3d-8f00-0000000000c1',
    kind: 'reel',
    creatorSlug: 'sina',
    workspaceName: 'studio',
  });
  await service.publishFormatVersion(reelFormat.id, {
    preset: { version: 1, format: { fps: 30 } },
    playbook: 'Open with the strongest line.\n',
    reason: 'Initial reel preset.',
    actor: 'user:owner-1',
  });
  const storyFormat = await service.createFormat({
    workspaceId: '0193b0c4-7a2e-7c3d-8f00-0000000000b1',
    creatorId: '0193b0c4-7a2e-7c3d-8f00-0000000000c2',
    kind: 'story',
    creatorSlug: 'siavash',
    workspaceName: 'studio',
  });
  await service.publishFormatVersion(storyFormat.id, {
    preset: { version: 1, language: { digits: 'persian' } },
    playbook: '',
    reason: 'Initial story preset.',
    actor: 'user:owner-1',
  });
  await service.createEdit({
    editId: REEL_EDIT_ID,
    projectId: '0193b0c4-7a2e-7c3d-8f00-0000000000d1',
    title: 'Launch reel',
    kind: 'reel',
    spec: {
      version: 1,
      kind: 'reel',
      preset: 'sina/reel',
      title: 'Launch reel',
      sources: [{ id: 'A', path: 'footage/launch.mov' }],
      segments: [{ id: 'L01', source: 'A', in: 0, out: 2.5 }],
      cues: [{ block: 'card-intro', at: { seconds: 0 }, layer: 'front' }],
    },
    author: 'user:creator-1',
    reason: 'First reel version.',
    formatId: reelFormat.id,
    creatorSlug: 'sina',
    slug: 'launch-reel',
    number: 15,
  });
  await service.createEdit({
    editId: STORY_EDIT_ID,
    projectId: '0193b0c4-7a2e-7c3d-8f00-0000000000d1',
    title: 'Night story',
    kind: 'story',
    spec: {
      version: 1,
      kind: 'story',
      preset: 'siavash/story',
      title: 'Night story',
      sources: [{ id: 'A', path: 'footage/night.mov' }],
      segments: [
        { id: 'L01', source: 'A', in: 0, out: 3.6 },
        { id: 'L02', source: 'A', in: 4.4, out: 8.1 },
      ],
    },
    author: 'user:creator-1',
    reason: 'First story version.',
    formatId: storyFormat.id,
    creatorSlug: 'siavash',
    slug: 'night-story',
    number: 1,
  });
  return { 'sina/reel': reelFormat.id, 'siavash/story': storyFormat.id };
}

/**
 * Lists every file under a directory as sorted POSIX relative paths.
 *
 * @param directory - Root to walk.
 * @returns Relative file paths.
 */
function listFiles(directory: string): string[] {
  const files: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const entryPath = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(entryPath);
      } else if (entry.isFile()) {
        files.push(relative(directory, entryPath).split('\\').join('/'));
      }
    }
  };
  walk(directory);
  return files.sort();
}

/** Expected text files for {@link seedCatalog}. */
const EXPECTED_FILES = [
  'creators/siavash/stories/01-night-story/edit.yaml',
  'creators/sina/reels/15-launch-reel/edit.yaml',
  'cutroom.workspace.yaml',
  'formats/siavash/story/golden.yaml',
  'formats/siavash/story/playbook.md',
  'formats/sina/reel/golden.yaml',
  'formats/sina/reel/playbook.md',
  'presets/siavash/story.yaml',
  'presets/sina/reel.yaml',
];

describe('plain-file export (P9.13)', () => {
  it('writes every format and edit as plain files and never media', async () => {
    const service = makeVersions();
    await seedCatalog(service);
    const out = tempDir();
    const exporter = new ExportService({ versions: service });

    // A stale media file left in the managed tree must not survive an export.
    const staleMedia = join(out, 'creators/sina/reels/15-launch-reel/footage/clip.mp4');
    mkdirSync(dirname(staleMedia), { recursive: true });
    writeFileSync(staleMedia, 'not a real video');

    const result = await exporter.exportAll({ dir: out });
    expect(result.files).toEqual(EXPECTED_FILES);
    expect(result.formats).toBe(2);
    expect(result.edits).toBe(2);
    expect(listFiles(out)).toEqual(EXPECTED_FILES);
    expect(existsSync(staleMedia)).toBe(false);
    for (const file of result.files) {
      expect(file.endsWith('.yaml') || file.endsWith('.md')).toBe(true);
    }

    const workspaceText = readFileSync(join(out, 'cutroom.workspace.yaml'), 'utf8');
    expect(workspaceText).toContain('name: studio');
    expect(workspaceText).toContain('- siavash');
    expect(workspaceText).toContain('- sina');
    const editText = readFileSync(
      join(out, 'creators/sina/reels/15-launch-reel/edit.yaml'),
      'utf8',
    );
    expect(editText).toContain('title: Launch reel');
    expect(editText).not.toContain('clip.mp4');
    const playbookText = readFileSync(join(out, 'formats/sina/reel/playbook.md'), 'utf8');
    expect(playbookText).toBe('Open with the strongest line.\n');

    const parsed = await readExportDirectory(out);
    expect(parsed.workspace.name).toBe('studio');
    expect(parsed.formats).toHaveLength(2);
    expect(parsed.edits).toHaveLength(2);
    const reelEdit = parsed.edits.find((entry) => entry.folder === '15-launch-reel');
    expect(reelEdit?.spec.title).toBe('Launch reel');
    expect(reelEdit?.number).toBe(15);
  });

  it('round-trips export then import to byte-identical specs', async () => {
    const source = makeVersions();
    await seedCatalog(source);
    const firstDir = tempDir();
    await new ExportService({ versions: source }).exportAll({ dir: firstDir });
    const firstFiles = listFiles(firstDir);
    const firstBytes = new Map(
      firstFiles.map((file) => [file, readFileSync(join(firstDir, file), 'utf8')]),
    );

    const target = makeVersions();
    const imported = await importExportDirectory(target, firstDir);
    expect(imported.formats).toBe(2);
    expect(imported.edits).toBe(2);

    const secondDir = tempDir();
    const secondResult = await new ExportService({ versions: target }).exportAll({
      dir: secondDir,
    });
    expect(secondResult.files).toEqual(firstFiles);
    expect(listFiles(secondDir)).toEqual(firstFiles);
    for (const file of firstFiles) {
      expect(readFileSync(join(secondDir, file), 'utf8'), file).toBe(firstBytes.get(file));
    }

    const importedFormat = (await target.listFormats()).find(
      (format) => format.creatorSlug === 'sina',
    );
    expect(importedFormat).toBeDefined();
    const formats = await target.listFormats();
    const sina = formats.find((format) => format.creatorSlug === 'sina');
    if (sina === undefined) {
      throw new Error('imported sina format is missing');
    }
    const versions = await target.listFormatVersions(sina.id);
    expect(versions[0]?.preset).toEqual({ version: 1, format: { fps: 30 } });
    expect(versions[0]?.playbook).toBe('Open with the strongest line.\n');
    expect(importedFormat?.id).toBe(sina.id);
  });

  it('commits and pushes the export to a configured git mirror', async () => {
    const service = makeVersions();
    await seedCatalog(service);
    const out = tempDir();
    const root = tempDir();
    const mirror = join(root, 'mirror');
    const bare = join(root, 'bare.git');
    mkdirSync(mirror, { recursive: true });
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
    execFileSync('git', ['init', '-q', '-b', 'main', mirror]);
    execFileSync('git', ['-C', mirror, 'remote', 'add', 'origin', bare]);

    const exporter = new ExportService({ versions: service });
    const result = await exporter.exportAll({ dir: out, gitMirror: mirror });
    expect(result.gitMirror?.changed).toBe(true);
    expect(result.gitMirror?.pushed).toBe(true);
    expect(result.gitMirror?.commit).toMatch(/^[0-9a-f]{40}$/);
    const treeFile = execFileSync(
      'git',
      ['--git-dir', bare, 'show', 'HEAD:creators/sina/reels/15-launch-reel/edit.yaml'],
      { encoding: 'utf8' },
    );
    expect(treeFile).toBe(
      readFileSync(join(out, 'creators/sina/reels/15-launch-reel/edit.yaml'), 'utf8'),
    );
    const tracked = execFileSync(
      'git',
      ['--git-dir', bare, 'ls-tree', '-r', '--name-only', 'HEAD'],
      {
        encoding: 'utf8',
      },
    )
      .trim()
      .split('\n')
      .sort();
    expect(tracked).toEqual(EXPECTED_FILES);

    const again = await exporter.exportAll({ dir: out, gitMirror: mirror });
    expect(again.gitMirror?.changed).toBe(false);

    const notRepo = tempDir();
    await expectFinding(exporter.exportAll({ dir: out, gitMirror: notRepo }), GIT_MIRROR_CODE);
    expect(statSync(mirror).isDirectory()).toBe(true);
    expect(statSync(bare).isDirectory()).toBe(true);
  });

  it('refuses malformed export folders with a finding', async () => {
    const empty = tempDir();
    await expectFinding(readExportDirectory(empty), EXPORT_IO_CODE);
    const broken = tempDir();
    writeFileSync(
      join(broken, 'cutroom.workspace.yaml'),
      'version: 1\nname: demo\ncreators: []\npaths: {presets: presets, blocks: blocks}\n',
    );
    mkdirSync(join(broken, 'creators/sina/reels/01-bad'), { recursive: true });
    writeFileSync(
      join(broken, 'creators/sina/reels/01-bad/edit.yaml'),
      'version: 1\nkind: nope\npreset: sina/reel\ntitle: Bad\nsources: []\n',
    );
    await expectFinding(readExportDirectory(broken), EXPORT_IO_CODE);
  });
});

describe('pull and push (P9.13)', () => {
  it('pulls one edit into a workspace folder and pushes its changed spec back', async () => {
    const service = makeVersions();
    await seedCatalog(service);
    const directory = tempDir();
    const pulled = await pullEdit(service, REEL_EDIT_ID, directory);
    expect(pulled.editId).toBe(REEL_EDIT_ID);
    expect(pulled.editFolder).toBe('creators/sina/reels/15-launch-reel');
    const editFile = join(directory, pulled.editFolder, 'edit.yaml');
    expect(readFileSync(editFile, 'utf8')).toContain('title: Launch reel');
    const pullMeta = JSON.parse(
      readFileSync(join(directory, pulled.editFolder, '.cutroom/pull.json'), 'utf8'),
    ) as { editId: string; versionId: string };
    expect(pullMeta.editId).toBe(REEL_EDIT_ID);
    expect(pullMeta.versionId).toBe(pulled.versionId);
    expect(existsSync(join(directory, 'presets/sina/reel.yaml'))).toBe(true);
    expect(existsSync(join(directory, 'cutroom.workspace.yaml'))).toBe(true);

    writeFileSync(
      editFile,
      readFileSync(editFile, 'utf8').replace('title: Launch reel', 'title: Launch reel v2'),
    );
    const pushed = await pushEdit(service, directory, { actor: 'user:editor-1' });
    expect(pushed.version.parentId).toBe(pulled.versionId);
    expect(pushed.version.author).toBe('user:editor-1');
    expect(pushed.version.reason).toContain('15-launch-reel');
    const latest = await service.latestVersion(REEL_EDIT_ID);
    expect(latest.spec.title).toBe('Launch reel v2');
    const updatedMeta = JSON.parse(
      readFileSync(join(directory, pulled.editFolder, '.cutroom/pull.json'), 'utf8'),
    ) as { versionId: string };
    expect(updatedMeta.versionId).toBe(pushed.version.id);

    // Editing again from the synced folder pushes on top of the new head.
    writeFileSync(
      editFile,
      readFileSync(editFile, 'utf8').replace('Launch reel v2', 'Launch reel v3'),
    );
    const pushedAgain = await pushEdit(service, editFile.replace(/\/edit\.yaml$/, ''), {
      actor: 'user:editor-1',
      reason: 'Third title.',
    });
    expect(pushedAgain.version.parentId).toBe(pushed.version.id);
    expect((await service.latestVersion(REEL_EDIT_ID)).spec.title).toBe('Launch reel v3');
  });

  it('refuses a stale push when its base version is not the latest', async () => {
    const service = makeVersions();
    await seedCatalog(service);
    const directory = tempDir();
    const pulled = await pullEdit(service, REEL_EDIT_ID, directory);
    // Another writer advances the edit after this folder was pulled.
    const other = await service.appendEditVersion({
      editId: REEL_EDIT_ID,
      spec: { ...(await service.latestVersion(REEL_EDIT_ID)).spec, title: 'Changed elsewhere' },
      author: 'user:other-1',
      reason: 'Other edit.',
      baseVersionId: pulled.versionId,
    });
    const editFile = join(directory, pulled.editFolder, 'edit.yaml');
    writeFileSync(editFile, readFileSync(editFile, 'utf8').replace('Launch reel', 'Stale change'));
    const error = await expectFinding(
      pushEdit(service, directory, { actor: 'user:editor-1' }),
      STALE_VERSION_CODE,
    );
    expect(error.finding.data).toMatchObject({
      editId: REEL_EDIT_ID,
      baseVersionId: pulled.versionId,
      latestVersionId: other.id,
    });
    const latest = await service.latestVersion(REEL_EDIT_ID);
    expect(latest.id).toBe(other.id);
    expect(latest.spec.title).toBe('Changed elsewhere');
  });

  it('refuses missing or malformed pull folders with typed findings', async () => {
    const service = makeVersions();
    await seedCatalog(service);
    const none = tempDir();
    await expectFinding(pushEdit(service, none, { actor: 'user:editor-1' }), PULL_FOLDER_CODE);

    const directory = tempDir();
    const pulled = await pullEdit(service, REEL_EDIT_ID, directory);
    const editDir = join(directory, pulled.editFolder);
    writeFileSync(join(editDir, 'edit.yaml'), 'version: 1\nkind: not-a-kind\n');
    await expectFinding(pushEdit(service, directory, { actor: 'user:editor-1' }), EXPORT_IO_CODE);

    writeFileSync(join(editDir, '.cutroom/pull.json'), '{"version":1}');
    await expectFinding(pushEdit(service, directory, { actor: 'user:editor-1' }), PULL_FOLDER_CODE);

    // Two pulled edits make a workspace-level push ambiguous.
    const secondDir = tempDir();
    await pullEdit(service, STORY_EDIT_ID, secondDir);
    await pullEdit(service, STORY_EDIT_ID, directory);
    await expectFinding(pushEdit(service, directory, { actor: 'user:editor-1' }), PULL_FOLDER_CODE);
    await expectFinding(pullEdit(service, 'missing-edit', tempDir()), 'CR-E9624');
  });
});
