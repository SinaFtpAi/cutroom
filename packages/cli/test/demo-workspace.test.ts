import { statSync } from 'node:fs';
import { join } from 'node:path';

import { DemoProjectsFileSchema, STATION_NAMES } from '@cutwright/server';
import { WorkspaceSchema, loadYamlWithSchema } from '@cutwright/schema';
import { describe, expect, it } from 'vitest';

import { runCli } from '../src/index.js';

import {
  asArray,
  asRecord,
  captureCli,
  makeTempDir,
  parseEnvelopeJson,
  pathExists,
  readTextFile,
  removeTempDir,
  resultRecord,
  writeTextFile,
} from './support.js';

describe('cutwright init --demo', () => {
  it('seeds a workspace with two creators, six formats, three projects and seven edits', async () => {
    const parentDir = makeTempDir();
    try {
      const targetDir = join(parentDir, 'demo-studio');
      const captured = captureCli({ cwd: parentDir });
      const exitCode = await runCli(['init', targetDir, '--demo', '--json'], captured.io);
      expect(exitCode).toBe(0);
      const envelope = parseEnvelopeJson(captured.stdoutText());
      expect(envelope.ok).toBe(true);
      expect(envelope.findings).toEqual([]);
      const result = resultRecord(envelope);
      expect(result.name).toBe('demo-studio');
      expect(result.directory).toBe(targetDir);
      const workspaceFile = result.workspace;
      if (typeof workspaceFile !== 'string') {
        throw new Error('init --demo result must carry the workspace file path');
      }
      expect(pathExists(workspaceFile)).toBe(true);

      const loaded = loadYamlWithSchema(readTextFile(workspaceFile), WorkspaceSchema, {
        file: workspaceFile,
        env: {},
      });
      expect(loaded.ok, JSON.stringify(loaded.findings)).toBe(true);
      if (loaded.ok) {
        expect(loaded.data.creators).toEqual(['demo-en', 'demo-fa']);
        expect(loaded.data.paths).toEqual({ presets: 'presets', blocks: 'blocks' });
      }

      const demo = asRecord(result.demo, 'demo result');
      expect(asArray(demo.creators, 'creators')).toEqual(['demo-en', 'demo-fa']);
      expect(asArray(demo.formats, 'formats')).toHaveLength(6);
      expect(asArray(demo.projects, 'projects')).toHaveLength(3);
      const edits = asArray(demo.edits, 'edits');
      expect(edits).toHaveLength(7);
      const stations = edits.map((entry) => {
        const record = asRecord(entry, 'edit');
        expect(pathExists(String(record.editFile))).toBe(true);
        const footageFile = String(record.footageFile);
        expect(pathExists(footageFile)).toBe(true);
        const bytes = statSync(footageFile).size;
        expect(bytes).toBeGreaterThan(0);
        expect(bytes).toBeLessThan(50 * 1024 * 1024);
        return String(record.station);
      });
      expect([...stations].sort()).toEqual([...STATION_NAMES].sort());

      for (const creator of ['demo-en', 'demo-fa']) {
        for (const kind of ['reel', 'story', 'youtube']) {
          expect(pathExists(join(targetDir, 'presets', creator, `${kind}.yaml`))).toBe(true);
          expect(pathExists(join(targetDir, 'formats', creator, kind, 'playbook.md'))).toBe(true);
        }
      }
      const projectsFile = join(targetDir, '.cutwright', 'demo-projects.yaml');
      expect(pathExists(projectsFile)).toBe(true);
      const projectsLoaded = loadYamlWithSchema(
        readTextFile(projectsFile),
        DemoProjectsFileSchema,
        { file: projectsFile, env: {}, envAllowedKeyPaths: [] },
      );
      expect(projectsLoaded.ok, JSON.stringify(projectsLoaded.findings)).toBe(true);
      if (projectsLoaded.ok) {
        expect(projectsLoaded.data.projects).toHaveLength(3);
      }
      expect(pathExists(join(targetDir, 'SOURCES.md'))).toBe(true);
    } finally {
      removeTempDir(parentDir);
    }
  }, 30_000);

  it('lints the seeded demo workspace clean', async () => {
    const parentDir = makeTempDir();
    try {
      const targetDir = join(parentDir, 'linted-demo');
      const initCapture = captureCli({ cwd: parentDir });
      expect(await runCli(['init', targetDir, '--demo', '--json'], initCapture.io)).toBe(0);
      const lintCapture = captureCli({ cwd: parentDir });
      const lintCode = await runCli(['lint', targetDir, '--json'], lintCapture.io);
      expect(lintCode).toBe(0);
      expect(parseEnvelopeJson(lintCapture.stdoutText()).findings).toEqual([]);
    } finally {
      removeTempDir(parentDir);
    }
  }, 30_000);

  it('refuses to overwrite an existing workspace with --demo', async () => {
    const parentDir = makeTempDir();
    try {
      const targetDir = join(parentDir, 'taken');
      const sentinel =
        'version: 1\nname: taken\ncreators: []\npaths: {presets: presets, blocks: blocks}\n';
      writeTextFile(join(targetDir, 'cutwright.workspace.yaml'), sentinel);
      const captured = captureCli({ cwd: parentDir });
      const exitCode = await runCli(['init', targetDir, '--demo', '--json'], captured.io);
      expect(exitCode).toBe(1);
      const envelope = parseEnvelopeJson(captured.stdoutText());
      expect(envelope.ok).toBe(false);
      expect(envelope.findings.map((item) => item.code)).toEqual(['CR-E8003']);
      expect(readTextFile(join(targetDir, 'cutwright.workspace.yaml'))).toBe(sentinel);
    } finally {
      removeTempDir(parentDir);
    }
  });

  it('prints a human summary naming the demo counts', async () => {
    const parentDir = makeTempDir();
    try {
      const targetDir = join(parentDir, 'human-demo');
      const captured = captureCli({ cwd: parentDir });
      const exitCode = await runCli(['init', targetDir, '--demo'], captured.io);
      expect(exitCode).toBe(0);
      expect(captured.stdoutText()).toContain('Created demo workspace human-demo');
      expect(captured.stdoutText()).toContain('2 creators, 6 formats, 3 projects and 7 edits');
    } finally {
      removeTempDir(parentDir);
    }
  }, 30_000);
});
