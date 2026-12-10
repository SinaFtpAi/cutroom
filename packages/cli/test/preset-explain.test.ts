import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { runCli } from '../src/index.js';

import {
  asArray,
  asRecord,
  captureCli,
  makeTempDir,
  parseEnvelopeJson,
  removeTempDir,
  repoRoot,
  resultRecord,
  writeTextFile,
  writeWorkspaceFixture,
} from './support.js';

/**
 * Reads the explanation entries of a `preset explain` envelope result.
 *
 * @param result - The envelope result record.
 * @returns The entry records, in envelope order.
 */
function explanationEntries(result: Record<string, unknown>): Record<string, unknown>[] {
  return asArray(result.entries, 'preset entries').map((entry, index) =>
    asRecord(entry, `preset entry ${String(index)}`),
  );
}

describe('cutroom preset explain', () => {
  it('explains a workspace preset with the layer that set each key', async () => {
    const captured = captureCli({ cwd: repoRoot });
    const exitCode = await runCli(
      ['preset', 'explain', 'sina/reel', '--json', '--workspace', 'examples/reel-min'],
      captured.io,
    );
    expect(exitCode).toBe(0);
    const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
    expect(capturedEnvelope.command).toBe('preset explain');
    expect(capturedEnvelope.ok).toBe(true);
    expect(capturedEnvelope.findings).toEqual([]);

    const result = resultRecord(capturedEnvelope);
    expect(result.preset).toBe('sina/reel');
    const entries = explanationEntries(result);
    expect(entries.length).toBeGreaterThan(10);
    const keyPaths = entries.map((entry) => entry.keyPath);
    expect(keyPaths).toEqual([...keyPaths].sort());

    const fpsEntry = entries.find((entry) => entry.keyPath === 'format.fps');
    expect(fpsEntry).toMatchObject({ value: 30, origin: 'base/reel' });
    const creatorEntry = entries.find((entry) => entry.keyPath === 'creator.id');
    expect(creatorEntry).toMatchObject({ value: 'sina', origin: 'sina/reel' });
    const loudnessEntry = entries.find((entry) => entry.keyPath === 'sound.master.lufs');
    expect(loudnessEntry).toMatchObject({ value: -14, origin: 'base/reel' });
  });

  it('narrows the explanation to one --key subtree', async () => {
    const captured = captureCli({ cwd: repoRoot });
    const exitCode = await runCli(
      [
        'preset',
        'explain',
        'sina/reel',
        '--key',
        'sound.master',
        '--json',
        '--workspace',
        'examples/reel-min',
      ],
      captured.io,
    );
    expect(exitCode).toBe(0);
    const result = resultRecord(parseEnvelopeJson(captured.stdoutText()));
    expect(result.keyPath).toBe('sound.master');
    const entries = explanationEntries(result);
    expect(entries.map((entry) => entry.keyPath)).toEqual([
      'sound.master.limiter',
      'sound.master.lufs',
      'sound.master.true_peak',
    ]);
  });

  it('explains a built-in base preset without any workspace', async () => {
    const emptyDir = makeTempDir();
    try {
      const captured = captureCli({ cwd: emptyDir });
      const exitCode = await runCli(['preset', 'explain', 'base/story', '--json'], captured.io);
      expect(exitCode).toBe(0);
      const entries = explanationEntries(resultRecord(parseEnvelopeJson(captured.stdoutText())));
      const matteEntry = entries.find((entry) => entry.keyPath === 'matte.enabled');
      expect(matteEntry).toMatchObject({ value: false, origin: 'base/story' });
    } finally {
      removeTempDir(emptyDir);
    }
  });

  it('defaults to the workspace discovered from the current directory', async () => {
    const captured = captureCli({ cwd: join(repoRoot, 'examples/story-min') });
    const exitCode = await runCli(
      ['preset', 'explain', 'siavash/story', '--key', 'transcribe.engine', '--json'],
      captured.io,
    );
    expect(exitCode).toBe(0);
    const entries = explanationEntries(resultRecord(parseEnvelopeJson(captured.stdoutText())));
    expect(entries).toEqual([
      { keyPath: 'transcribe.engine', value: 'gemini', origin: 'siavash/story' },
    ]);
  });

  it('reports an unknown --key with a suggestion', async () => {
    const captured = captureCli({ cwd: repoRoot });
    const exitCode = await runCli(
      [
        'preset',
        'explain',
        'sina/reel',
        '--key',
        'sound.mastr.lufs',
        '--json',
        '--workspace',
        'examples/reel-min',
      ],
      captured.io,
    );
    expect(exitCode).toBe(1);
    const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
    expect(capturedEnvelope.ok).toBe(false);
    expect(capturedEnvelope.findings.map((item) => item.code)).toEqual(['CR-E1101']);
    expect(capturedEnvelope.findings[0]?.hint).toContain('sound.master.lufs');
  });

  it('reports a preset the workspace does not have', async () => {
    const captured = captureCli({ cwd: repoRoot });
    const exitCode = await runCli(
      ['preset', 'explain', 'nope/reel', '--json', '--workspace', 'examples/reel-min'],
      captured.io,
    );
    expect(exitCode).toBe(1);
    const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
    expect(capturedEnvelope.findings.map((item) => item.code)).toEqual(['CR-E1202']);
  });

  it('rejects a preset name without a creator/kind shape as a usage error', async () => {
    const captured = captureCli({ cwd: repoRoot });
    const exitCode = await runCli(['preset', 'explain', 'sina', '--json'], captured.io);
    expect(exitCode).toBe(2);
    const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
    expect(capturedEnvelope.command).toBe('preset explain');
    expect(capturedEnvelope.findings.map((item) => item.code)).toEqual(['CR-E8001']);
  });

  it('reports an extends cycle between workspace presets', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      writeTextFile(
        join(fixtureDir, 'presets/aa/reel.yaml'),
        'version: 1\nextends: bb/reel\ncreator:\n  id: aa\n',
      );
      writeTextFile(
        join(fixtureDir, 'presets/bb/reel.yaml'),
        'version: 1\nextends: aa/reel\ncreator:\n  id: bb\n',
      );
      const captured = captureCli({ cwd: fixtureDir });
      const exitCode = await runCli(
        ['preset', 'explain', 'aa/reel', '--json', '--workspace', fixtureDir],
        captured.io,
      );
      expect(exitCode).toBe(1);
      const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
      expect(capturedEnvelope.findings.map((item) => item.code)).toContain('CR-E1201');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('reports a preset extending a missing parent', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir, {
        presetYaml: 'version: 1\nextends: base/nope\ncreator:\n  id: sina\n',
      });
      const captured = captureCli({ cwd: fixtureDir });
      const exitCode = await runCli(
        ['preset', 'explain', 'sina/reel', '--json', '--workspace', fixtureDir],
        captured.io,
      );
      expect(exitCode).toBe(1);
      const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
      expect(capturedEnvelope.findings.map((item) => item.code)).toContain('CR-E1202');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('reports an invalid preset file with loader findings', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir, {
        presetYaml: 'version: 1\nextends: base/reel\nbogus_key: true\ncreator:\n  id: sina\n',
      });
      const captured = captureCli({ cwd: fixtureDir });
      const exitCode = await runCli(
        ['preset', 'explain', 'sina/reel', '--json', '--workspace', fixtureDir],
        captured.io,
      );
      expect(exitCode).toBe(1);
      const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
      expect(capturedEnvelope.findings.map((item) => item.code)).toContain('CR-E1101');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('reports a broken workspace file behind --workspace', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir, { workspaceYaml: 'version: 1\n' });
      const captured = captureCli({ cwd: fixtureDir });
      const exitCode = await runCli(
        ['preset', 'explain', 'sina/reel', '--json', '--workspace', fixtureDir],
        captured.io,
      );
      expect(exitCode).toBe(1);
      const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
      expect(capturedEnvelope.findings.map((item) => item.code)).toContain('CR-E1103');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('rejects a preset name that tries to escape the presets folder', async () => {
    const captured = captureCli({ cwd: repoRoot });
    const exitCode = await runCli(['preset', 'explain', '../reel', '--json'], captured.io);
    expect(exitCode).toBe(2);
    const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
    expect(capturedEnvelope.findings.map((item) => item.code)).toEqual(['CR-E8001']);
  });

  it('prints one line per key with its origin in human mode', async () => {
    const captured = captureCli({ cwd: repoRoot });
    const exitCode = await runCli(
      ['preset', 'explain', 'sina/reel', '--key', 'format.fps', '--workspace', 'examples/reel-min'],
      captured.io,
    );
    expect(exitCode).toBe(0);
    expect(captured.stdoutText()).toContain('format.fps: 30 (base/reel)');
    expect(captured.stdoutText()).toContain('preset explain: ok');
  });
});
