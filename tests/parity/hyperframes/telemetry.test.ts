import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  HYPERFRAMES_TELEMETRY_CODE,
  HYPERFRAMES_TELEMETRY_ENV,
  HYPERFRAMES_TELEMETRY_HINT,
  hyperframesTelemetryEnv,
  runDoctorChecks,
} from '../../../packages/media/src/index.js';
import type { DoctorProbes } from '../../../packages/media/src/index.js';

import {
  REPO_ROOT,
  hyperframesOfflineEnv,
  parseEnvelope,
  prepareWorkspaceBlocks,
  runCutwrightCli,
  withHeavyProcessGuards,
  withTempDir,
} from './support.js';

/**
 * Parity row for the off-by-default HyperFrames telemetry, feedback
 * and event channels (constitution C15): Cutwright's doctor checks the
 * pinned CLI with its own environment switches, every HyperFrames CLI
 * child gets those switches, and the P5.00 command-table check is
 * wired in repository CI through the scripts test project.
 */

/**
 * Builds fast, healthy probe overrides for every doctor check except
 * `hyperframesTelemetry`, which stays real so `runDoctorChecks` exercises
 * Cutwright's wired probe against the pinned CLI.
 *
 * @returns Partial probes merged over the real probe set.
 */
function fastProbes(): Partial<DoctorProbes> {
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
        version: '0.10.42',
        browserPath: '/fake/chrome-headless-shell',
        browserLaunches: true,
      }),
    nvidiaDriverVersion: () => Promise.resolve('616.56'),
    torchCuda: () => Promise.resolve({ status: 'available', torchVersion: '2.11.0' }),
    memoryCapKind: () => Promise.resolve('systemd-run'),
    diskFreeBytes: () => Promise.resolve(100 * 1024 * 1024 * 1024),
    cacheSizeBytes: () => Promise.resolve(1024 * 1024 * 1024),
    lockDirWritable: () => Promise.resolve(true),
    openRouterKeyPresent: () => Promise.resolve(true),
    fontsStatus: () =>
      Promise.resolve({ manifestPresent: true, total: 7, missing: [], mismatched: [] }),
  };
}

describe('hyperframes parity: telemetry and command table', () => {
  it('switches telemetry off in the pinned CLI and passes the doctor check', async () => {
    expect(HYPERFRAMES_TELEMETRY_ENV.HYPERFRAMES_NO_TELEMETRY).toBe('1');
    expect(HYPERFRAMES_TELEMETRY_ENV.DO_NOT_TRACK).toBe('1');
    const merged = hyperframesTelemetryEnv({
      HYPERFRAMES_NO_TELEMETRY: '0',
      DO_NOT_TRACK: '0',
      PATH: '/bin',
    });
    expect(merged.HYPERFRAMES_NO_TELEMETRY).toBe('1');
    expect(merged.DO_NOT_TRACK).toBe('1');
    expect(merged.PATH).toBe('/bin');

    await withHeavyProcessGuards(async () => {
      // The real telemetry probe stays un-overridden: runDoctorChecks
      // spawns the pinned CLI with Cutwright's own environment switches.
      const report = await runDoctorChecks({
        repoRoot: REPO_ROOT,
        env: process.env,
        probes: fastProbes(),
      });
      const telemetryCheck = report.checks.find(
        (candidate) => candidate.id === 'hyperframes-telemetry',
      );
      expect(telemetryCheck).toBeDefined();
      expect(telemetryCheck?.ok).toBe(true);
      expect(telemetryCheck?.detail).toContain('HYPERFRAMES_NO_TELEMETRY');
      expect(report.findings.some((finding) => finding.code === HYPERFRAMES_TELEMETRY_CODE)).toBe(
        false,
      );

      const failing = await runDoctorChecks({
        repoRoot: '/fake/repo',
        expectedHyperframesVersion: '0.10.42',
        probes: {
          ...fastProbes(),
          hyperframesTelemetry: () => Promise.resolve({ enabled: true, source: 'config' }),
        },
      });
      const failure = failing.findings.find(
        (finding) => finding.code === HYPERFRAMES_TELEMETRY_CODE,
      );
      expect(failure).toBeDefined();
      expect(failure?.severity).toBe('error');
      expect(failure?.hint).toBe(HYPERFRAMES_TELEMETRY_HINT);
    });
  });

  it('passes Cutwright telemetry switches to HyperFrames CLI children', async () => {
    await withTempDir(async (workspaceDir) => {
      prepareWorkspaceBlocks(workspaceDir, []);
      const binDir = join(workspaceDir, 'fake-bin');
      mkdirSync(binDir, { recursive: true });
      const evidenceFile = join(workspaceDir, 'child-env.txt');
      const pnpmPath = join(binDir, 'pnpm');
      writeFileSync(
        pnpmPath,
        [
          '#!/bin/sh',
          `printf '%s\\n%s\\n%s\\n' "$HYPERFRAMES_NO_TELEMETRY" "$DO_NOT_TRACK" "$*" > ${evidenceFile}`,
          `printf '%s' '{"query":"lower third","tier":"words","total":1,"results":[{"name":"lt-clean-bar","type":"block"}]}'`,
          '',
        ].join('\n'),
        'utf8',
      );
      chmodSync(pnpmPath, 0o755);
      const outcome = await runCutwrightCli(
        ['blocks', 'search', 'lower third', '--json'],
        workspaceDir,
        {
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          HYPERFRAMES_NO_TELEMETRY: '0',
          DO_NOT_TRACK: '0',
        },
      );
      expect(outcome.exitCode, outcome.stdout + outcome.stderr).toBe(0);
      const envelope = parseEnvelope(outcome.stdout);
      const result = envelope.result as Record<string, unknown>;
      expect(result.tier).toBe('words');
      const evidence = readFileSync(evidenceFile, 'utf8').split('\n');
      expect(evidence[0]).toBe('1');
      expect(evidence[1]).toBe('1');
      expect(evidence[2]).toContain('catalog --query lower third --json');
    });
  });

  it('passes the P5.00 command-table check against the pinned CLI and parity ledger', async () => {
    await withHeavyProcessGuards(async (runGuarded) => {
      const script = join(REPO_ROOT, 'scripts/parity/hyperframes-commands.mjs');
      const result = await runGuarded(process.execPath, [script], {
        cwd: REPO_ROOT,
        env: hyperframesOfflineEnv(),
        timeoutMs: 120_000,
        memoryMb: 2048,
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toMatch(/all \d+ pinned HyperFrames commands have a parity row/);
    });
  });
});
