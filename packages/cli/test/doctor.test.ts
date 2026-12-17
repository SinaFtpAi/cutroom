import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EnvelopeSchema, benchHostKey } from '@cutwright/core';
import type { DoctorProbes } from '@cutwright/media';
import { probeOpenRouterKeyPresent } from '@cutwright/media';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { formatDoctorText, runDoctorCommand } from '../src/commands/doctor.js';
import { EXIT_CODES, runCli } from '../src/index.js';

import { captureCli, parseEnvelopeJson, resultRecord } from './support.js';

/**
 * Tests for task P2.11 (`cutwright doctor` in `@cutwright/cli`), merged at the
 * P2 gate with the P1.12 CLI envelope tests.
 *
 * The CLI layer renders the media doctor report, maps error findings to
 * the frozen exit code 1, and applies `--fix` only to project-local
 * fixes (pnpm install, uv sync, fonts, browser ensure) while printing
 * system commands for the user to run. Probes are faked with one
 * failure at a time; fix runners are faked and stateful where a fix
 * must change the next check outcome. The envelope suite below drives
 * the same handler through `runCli` (`--json`, `--fix`, human mode, and
 * the interrupted exit code) exactly as `main.ts` wires it.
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
    hyperframesTelemetry: () =>
      Promise.resolve({ enabled: false, source: 'HYPERFRAMES_NO_TELEMETRY' }),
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
    expect(result.report.checks).toHaveLength(17);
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
    tempDirectory = mkdtempSync(join(tmpdir(), 'cutwright-cli-doctor-'));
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
    tempDirectory = mkdtempSync(join(tmpdir(), 'cutwright-cli-doctor-text-'));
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

describe('cutwright doctor (CLI envelope over the media checks)', () => {
  it('envelopes a healthy machine with no findings', async () => {
    const captured = captureCli({ repoRoot: '/fake/repo', doctorProbes: healthyProbes() });
    const exitCode = await runCli(['doctor', '--json'], captured.io);

    expect(exitCode).toBe(0);
    const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
    expect(capturedEnvelope.command).toBe('doctor');
    expect(capturedEnvelope.ok).toBe(true);
    expect(capturedEnvelope.findings).toEqual([]);
    const result = resultRecord(capturedEnvelope);
    expect(result.ok).toBe(true);
    expect(result.checks).toHaveLength(17);
  });

  it('reports a missing optional GPU tool as a warning, not failure', async () => {
    const captured = captureCli({
      repoRoot: '/fake/repo',
      doctorProbes: {
        ...healthyProbes(),
        nvidiaDriverVersion: () => Promise.resolve(null),
      },
    });
    const exitCode = await runCli(['doctor', '--json'], captured.io);

    expect(exitCode).toBe(0);
    const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
    expect(capturedEnvelope.ok).toBe(true);
    expect(capturedEnvelope.findings).toHaveLength(1);
    expect(capturedEnvelope.findings[0]?.code).toBe('CR-W9119');
    expect(capturedEnvelope.findings[0]?.severity).toBe('warning');
  });

  it('reports a missing required tool as an error with its install hint', async () => {
    const captured = captureCli({
      repoRoot: '/fake/repo',
      doctorProbes: {
        ...healthyProbes(),
        nodeVersion: () => Promise.resolve(null),
      },
    });
    const exitCode = await runCli(['doctor', '--json'], captured.io);

    expect(exitCode).toBe(1);
    const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
    expect(capturedEnvelope.ok).toBe(false);
    const requiredFinding = capturedEnvelope.findings.find((item) => item.code === 'CR-E9110');
    expect(requiredFinding).toBeDefined();
    expect(requiredFinding?.severity).toBe('error');
    expect(requiredFinding?.hint).toContain('apt-get install -y nodejs');
    expect(requiredFinding?.message).toContain('Node');
  });

  it('applies --fix project fixes and envelopes the re-checked report', async () => {
    let synced = false;
    const calls: string[] = [];
    const captured = captureCli({
      repoRoot: '/fake/repo',
      doctorProbes: {
        ...healthyProbes(),
        uvSyncCheck: () => Promise.resolve(synced),
      },
      doctorFixRunner: (command, args, cwd) => {
        calls.push(`${command} ${args.join(' ')} @ ${cwd ?? ''}`);
        if (command === 'uv') {
          synced = true;
        }
        return Promise.resolve(0);
      },
    });
    const exitCode = await runCli(['doctor', '--fix', '--json'], captured.io);

    expect(exitCode).toBe(0);
    expect(calls).toEqual(['uv sync --all-packages @ /fake/repo/py']);
    const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
    expect(capturedEnvelope.ok).toBe(true);
    expect(capturedEnvelope.findings).toEqual([]);
  });

  it('prints system commands instead of running them under --fix', async () => {
    const calls: string[] = [];
    const captured = captureCli({
      repoRoot: '/fake/repo',
      doctorProbes: {
        ...healthyProbes(),
        nodeVersion: () => Promise.resolve(null),
      },
      doctorFixRunner: (command, args) => {
        calls.push(`${command} ${args.join(' ')}`);
        return Promise.resolve(0);
      },
    });
    const exitCode = await runCli(['doctor', '--fix', '--json'], captured.io);

    expect(exitCode).toBe(1);
    expect(calls).toEqual([]);
    const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
    expect(capturedEnvelope.findings.map((item) => item.code)).toContain('CR-E9110');
  });

  it('exits 130 when the run is interrupted before the check', async () => {
    const controller = new AbortController();
    controller.abort();
    const captured = captureCli({ repoRoot: '/fake/repo', doctorProbes: healthyProbes() });
    captured.io.signal = controller.signal;
    const exitCode = await runCli(['doctor', '--json'], captured.io);

    expect(exitCode).toBe(130);
    expect(parseEnvelopeJson(captured.stdoutText()).findings.map((item) => item.code)).toEqual([
      'CR-E9002',
    ]);
  });

  it('prints the missing tool and its install command in human mode', async () => {
    const captured = captureCli({
      repoRoot: '/fake/repo',
      doctorProbes: {
        ...healthyProbes(),
        nodeVersion: () => Promise.resolve(null),
      },
    });
    const exitCode = await runCli(['doctor'], captured.io);

    expect(exitCode).toBe(1);
    const output = captured.stdoutText();
    expect(output).toContain('CR-E9110');
    expect(output).toContain('apt-get install -y nodejs');
    expect(output).toContain('doctor: failed');
  });
});

describe('doctor engine lines (task P8.01)', () => {
  it('lists every registry node with engine, device, runtime and reason', async () => {
    const result = await runDoctorCommand(healthyCommandOptions());

    const nodes = result.engines.map((choice) => choice.node);
    expect(nodes).toContain('transcribe');
    expect(nodes).toContain('matte');
    expect(nodes).toContain('segment');
    expect(nodes).toContain('depth');
    expect(new Set(nodes).size).toBe(nodes.length);
    for (const choice of result.engines) {
      expect(choice.engine.trim()).not.toBe('');
      expect(choice.device).toBeTruthy();
      expect(choice.runtime).toBeTruthy();
      expect(choice.reason).toContain('registry default');
    }
    expect(result.text).toContain('Engines:');
    expect(result.text).toContain('transcribe: taraneh');
    expect(result.text).toContain('matte: mattehq');
  });

  it('takes the engine choice from a passing bench report for this host', async () => {
    const result = await runDoctorCommand({
      ...healthyCommandOptions(),
      benchHost: 'test-host',
      benchReport: {
        host: 'test-host',
        entries: [
          {
            node: 'transcribe',
            engine: 'whisper',
            device: 'cpu',
            qualityPass: true,
            wallTimeSeconds: 5,
          },
          {
            node: 'transcribe',
            engine: 'taraneh',
            device: 'cuda',
            qualityPass: false,
            wallTimeSeconds: 1,
          },
        ],
      },
    });

    const transcribe = result.engines.find((choice) => choice.node === 'transcribe');
    expect(transcribe?.engine).toBe('whisper');
    expect(transcribe?.source).toBe('bench');
    expect(result.text).toContain('bench');
  });

  it('reads bench/<host>.json from the checkout when no bench is passed in', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'cutwright-doctor-bench-'));
    try {
      mkdirSync(join(repoRoot, 'bench'));
      const host = benchHostKey();
      writeFileSync(
        join(repoRoot, 'bench', `${host}.json`),
        JSON.stringify({
          host,
          entries: [
            {
              node: 'transcribe',
              engine: 'whisper',
              device: 'cpu',
              qualityPass: true,
              wallTimeSeconds: 5,
            },
          ],
        }),
      );
      const result = await runDoctorCommand({
        repoRoot,
        durationMs: 0,
        probes: healthyProbes(),
      });

      const transcribe = result.engines.find((choice) => choice.node === 'transcribe');
      expect(transcribe?.engine).toBe('whisper');
      expect(transcribe?.source).toBe('bench');
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('ignores a bench/<host>.json from another host on disk', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'cutwright-doctor-bench-other-'));
    try {
      mkdirSync(join(repoRoot, 'bench'));
      writeFileSync(
        join(repoRoot, 'bench', 'other-host--Other CPU.json'),
        JSON.stringify({
          host: 'other-host--Other CPU',
          entries: [
            {
              node: 'transcribe',
              engine: 'whisper',
              device: 'cpu',
              qualityPass: true,
              wallTimeSeconds: 5,
            },
          ],
        }),
      );
      const result = await runDoctorCommand({
        repoRoot,
        durationMs: 0,
        probes: healthyProbes(),
      });

      // Another host's bench must not drive this host's choices.
      const transcribe = result.engines.find((choice) => choice.node === 'transcribe');
      expect(transcribe?.engine).toBe('taraneh');
      expect(transcribe?.source).toBe('registry-default');
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('envelopes the engine choices in doctor --json', async () => {
    const captured = captureCli({ repoRoot: '/fake/repo', doctorProbes: healthyProbes() });
    const exitCode = await runCli(['doctor', '--json'], captured.io);

    expect(exitCode).toBe(0);
    const capturedEnvelope = parseEnvelopeJson(captured.stdoutText());
    const result = resultRecord(capturedEnvelope);
    const engines = result.engines as Record<string, unknown>[];
    expect(Array.isArray(engines)).toBe(true);
    const nodes = engines.map((choice) => choice.node);
    expect(nodes).toContain('transcribe');
    expect(nodes).toContain('matte');
    const transcribe = engines.find((choice) => choice.node === 'transcribe');
    expect(transcribe?.engine).toBe('taraneh');
    expect(transcribe?.runtime).toBe('torch');
    expect(transcribe?.reason).toBeTruthy();
  });
});
