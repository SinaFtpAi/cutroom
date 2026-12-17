import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { stringifyYamlValue } from '@cutwright/schema';
import { FileVersionStore, VersionService } from '@cutwright/server';

import { runCli } from '../src/index.js';

import { captureCli, parseEnvelopeJson, resultRecord } from './support.js';

/** Fixed edit id and project id for CLI pull/push tests. */
const EDIT_ID = '0193b0c4-7a2e-7c3d-8f00-0000000000e1';
const PROJECT_ID = '0193b0c4-7a2e-7c3d-8f00-0000000000a1';

/** Temporary directories created per test. */
const tempDirs: string[] = [];

afterEach(() => {
  for (const directory of tempDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * Creates one scratch directory removed after the test.
 *
 * @returns Absolute path.
 */
function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'cutwright-cli-export-'));
  tempDirs.push(directory);
  return directory;
}

/**
 * Seeds one format and edit backed by a shared data file.
 *
 * @param dataFile - Path of the CLI datastore.
 * @returns The edit id.
 */
async function seedStore(dataFile: string): Promise<void> {
  let tick = Date.parse('2026-12-14T10:00:00.000Z');
  const versions = new VersionService({
    store: new FileVersionStore(dataFile),
    now: () => {
      tick += 1000;
      return new Date(tick);
    },
  });
  const format = await versions.createFormat({
    workspaceId: '0193b0c4-7a2e-7c3d-8f00-0000000000b1',
    creatorId: '0193b0c4-7a2e-7c3d-8f00-0000000000c1',
    kind: 'story',
    creatorSlug: 'demo2',
    workspaceName: 'studio',
  });
  await versions.publishFormatVersion(format.id, {
    preset: { version: 1 },
    playbook: 'Keep the pace.',
    reason: 'Initial format.',
    actor: 'user:owner-1',
  });
  await versions.createEdit({
    editId: EDIT_ID,
    projectId: PROJECT_ID,
    title: 'CLI story',
    kind: 'story',
    spec: {
      version: 1,
      kind: 'story',
      preset: 'demo2/story',
      title: 'CLI story',
      sources: [{ id: 'A', path: 'footage/cli.mov' }],
      segments: [{ id: 'L01', source: 'A', in: 0, out: 2 }],
    },
    author: 'user:creator-1',
    reason: 'First version.',
    formatId: format.id,
    creatorSlug: 'demo2',
    slug: 'cli-story',
    number: 1,
  });
}

describe('cutwright pull, push and export (P9.13)', () => {
  it('pulls an edit from the store, pushes a changed spec and refuses a stale push', async () => {
    const root = tempDir();
    const dataFile = join(root, 'datastore.json');
    await seedStore(dataFile);
    const env = { CUTWRIGHT_DATA_FILE: dataFile };

    const pullDir = join(root, 'workspace');
    const pullCapture = captureCli({ cwd: root, env });
    const pullExit = await runCli(['pull', EDIT_ID, pullDir, '--json'], pullCapture.io);
    expect(pullExit, pullCapture.stdoutText()).toBe(0);
    const pullEnvelope = parseEnvelopeJson(pullCapture.stdoutText());
    const pullResult = resultRecord(pullEnvelope);
    expect(pullResult.editId).toBe(EDIT_ID);
    const editFolder = join(pullDir, String(pullResult.editFolder));
    expect(existsSync(join(editFolder, 'edit.yaml'))).toBe(true);

    const editedSpec = {
      version: 1,
      kind: 'story',
      preset: 'demo2/story',
      title: 'CLI story edited',
      sources: [{ id: 'A', path: 'footage/cli.mov' }],
      segments: [{ id: 'L01', source: 'A', in: 0, out: 2 }],
    };
    writeFileSync(join(editFolder, 'edit.yaml'), stringifyYamlValue(editedSpec), 'utf8');

    const pushCapture = captureCli({ cwd: root, env: { ...env, CUTWRIGHT_USER_NAME: 'editor' } });
    const pushExit = await runCli(['push', pullDir, '--json'], pushCapture.io);
    expect(pushExit, pushCapture.stdoutText()).toBe(0);
    const pushEnvelope = parseEnvelopeJson(pushCapture.stdoutText());
    const pushResult = resultRecord(pushEnvelope);
    expect(pushResult.versionId).toBeTypeOf('string');
    expect(pushResult.author).toBe('user:editor');

    const readService = new VersionService({ store: new FileVersionStore(dataFile) });
    const latest = await readService.latestVersion(EDIT_ID);
    expect(latest.spec.title).toBe('CLI story edited');

    // Advance the edit outside this folder, then retry the old base marker.
    const advanced = await readService.appendEditVersion({
      editId: EDIT_ID,
      spec: editedSpec,
      author: 'user:other-1',
      reason: 'Advanced elsewhere.',
      baseVersionId: latest.id,
    });
    const staleDir = join(root, 'stale');
    // Copy the folder as it stands; its pull marker names the advanced base.
    const pullCapture2 = captureCli({ cwd: root, env });
    const pullExit2 = await runCli(['pull', EDIT_ID, staleDir, '--json'], pullCapture2.io);
    expect(pullExit2, pullCapture2.stdoutText()).toBe(0);
    const staleEditFile = join(
      staleDir,
      String(resultRecord(parseEnvelopeJson(pullCapture2.stdoutText())).editFolder),
      'edit.yaml',
    );
    writeFileSync(staleEditFile, stringifyYamlValue({ ...editedSpec, title: 'Stale' }), 'utf8');
    // Advance again so the second folder's base is no longer latest.
    await readService.appendEditVersion({
      editId: EDIT_ID,
      spec: editedSpec,
      author: 'user:other-2',
      reason: 'Advanced again.',
      baseVersionId: advanced.id,
    });
    const staleCapture = captureCli({ cwd: root, env });
    const staleExit = await runCli(['push', staleDir, '--json'], staleCapture.io);
    expect(staleExit).toBe(1);
    const staleEnvelope = parseEnvelopeJson(staleCapture.stdoutText());
    expect(staleEnvelope.findings[0]?.code).toBe('CR-E9631');
  });

  it('exports every format and edit to plain files and reports the files', async () => {
    const root = tempDir();
    const dataFile = join(root, 'datastore.json');
    await seedStore(dataFile);
    const outDir = join(root, 'exported');
    const capture = captureCli({ cwd: root, env: { CUTWRIGHT_DATA_FILE: dataFile } });
    const exit = await runCli(['export', '--dir', outDir, '--json'], capture.io);
    expect(exit, capture.stdoutText()).toBe(0);
    const result = resultRecord(parseEnvelopeJson(capture.stdoutText()));
    expect(result.formats).toBe(1);
    expect(result.edits).toBe(1);
    expect(existsSync(join(outDir, 'creators/demo2/stories/01-cli-story/edit.yaml'))).toBe(true);
    expect(existsSync(join(outDir, 'presets/demo2/story.yaml'))).toBe(true);
    expect(readFileSync(join(outDir, 'presets/demo2/story.yaml'), 'utf8')).toContain('version: 1');
  });

  it('reads export.dir from --config and refuses a missing config file', async () => {
    const root = tempDir();
    const dataFile = join(root, 'datastore.json');
    await seedStore(dataFile);
    const configuredDir = join(root, 'configured-export');
    const configPath = join(root, 'factory.yaml');
    writeFileSync(
      configPath,
      [`version: 1`, 'export:', `  dir: ${configuredDir}`, '  git_mirror: null', ''].join('\n'),
      'utf8',
    );
    const capture = captureCli({ cwd: root, env: { CUTWRIGHT_DATA_FILE: dataFile } });
    const exit = await runCli(['export', '--config', configPath, '--json'], capture.io);
    expect(exit, capture.stdoutText()).toBe(0);
    const result = resultRecord(parseEnvelopeJson(capture.stdoutText()));
    expect(result.dir).toBe(configuredDir);
    expect(existsSync(join(configuredDir, 'presets/demo2/story.yaml'))).toBe(true);

    const missingCapture = captureCli({ cwd: root, env: { CUTWRIGHT_DATA_FILE: dataFile } });
    const missingExit = await runCli(
      ['export', '--config', join(root, 'missing.yaml'), '--json'],
      missingCapture.io,
    );
    expect(missingExit).toBe(1);
    expect(parseEnvelopeJson(missingCapture.stdoutText()).findings[0]?.code).toBe('CR-E9505');
  });

  it('reports a missing edit as a finding', async () => {
    const root = tempDir();
    const dataFile = join(root, 'datastore.json');
    await seedStore(dataFile);
    const capture = captureCli({ cwd: root, env: { CUTWRIGHT_DATA_FILE: dataFile } });
    const exit = await runCli(
      ['pull', '0193b0c4-7a2e-7c3d-8f00-000000000099', root, '--json'],
      capture.io,
    );
    expect(exit).toBe(1);
    expect(parseEnvelopeJson(capture.stdoutText()).findings[0]?.code).toBe('CR-E9624');
  });
});
