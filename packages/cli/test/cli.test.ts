import { describe, expect, it } from 'vitest';

import { finding } from '@cutwright/core';
import { WorkspaceSchema, loadYamlWithSchema } from '@cutwright/schema';

import { exitCodeForFindings, runCli } from '../src/index.js';
import type { Finding } from '@cutwright/core';

import {
  asRecord,
  captureCli,
  cliStartArgs,
  makeTempDir,
  parseEnvelopeJson,
  pathExists,
  readTextFile,
  removeTempDir,
  repoRoot,
  resultRecord,
  runCutwrightBin,
  writeWorkspaceFixture,
} from './support.js';

/**
 * One valid warning finding, from the registry (CR-W5101), for exit-code
 * tests that need a non-error finding without inventing a code.
 *
 * @returns The warning finding.
 */
function warningFinding(): Finding {
  return finding('CR-W5101');
}

/**
 * One error finding from the CLI usage range, for exit-code tests.
 *
 * @returns The error finding.
 */
function usageFinding(): Finding {
  return finding('CR-E8001');
}

describe('CLI shell: help, usage errors and exit codes', () => {
  it('prints help and exits 0 for --help', async () => {
    const captured = captureCli();
    const exitCode = await runCli(['--help'], captured.io);
    expect(exitCode).toBe(0);
    expect(captured.stdoutText()).toContain('Usage:');
    expect(captured.stdoutText()).toContain('init');
    expect(captured.stdoutText()).toContain('doctor');
  });

  it('prints help and exits 0 for --version', async () => {
    const captured = captureCli();
    const exitCode = await runCli(['--version'], captured.io);
    expect(exitCode).toBe(0);
    expect(captured.stdoutText().trim()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('routes --json --help through the envelope instead of plain text', async () => {
    const captured = captureCli();
    const exitCode = await runCli(['--json', '--help'], captured.io);
    expect(exitCode).toBe(0);
    const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
    expect(capturedEnvelope.ok).toBe(true);
    expect(capturedEnvelope.command).toBe('cutwright');
    expect(capturedEnvelope.findings).toEqual([]);
    const result = resultRecord(capturedEnvelope);
    expect(result.help).toBeTypeOf('string');
    expect(result.help).toContain('Usage:');
  });

  it('routes --json --version through the envelope instead of plain text', async () => {
    const captured = captureCli();
    const exitCode = await runCli(['--json', '--version'], captured.io);
    expect(exitCode).toBe(0);
    const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
    expect(capturedEnvelope.ok).toBe(true);
    expect(capturedEnvelope.command).toBe('cutwright');
    const result = resultRecord(capturedEnvelope);
    expect(result.version).toBeTypeOf('string');
    expect(result.version).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('routes subcommand --json --help through the envelope with its command name', async () => {
    const captured = captureCli();
    const exitCode = await runCli(['lint', '--json', '--help'], captured.io);
    expect(exitCode).toBe(0);
    const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
    expect(capturedEnvelope.command).toBe('lint');
    expect(resultRecord(capturedEnvelope).help).toContain('Usage:');
  });

  it('rejects an unknown command with usage exit 2 and a JSON envelope', async () => {
    const captured = captureCli();
    const exitCode = await runCli(['bogus-command', '--json'], captured.io);
    expect(exitCode).toBe(2);
    const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
    expect(capturedEnvelope.ok).toBe(false);
    expect(capturedEnvelope.command).toBe('bogus-command');
    expect(capturedEnvelope.findings).toHaveLength(1);
    expect(capturedEnvelope.findings[0]?.code).toBe('CR-E8001');
    expect(capturedEnvelope.findings[0]?.hint).toBe(finding('CR-E8001').hint);
  });

  it('rejects an unknown command with usage exit 2 in human mode too', async () => {
    const captured = captureCli();
    const exitCode = await runCli(['bogus-command'], captured.io);
    expect(exitCode).toBe(2);
    expect(captured.stderrText()).toContain('bogus-command');
    expect(captured.stderrText()).toContain('CR-E8001');
    expect(captured.stderrText()).toContain(`Hint: ${finding('CR-E8001').hint}`);
  });

  it('rejects a missing required argument with usage exit 2 in human mode', async () => {
    const captured = captureCli();
    const exitCode = await runCli(['schema'], captured.io);
    expect(exitCode).toBe(2);
    expect(captured.stderrText()).toContain('kind');
  });

  it('names an unknown preset subcommand in its usage envelope', async () => {
    const captured = captureCli();
    const exitCode = await runCli(['preset', 'bogus', '--json'], captured.io);
    expect(exitCode).toBe(2);
    const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
    expect(capturedEnvelope.command).toBe('preset bogus');
    expect(capturedEnvelope.findings[0]?.code).toBe('CR-E8001');
  });

  it('rejects a bare preset group with a clean usage envelope', async () => {
    const captured = captureCli();
    const exitCode = await runCli(['preset', '--json'], captured.io);
    expect(exitCode).toBe(2);
    const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
    expect(capturedEnvelope.command).toBe('preset');
    expect(capturedEnvelope.findings[0]?.code).toBe('CR-E8001');
    expect(capturedEnvelope.findings[0]?.message).toBe('No subcommand given.');
  });

  it('rejects a bare invocation with usage exit 2 and a JSON envelope', async () => {
    const captured = captureCli();
    const exitCode = await runCli(['--json'], captured.io);
    expect(exitCode).toBe(2);
    const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
    expect(capturedEnvelope.ok).toBe(false);
    expect(capturedEnvelope.command).toBe('cutwright');
    expect(capturedEnvelope.findings[0]?.code).toBe('CR-E8001');
  });

  it('explains a bare human invocation and points at --help', async () => {
    const captured = captureCli();
    const exitCode = await runCli([], captured.io);
    expect(exitCode).toBe(2);
    expect(captured.stdoutText()).toContain('CR-E8001');
    expect(captured.stdoutText()).toContain('--help');
  });

  it('rejects an unknown flag with usage exit 2', async () => {
    const captured = captureCli();
    const exitCode = await runCli(['lint', '--bogus-flag', '--json'], captured.io);
    expect(exitCode).toBe(2);
    const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
    expect(capturedEnvelope.ok).toBe(false);
    expect(capturedEnvelope.findings[0]?.code).toBe('CR-E8001');
  });

  it('maps findings to the frozen exit codes', () => {
    expect(exitCodeForFindings([])).toBe(0);
    expect(exitCodeForFindings([warningFinding()])).toBe(0);
    expect(exitCodeForFindings([finding('CR-E1101')])).toBe(1);
    expect(exitCodeForFindings([usageFinding()])).toBe(2);
    expect(exitCodeForFindings([], true)).toBe(130);
    expect(exitCodeForFindings([finding('CR-E1101')], true)).toBe(130);
  });

  it('answers --version from the spawned bin without extra output', async () => {
    const run = await runCutwrightBin(['--version'], repoRoot);
    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stderr).toBe('');
    expect(run.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('answers --json --version from the spawned bin with an envelope', async () => {
    const run = await runCutwrightBin(['--json', '--version'], repoRoot);
    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stderr).toBe('');
    const capturedEnvelope = parseEnvelopeJson(run.stdout);
    expect(capturedEnvelope.ok).toBe(true);
    expect(capturedEnvelope.command).toBe('cutwright');
    expect(capturedEnvelope.findings).toEqual([]);
    expect(resultRecord(capturedEnvelope).version).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('runs the CLI-start benchmark path through full program startup', async () => {
    // The benchmark must measure the startup every normal command pays,
    // so its shared arguments have to pass loader registration, main.ts
    // and commander construction. A version fast path would print only
    // the version and never build this help text.
    const run = await runCutwrightBin(cliStartArgs, repoRoot);
    expect(run.exitCode, run.stderr).toBe(0);
    expect(run.stderr).toBe('');
    expect(run.stdout).toContain('Usage: cutwright');
    expect(run.stdout).toContain('--workspace <dir>');
    expect(run.stdout).toContain('doctor');
  });

  it('runs the real bin executable end to end', async () => {
    const run = await runCutwrightBin(['schema', 'workspace', '--json'], process.cwd());
    expect(run.exitCode, run.stderr).toBe(0);
    const capturedEnvelope = parseEnvelopeJson(run.stdout);
    expect(capturedEnvelope.command).toBe('schema');
    expect(capturedEnvelope.ok).toBe(true);
  }, 30_000);
});

describe('CLI shell: human rendering, colour and quiet', () => {
  it('groups lint findings by file with hints, in colour by default', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir, {
        editYaml: [
          'version: 1',
          'kind: reel',
          'preset: demo/reel',
          'bogus_key: true',
          'sources:',
          '  - id: A',
          '    path: footage/fixture.mov',
          'segments:',
          '  - id: L01',
          '    source: A',
          '    in: 0.0',
          '    out: 4.2',
          'export:',
          '  - reel',
          '',
        ].join('\n'),
      });
      const captured = captureCli({ cwd: fixtureDir });
      const exitCode = await runCli(['lint', fixtureDir], captured.io);
      expect(exitCode).toBe(1);
      const output = captured.stdoutText();
      // Grouped under its file, with the code, key path and a fix hint.
      expect(output).toContain('edit.yaml');
      expect(output).toContain('CR-E1101');
      expect(output).toContain('bogus_key');
      expect(output).toContain('Hint:');
      // A terminal-capable run colours severity words.
      expect(output).toContain('\u001b[');
      expect(output).toContain('lint: failed');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('disables colour with --no-color', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir, {
        editYaml: 'version: 1\nkind: reel\npreset: demo/reel\nbogus_key: true\n',
      });
      const captured = captureCli({ cwd: fixtureDir });
      const exitCode = await runCli(['lint', fixtureDir, '--no-color'], captured.io);
      expect(exitCode).toBe(1);
      expect(captured.stdoutText()).not.toContain('\u001b[');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('keeps findings and the result but drops the status line with --quiet', async () => {
    const fixtureDir = makeTempDir();
    try {
      writeWorkspaceFixture(fixtureDir);
      const loud = captureCli({ cwd: fixtureDir });
      expect(await runCli(['lint', fixtureDir], loud.io)).toBe(0);
      expect(loud.stdoutText()).toContain('lint: ok');
      expect(loud.stdoutText()).toContain('Checked');

      const quiet = captureCli({ cwd: fixtureDir });
      expect(await runCli(['lint', fixtureDir, '--quiet'], quiet.io)).toBe(0);
      expect(quiet.stdoutText()).toContain('Checked');
      expect(quiet.stdoutText()).not.toContain('lint: ok');
    } finally {
      removeTempDir(fixtureDir);
    }
  });

  it('accepts global flags before the subcommand as well as after it', async () => {
    const captured = captureCli();
    const exitCode = await runCli(['--json', 'schema', 'workspace'], captured.io);
    expect(exitCode).toBe(0);
    expect(parseEnvelopeJson(captured.stdoutText()).command).toBe('schema');
  });

  it('scaffolds a workspace that then lints clean (init and lint agree)', async () => {
    const parentDir = makeTempDir();
    try {
      const targetDir = `${parentDir}/agreed-studio`;
      const initCapture = captureCli({ cwd: parentDir });
      expect(await runCli(['init', targetDir, '--json'], initCapture.io)).toBe(0);
      const workspacePath = resultRecord(parseEnvelopeJson(initCapture.stdoutText()))
        .workspace as string;
      expect(pathExists(workspacePath)).toBe(true);
      const loaded = loadYamlWithSchema(readTextFile(workspacePath), WorkspaceSchema, {
        file: workspacePath,
        env: {},
      });
      expect(loaded.ok).toBe(true);
      if (!loaded.ok) {
        throw new Error('scaffolded workspace must validate');
      }
      expect(asRecord(loaded.data, 'workspace data').name).toBe('agreed-studio');

      const lintCapture = captureCli({ cwd: parentDir });
      expect(await runCli(['lint', targetDir, '--json'], lintCapture.io)).toBe(0);
      expect(parseEnvelopeJson(lintCapture.stdoutText()).findings).toEqual([]);
    } finally {
      removeTempDir(parentDir);
    }
  });
});
