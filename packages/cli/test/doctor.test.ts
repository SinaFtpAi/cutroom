import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EnvelopeSchema } from '@cutroom/core';
import type { DoctorProbes } from '@cutroom/media';
import { probeOpenRouterKeyPresent } from '@cutroom/media';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { formatDoctorText, runDoctorCommand } from '../src/commands/doctor.js';
import { EXIT_CODES } from '../src/index.js';

/**
 * Tests for task P2.11 (`cutroom doctor` in `@cutroom/cli`).
 *
 * The CLI layer renders the media doctor report, maps error findings to
 * the frozen exit code 1, and applies `--fix` only to project-local
 * fixes (pnpm install, uv sync, fonts, browser ensure) while printing
 * system commands for the user to run. Probes are faked with one
 * failure at a time; fix runners are faked and stateful where a fix
 * must change the next check outcome.
 */

/** Bytes in one gibibyte, matching the media doctor thresholds. */
const GIB = 1024 * 1024 * 1024;

/**
 * Builds a fully healthy probe set for the CLI tests.
 *
 * @returns Probes where every doctor check passes.
 */
function healthyProbes(): DoctorProbes {
  return {
    nodeVersion: () => Promise.resolve('22.22.3'),
    pnpmVersion: () => Promise.resolve('12.28.0'),
    uvVersion: () => Promise.resolve('0.13.5'),
    uvSyncCheck: () => Promise.resolve(true),
    ffmpeg: () =>
      Promise.resolve({
        versionToken: '8.0.1',
        encoders: ['libx264', 'libvpx-vp9', 'aac', 'prores_ks'],
      }),
    hyperframes: () =>
      Promise.resolve({
        version: '0.10.27',
        browserPath: '/fake/chrome-headless-shell',
        browserLaunches: true,
      }),
    nvidiaDriverVersion: () => Promise.resolve('616.56'),
    torchCuda: () => Promise.resolve({ status: 'available', torchVersion: '2.11.0' }),
    memoryCapKind: () => Promise.resolve('systemd-run'),
    diskFreeBytes: () => Promise.resolve(100 * GIB),
    cacheSizeBytes: () => Promise.resolve(GIB),
    lockDirWritable: () => Promise.resolve(true),
    openRouterKeyPresent: () => Promise.resolve(true),
    fontsStatus: () =>
      Promise.resolve({ manifestPresent: true, total: 7, missing: [], mismatched: [] }),
  };
}

/**
 * Builds CLI doctor options over healthy probes with overrides.
 *
 * @param probeOverrides - Probes faked for this test.
 * @returns Options for {@link runDoctorCommand}.
 */
function healthyCommandOptions(probeOverrides: Partial<DoctorProbes> = {}) {
  return {
    repoRoot: '/fake/repo',
    durationMs: 0,
    probes: { ...healthyProbes(), ...probeOverrides },
  };
}

describe('runDoctorCommand without --fix', () => {
  it('exits 0 with a green envelope when every check passes', async () => {
    const result = await runDoctorCommand(healthyCommandOptions());

    expect(result.exitCode).toBe(EXIT_CODES.success);
    expect(result.envelope.ok).toBe(true);
    expect(result.envelope.command).toBe('doctor');
    expect(result.envelope.findings).toEqual([]);
    expect(result.report.checks).toHaveLength(16);
    expect(EnvelopeSchema.parse(result.envelope)).toBeDefined();
    expect(result.text).toContain('doctor');
    expect(result.appliedFixes).toEqual([]);
  });

  it('exits 1 and renders the finding code and Ubuntu hint on a required failure', async () => {
    const result = await runDoctorCommand(
      healthyCommandOptions({ nodeVersion: () => Promise.resolve(null) }),
    );

    expect(result.exitCode).toBe(EXIT_CODES.findingsError);
    expect(result.envelope.ok).toBe(false);
    expect(result.findings.map((candidate) => candidate.code)).toContain('CR-E9110');
    expect(result.text).toContain('CR-E9110');
    expect(result.text).toContain('apt-get install -y nodejs');
    expect(result.printedSystemCommands.join('\n')).toContain('apt-get install -y nodejs');
  });

  it('exits 0 when only an optional warning fires', async () => {
    const result = await runDoctorCommand(
      healthyCommandOptions({ nvidiaDriverVersion: () => Promise.resolve(null) }),
    );

    expect(result.exitCode).toBe(EXIT_CODES.success);
    expect(result.envelope.ok).toBe(true);
    expect(result.findings.map((candidate) => candidate.code)).toContain('CR-W9119');
    expect(result.text).toContain('CR-W9119');
  });

  it('never prints an OpenRouter key value from env or .env', async () => {
    const secretValue = ['sk', 'cli', 'doctor', 'secret', 'value'].join('-');
    let tempDirectory = '';
    tempDirectory = mkdtempSync(join(tmpdir(), 'cutroom-cli-doctor-'));
    try {
      writeFileSync(join(tempDirectory, '.env'), `OPENROUTER_API_KEY=${secretValue}\n`);
      const result = await runDoctorCommand({
        repoRoot: tempDirectory,
        durationMs: 0,
        env: {},
        probes: {
          ...healthyProbes(),
          openRouterKeyPresent: () => Promise.resolve(probeOpenRouterKeyPresent({}, tempDirectory)),
        },
      });

      expect(result.report.findings.map((candidate) => candidate.code)).not.toContain('CR-W9126');
      expect(JSON.stringify(result)).not.toContain(secretValue);
      expect(result.text).not.toContain(secretValue);
    } finally {
      rmSync(tempDirectory, { recursive: true, force: true });
    }
  });
});

describe('runDoctorCommand with --fix', () => {
  it('runs the project-local uv sync fix and re-checks to green', async () => {
    let synced = false;
    const calls: string[] = [];
    const result = await runDoctorCommand({
      ...healthyCommandOptions({
        uvSyncCheck: () => Promise.resolve(synced),
      }),
      fix: true,
      runner: (command, args, cwd) => {
        calls.push(`${command} ${args.join(' ')} @ ${cwd ?? ''}`);
        if (command === 'uv') {
          synced = true;
        }
        return Promise.resolve(0);
      },
    });

    expect(calls).toEqual(['uv sync --all-packages @ /fake/repo/py']);
    expect(result.appliedFixes).toHaveLength(1);
    expect(result.appliedFixes[0]?.ok).toBe(true);
    expect(result.exitCode).toBe(EXIT_CODES.success);
    expect(result.report.findings).toEqual([]);
    expect(result.text).toContain('uv sync --all-packages');
  });

  it('runs the fonts fix through setup.sh --fonts-only', async () => {
    let fontsReady = false;
    const calls: string[] = [];
    const result = await runDoctorCommand({
      ...healthyCommandOptions({
        fontsStatus: () =>
          Promise.resolve(
            fontsReady
              ? { manifestPresent: true, total: 7, missing: [], mismatched: [] }
              : {
                  manifestPresent: true,
                  total: 7,
                  missing: ['Vazirmatn-Bold.ttf'],
                  mismatched: [],
                },
          ),
      }),
      fix: true,
      runner: (command, args) => {
        calls.push(`${command} ${args.join(' ')}`);
        if (args.includes('--fonts-only')) {
          fontsReady = true;
        }
        return Promise.resolve(0);
      },
    });

    expect(calls).toEqual(['bash setup.sh --fonts-only']);
    expect(result.exitCode).toBe(EXIT_CODES.success);
  });

  it('prints system commands instead of running them', async () => {
    const calls: string[] = [];
    const result = await runDoctorCommand({
      ...healthyCommandOptions({ nodeVersion: () => Promise.resolve(null) }),
      fix: true,
      runner: (command, args) => {
        calls.push(`${command} ${args.join(' ')}`);
        return Promise.resolve(0);
      },
    });

    expect(calls).toEqual([]);
    expect(result.exitCode).toBe(EXIT_CODES.findingsError);
    expect(result.printedSystemCommands.join('\n')).toContain('apt-get install -y nodejs');
    expect(result.text).toContain('Run these system commands yourself');
    const systemFix = result.appliedFixes.find((candidate) => candidate.action.code === 'CR-E9110');
    expect(systemFix?.skipped).toBe(true);
  });

  it('still exits 1 when a project fix fails to clear the check', async () => {
    const result = await runDoctorCommand({
      ...healthyCommandOptions({ uvSyncCheck: () => Promise.resolve(false) }),
      fix: true,
      runner: () => Promise.resolve(1),
    });

    expect(result.exitCode).toBe(EXIT_CODES.findingsError);
    expect(result.appliedFixes[0]?.ok).toBe(false);
    expect(result.findings.map((candidate) => candidate.code)).toContain('CR-E9113');
  });
});

describe('formatDoctorText', () => {
  let tempDirectory = '';

  beforeEach(() => {
    tempDirectory = mkdtempSync(join(tmpdir(), 'cutroom-cli-doctor-text-'));
  });

  afterEach(() => {
    rmSync(tempDirectory, { recursive: true, force: true });
  });

  it('lists every check with an ok or failed marker', async () => {
    const result = await runDoctorCommand(healthyCommandOptions());

    const text = formatDoctorText(result);

    expect(text).toContain('ok');
    for (const check of result.report.checks) {
      expect(text).toContain(check.name);
    }
    expect(text).not.toContain('Run these system commands yourself');
  });
});
