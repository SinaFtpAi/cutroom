import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { WorkspaceSchema, loadYamlWithSchema } from '@cutwright/schema';

import { runCli } from '../src/index.js';

import {
  captureCli,
  makeTempDir,
  parseEnvelopeJson,
  pathExists,
  readTextFile,
  removeTempDir,
  resultRecord,
  writeTextFile,
} from './support.js';

describe('cutwright init', () => {
  it('scaffolds a valid workspace in a new directory and envelopes it', async () => {
    const parentDir = makeTempDir();
    try {
      const targetDir = join(parentDir, 'new-studio');
      const captured = captureCli({ cwd: parentDir });
      const exitCode = await runCli(['init', targetDir, '--json'], captured.io);

      expect(exitCode).toBe(0);
      const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
      expect(capturedEnvelope.command).toBe('init');
      expect(capturedEnvelope.ok).toBe(true);
      expect(capturedEnvelope.findings).toEqual([]);

      const result = resultRecord(capturedEnvelope);
      expect(result.name).toBe('new-studio');
      expect(result.directory).toBe(targetDir);
      const workspacePath = result.workspace;
      expect(typeof workspacePath).toBe('string');
      if (typeof workspacePath !== 'string') {
        throw new Error('init result must carry the workspace file path');
      }
      expect(pathExists(workspacePath)).toBe(true);
      expect(pathExists(join(targetDir, 'presets'))).toBe(true);
      expect(pathExists(join(targetDir, 'blocks'))).toBe(true);

      const loaded = loadYamlWithSchema(readTextFile(workspacePath), WorkspaceSchema, {
        file: workspacePath,
        env: {},
      });
      expect(loaded.ok, JSON.stringify(loaded.findings)).toBe(true);
      if (loaded.ok) {
        expect(loaded.data.name).toBe('new-studio');
        expect(loaded.data.paths).toEqual({ presets: 'presets', blocks: 'blocks' });
      }
    } finally {
      removeTempDir(parentDir);
    }
  });

  it('keeps a numeric folder name a string in the scaffolded workspace', async () => {
    const parentDir = makeTempDir();
    try {
      const targetDir = join(parentDir, '123');
      const captured = captureCli({ cwd: parentDir });
      const exitCode = await runCli(['init', targetDir, '--json'], captured.io);
      expect(exitCode).toBe(0);
      const result = resultRecord(parseEnvelopeJson(captured.stdoutText()));
      expect(result.name).toBe('123');
      const workspacePath = result.workspace;
      if (typeof workspacePath !== 'string') {
        throw new Error('init result must carry the workspace file path');
      }
      const workspaceText = readTextFile(workspacePath);
      expect(workspaceText).not.toMatch(/^name: 123$/m);
      const loaded = loadYamlWithSchema(workspaceText, WorkspaceSchema, {
        file: workspacePath,
        env: {},
      });
      expect(loaded.ok, JSON.stringify(loaded.findings)).toBe(true);
      if (loaded.ok) {
        expect(typeof loaded.data.name).toBe('string');
        expect(loaded.data.name).toBe('123');
      }
    } finally {
      removeTempDir(parentDir);
    }
  });

  it('creates the workspace in the current directory when no dir is given', async () => {
    const parentDir = makeTempDir();
    try {
      const cwdDir = join(parentDir, 'current-studio');
      writeTextFile(join(cwdDir, 'placeholder.txt'), 'x\n');
      const captured = captureCli({ cwd: cwdDir });
      const exitCode = await runCli(['init', '--json'], captured.io);
      expect(exitCode).toBe(0);
      const result = resultRecord(parseEnvelopeJson(captured.stdoutText()));
      expect(result.name).toBe('current-studio');
      expect(result.directory).toBe(cwdDir);
      expect(pathExists(join(cwdDir, 'cutwright.workspace.yaml'))).toBe(true);
    } finally {
      removeTempDir(parentDir);
    }
  });

  it('refuses to overwrite an existing workspace file', async () => {
    const parentDir = makeTempDir();
    try {
      const targetDir = join(parentDir, 'taken-studio');
      const sentinel =
        'version: 1\nname: taken-studio\ncreators: []\npaths: {presets: presets, blocks: blocks}\n';
      writeTextFile(join(targetDir, 'cutwright.workspace.yaml'), sentinel);

      const captured = captureCli({ cwd: parentDir });
      const exitCode = await runCli(['init', targetDir, '--json'], captured.io);
      expect(exitCode).toBe(1);
      const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
      expect(capturedEnvelope.ok).toBe(false);
      expect(capturedEnvelope.findings.map((item) => item.code)).toEqual(['CR-E8003']);
      // The existing file is untouched: init never clobbers a workspace.
      expect(readTextFile(join(targetDir, 'cutwright.workspace.yaml'))).toBe(sentinel);
    } finally {
      removeTempDir(parentDir);
    }
  });

  it('reports a folder it cannot create as CR-E8004', async () => {
    const parentDir = makeTempDir();
    try {
      // A regular file where a folder would have to go makes every mkdir
      // under it fail; init must say so as a finding, not a stack trace.
      writeTextFile(join(parentDir, 'blocker'), 'not a folder\n');
      const captured = captureCli({ cwd: parentDir });
      const exitCode = await runCli(
        ['init', join(parentDir, 'blocker', 'studio'), '--json'],
        captured.io,
      );
      expect(exitCode).toBe(1);
      const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
      expect(capturedEnvelope.findings.map((item) => item.code)).toEqual(['CR-E8004']);
    } finally {
      removeTempDir(parentDir);
    }
  });

  it('prints a human summary naming the created workspace', async () => {
    const parentDir = makeTempDir();
    try {
      const targetDir = join(parentDir, 'human-studio');
      const captured = captureCli({ cwd: parentDir });
      const exitCode = await runCli(['init', targetDir], captured.io);
      expect(exitCode).toBe(0);
      expect(captured.stdoutText()).toContain('Created workspace human-studio');
      expect(captured.stdoutText()).toContain(join(targetDir, 'cutwright.workspace.yaml'));
      expect(captured.stdoutText()).toContain('init: ok');
    } finally {
      removeTempDir(parentDir);
    }
  });
});
