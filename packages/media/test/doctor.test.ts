import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type {
  DoctorOptions,
  DoctorProbes,
  DoctorReport,
  FontsProbe,
  TorchCudaProbe,
} from '../src/doctor/index.js';
import {
  CACHE_SIZE_LIMIT_BYTES,
  CACHE_SIZE_CODE,
  DISK_FREE_CODE,
  FFMPEG_ENCODER_CODE,
  FFMPEG_VERSION_CODE,
  FONTS_CODE,
  GPU_CODE,
  HYPERFRAMES_BROWSER_CODE,
  HYPERFRAMES_CODE,
  HYPERFRAMES_TELEMETRY_CODE,
  HYPERFRAMES_TELEMETRY_HINT,
  LOCK_DIR_CODE,
  MEMORY_CAP_CODE,
  MINIMUM_DISK_FREE_BYTES,
  NODE_CHECK_CODE,
  OPENROUTER_KEY_CODE,
  PNPM_CHECK_CODE,
  PYTHON_SYNC_CODE,
  SYSTEMD_SCOPE_CODE,
  TORCH_CUDA_CODE,
  UV_CHECK_CODE,
  applyDoctorFixes,
  runDoctorChecks,
} from '../src/doctor/index.js';
import {
  compareDottedVersions,
  parseDottedVersion,
  parseEncoderList,
  parseHyperframesVersion,
  parseTorchCudaOutput,
  versionAtLeast,
} from '../src/doctor/parsers.js';
import {
  computeDirectorySize,
  createRealDoctorProbes,
  probeFontsStatus,
  probeLockDirWritable,
  probeOpenRouterKeyPresent,
} from '../src/doctor/probes.js';
import * as mediaIndex from '../src/index.js';

/**
 * Tests for task P2.11 (`cutwright doctor` checks in `@cutwright/media`).
 *
 * Every check is exercised with a faked probe failure and must produce
 * its own `CR-E9xxx` finding (required checks are errors, optional GPU,
 * torch, OpenRouter, cache-size and systemd-fallback degradations are
 * warnings per constitution C9) with an Ubuntu fix hint. Real filesystem
 * probes (fonts hashing, cache size, lock directory, `.env` key name)
 * run against temp directories only.
 */

/** Bytes in one gibibyte, for readable disk and cache fixtures. */
const GIB = 1024 * 1024 * 1024;

/** Healthy ffmpeg probe: a numeric build at the recorded minimum. */
const HEALTHY_FFMPEG = {
  versionToken: '8.0.1',
  encoders: ['libx264', 'libvpx-vp9', 'aac', 'prores_ks'],
} as const;

/** Healthy font probe result matching `scripts/fonts.json`. */
const HEALTHY_FONTS: FontsProbe = { manifestPresent: true, total: 7, missing: [], mismatched: [] };

/** Healthy torch probe result: torch present with CUDA available. */
const HEALTHY_TORCH: TorchCudaProbe = {
  status: 'available',
  torchVersion: '2.11.0',
  cudaVersion: '12.6',
};

/**
 * Builds a fully healthy probe set, so each test overrides exactly the
 * one probe it fakes a failure for.
 *
 * @returns A probe set where every doctor check passes.
 */
function healthyProbes(): DoctorProbes {
  return {
    nodeVersion: () => Promise.resolve('22.22.3'),
    pnpmVersion: () => Promise.resolve('12.28.0'),
    uvVersion: () => Promise.resolve('0.13.5'),
    uvSyncCheck: () => Promise.resolve(true),
    ffmpeg: () => Promise.resolve(HEALTHY_FFMPEG),
    hyperframes: () =>
      Promise.resolve({
        version: '0.10.27',
        browserPath: '/fake/chrome-headless-shell',
        browserLaunches: true,
      }),
    hyperframesTelemetry: () =>
      Promise.resolve({ enabled: false, source: 'HYPERFRAMES_NO_TELEMETRY' }),
    nvidiaDriverVersion: () => Promise.resolve('616.56'),
    torchCuda: () => Promise.resolve(HEALTHY_TORCH),
    memoryCapKind: () => Promise.resolve('systemd-run'),
    diskFreeBytes: () => Promise.resolve(100 * GIB),
    cacheSizeBytes: () => Promise.resolve(GIB),
    lockDirWritable: () => Promise.resolve(true),
    openRouterKeyPresent: () => Promise.resolve(true),
    fontsStatus: () => Promise.resolve(HEALTHY_FONTS),
  };
}

/**
 * Builds doctor options over healthy probes with selected overrides.
 *
 * @param probeOverrides - Probes faked for this test.
 * @returns Options pointing at a fake repo root (no versions file there,
 * so the built-in recorded minimums apply).
 */
function healthyOptions(probeOverrides: Partial<DoctorProbes> = {}): DoctorOptions {
  return {
    repoRoot: '/fake/repo',
    expectedHyperframesVersion: '0.10.27',
    probes: { ...healthyProbes(), ...probeOverrides },
  };
}

/**
 * Finds the one finding with `code` in a report, failing the test when
 * there is not exactly the expected one.
 *
 * @param report - Doctor report under test.
 * @param code - Finding code expected exactly once.
 * @returns The matching finding.
 */
function findingByCode(report: DoctorReport, code: string) {
  const matches = report.findings.filter((candidate) => candidate.code === code);
  expect(matches, `exactly one finding with code ${code}`).toHaveLength(1);
  const found = matches[0];
  if (found === undefined) {
    throw new Error(`missing finding ${code}`);
  }
  return found;
}

/**
 * Finds one check result by id, failing the test when it is absent.
 *
 * @param report - Doctor report under test.
 * @param checkId - Check id, for example `node`.
 * @returns The matching check result.
 */
function checkById(report: DoctorReport, checkId: string) {
  const found = report.checks.find((candidate) => candidate.id === checkId);
  expect(found, `a check named ${checkId}`).toBeDefined();
  if (found === undefined) {
    throw new Error(`missing check ${checkId}`);
  }
  return found;
}

describe('runDoctorChecks healthy machine', () => {
  it('passes every check with no findings and no fix actions', async () => {
    const report = await runDoctorChecks(healthyOptions());

    expect(report.ok).toBe(true);
    expect(report.findings).toEqual([]);
    expect(report.fixActions).toEqual([]);
    expect(report.checks).toHaveLength(17);
    for (const check of report.checks) {
      expect(check.ok, `${check.id} should pass`).toBe(true);
    }
  });

  it('reports versions in check details', async () => {
    const report = await runDoctorChecks(healthyOptions());

    expect(checkById(report, 'node').detail).toContain('22.22.3');
    expect(checkById(report, 'ffmpeg').detail).toContain('8.0.1');
    expect(checkById(report, 'hyperframes').detail).toContain('0.10.27');
    expect(checkById(report, 'memory-cap').detail).toContain('systemd-run');
  });

  it('re-exports the doctor API from the package index', () => {
    expect(mediaIndex.NODE_CHECK_CODE).toBe(NODE_CHECK_CODE);
    expect(mediaIndex.runDoctorChecks).toBe(runDoctorChecks);
    expect(typeof mediaIndex.applyDoctorFixes).toBe('function');
  });
});

describe('runDoctorChecks tool version failures', () => {
  it('reports a missing node binary with the Ubuntu install hint', async () => {
    const report = await runDoctorChecks(
      healthyOptions({ nodeVersion: () => Promise.resolve(null) }),
    );

    const found = findingByCode(report, NODE_CHECK_CODE);
    expect(found.severity).toBe('error');
    expect(found.hint).toContain('apt-get install -y nodejs');
    expect(found.hint).toContain('nodesource');
    expect(report.ok).toBe(false);
    expect(checkById(report, 'node').ok).toBe(false);
  });

  it('reports a node version below the recorded minimum', async () => {
    const report = await runDoctorChecks(
      healthyOptions({ nodeVersion: () => Promise.resolve('20.19.0') }),
    );

    const found = findingByCode(report, NODE_CHECK_CODE);
    expect(found.message).toContain('20.19.0');
    expect(checkById(report, 'node').detail).toContain('22.22.3');
  });

  it('reports a missing pnpm with the corepack hint', async () => {
    const report = await runDoctorChecks(
      healthyOptions({ pnpmVersion: () => Promise.resolve(null) }),
    );

    const found = findingByCode(report, PNPM_CHECK_CODE);
    expect(found.hint).toContain('corepack enable');
    expect(found.hint).toContain('corepack prepare pnpm@12.28.0');
    expect(report.ok).toBe(false);
  });

  it('reports a pnpm version below the recorded minimum', async () => {
    const report = await runDoctorChecks(
      healthyOptions({ pnpmVersion: () => Promise.resolve('9.0.0') }),
    );

    expect(findingByCode(report, PNPM_CHECK_CODE).message).toContain('9.0.0');
  });

  it('reports a missing uv with the astral install hint', async () => {
    const report = await runDoctorChecks(
      healthyOptions({ uvVersion: () => Promise.resolve(null) }),
    );

    const found = findingByCode(report, UV_CHECK_CODE);
    expect(found.hint).toContain('astral.sh/uv/install.sh');
    expect(report.ok).toBe(false);
  });

  it('reports a uv version below the recorded minimum', async () => {
    const report = await runDoctorChecks(
      healthyOptions({ uvVersion: () => Promise.resolve('0.9.0') }),
    );

    expect(findingByCode(report, UV_CHECK_CODE).message).toContain('0.9.0');
  });
});

describe('runDoctorChecks python environment check', () => {
  it('reports unsynced python environments and plans a uv sync fix', async () => {
    const report = await runDoctorChecks(
      healthyOptions({ uvSyncCheck: () => Promise.resolve(false) }),
    );

    const found = findingByCode(report, PYTHON_SYNC_CODE);
    expect(found.severity).toBe('error');
    expect(found.hint).toContain('uv sync --all-packages');
    const action = report.fixActions.find((candidate) => candidate.code === PYTHON_SYNC_CODE);
    expect(action?.kind).toBe('project');
    expect(action?.command).toBe('uv');
    expect(action?.args).toEqual(['sync', '--all-packages']);
    expect(action?.cwd).toBe('/fake/repo/py');
  });

  it('treats a throwing uv sync probe as unsynced, not as a crash', async () => {
    const report = await runDoctorChecks(
      healthyOptions({
        uvSyncCheck: () => {
          throw new Error('uv exploded');
        },
      }),
    );

    expect(findingByCode(report, PYTHON_SYNC_CODE).message).toContain('uv exploded');
  });
});

describe('runDoctorChecks ffmpeg failures', () => {
  it('reports a missing ffmpeg with the apt hint', async () => {
    const report = await runDoctorChecks(
      healthyOptions({ ffmpeg: () => Promise.resolve({ versionToken: null, encoders: null }) }),
    );

    const found = findingByCode(report, FFMPEG_VERSION_CODE);
    expect(found.hint).toContain('sudo apt install -y ffmpeg');
    expect(findingByCode(report, FFMPEG_ENCODER_CODE).hint).toContain('sudo apt install -y ffmpeg');
    expect(report.ok).toBe(false);
  });

  it('reports a numeric ffmpeg below the minimum', async () => {
    const report = await runDoctorChecks(
      healthyOptions({
        ffmpeg: () => Promise.resolve({ versionToken: '6.0.1', encoders: HEALTHY_FFMPEG.encoders }),
      }),
    );

    expect(findingByCode(report, FFMPEG_VERSION_CODE).message).toContain('6.0.1');
  });

  it('trusts a git-snapshot ffmpeg when its encoders are present', async () => {
    const report = await runDoctorChecks(
      healthyOptions({
        ffmpeg: () =>
          Promise.resolve({
            versionToken: 'N-127222-g151814650f-20261006',
            encoders: HEALTHY_FFMPEG.encoders,
          }),
      }),
    );

    expect(checkById(report, 'ffmpeg').ok).toBe(true);
    expect(report.findings).toEqual([]);
  });

  it('requires exact encoder names, so libx264rgb does not count', async () => {
    const report = await runDoctorChecks(
      healthyOptions({
        ffmpeg: () => Promise.resolve({ versionToken: '8.0.1', encoders: ['libx264rgb', 'aac'] }),
      }),
    );

    const found = findingByCode(report, FFMPEG_ENCODER_CODE);
    expect(found.data?.missingEncoders).toEqual(['libx264', 'libvpx-vp9', 'prores_ks']);
    expect(found.message).toContain('libx264');
  });
});

describe('runDoctorChecks HyperFrames failures', () => {
  it('reports a missing HyperFrames install with a pnpm install fix', async () => {
    const report = await runDoctorChecks(
      healthyOptions({
        hyperframes: () =>
          Promise.resolve({ version: null, browserPath: null, browserLaunches: false }),
      }),
    );

    const found = findingByCode(report, HYPERFRAMES_CODE);
    expect(found.hint).toContain('pnpm install --frozen-lockfile');
    const action = report.fixActions.find((candidate) => candidate.code === HYPERFRAMES_CODE);
    expect(action?.kind).toBe('project');
    expect(action?.command).toBe('pnpm');
    expect(action?.args).toEqual(['install', '--frozen-lockfile']);
    expect(action?.cwd).toBe('/fake/repo');
    // A missing install also fails the browser check with its own code.
    expect(findingByCode(report, HYPERFRAMES_BROWSER_CODE).severity).toBe('error');
  });

  it('reports a HyperFrames version other than the pinned one', async () => {
    const report = await runDoctorChecks(
      healthyOptions({
        hyperframes: () =>
          Promise.resolve({
            version: '0.9.0',
            browserPath: '/fake/chrome-headless-shell',
            browserLaunches: true,
          }),
      }),
    );

    const found = findingByCode(report, HYPERFRAMES_CODE);
    expect(found.message).toContain('0.9.0');
    expect(found.message).toContain('0.10.27');
  });

  it('reports telemetry that stayed enabled with its dedicated finding code', async () => {
    const report = await runDoctorChecks(
      healthyOptions({
        hyperframesTelemetry: () => Promise.resolve({ enabled: true, source: 'config' }),
      }),
    );

    const found = findingByCode(report, HYPERFRAMES_TELEMETRY_CODE);
    expect(found.hint).toBe(HYPERFRAMES_TELEMETRY_HINT);
    expect(found.hint).toContain('HYPERFRAMES_NO_TELEMETRY=1');
    expect(found.hint).toContain('DO_NOT_TRACK=1');
    expect(checkById(report, 'hyperframes-telemetry').ok).toBe(false);
    expect(report.findings.some((candidate) => candidate.code === HYPERFRAMES_CODE)).toBe(false);
  });

  it('reports a telemetry probe failure with the same dedicated code', async () => {
    const report = await runDoctorChecks(
      healthyOptions({
        hyperframesTelemetry: () => Promise.reject(new Error('status unavailable')),
      }),
    );

    const found = findingByCode(report, HYPERFRAMES_TELEMETRY_CODE);
    expect(found.hint).toBe(HYPERFRAMES_TELEMETRY_HINT);
    expect(found.message).toContain('status unavailable');
  });

  it('reports a browser that does not launch headless', async () => {
    const report = await runDoctorChecks(
      healthyOptions({
        hyperframes: () =>
          Promise.resolve({
            version: '0.10.27',
            browserPath: '/fake/chrome-headless-shell',
            browserLaunches: false,
          }),
      }),
    );

    const found = findingByCode(report, HYPERFRAMES_BROWSER_CODE);
    expect(found.hint).toContain('hyperframes browser ensure');
    const action = report.fixActions.find(
      (candidate) => candidate.code === HYPERFRAMES_BROWSER_CODE,
    );
    expect(action?.kind).toBe('project');
    expect(action?.args).toContain('browser');
    expect(action?.args).toContain('ensure');
    expect(action?.cwd).toBe('/fake/repo');
  });

  it('reports a missing browser path even when a launch was not attempted', async () => {
    const report = await runDoctorChecks(
      healthyOptions({
        hyperframes: () =>
          Promise.resolve({ version: '0.10.27', browserPath: null, browserLaunches: false }),
      }),
    );

    expect(findingByCode(report, HYPERFRAMES_BROWSER_CODE).message).toContain('no browser');
  });
});

describe('runDoctorChecks fonts failures', () => {
  it('reports missing and mismatched fonts in one finding with a setup fix', async () => {
    const report = await runDoctorChecks(
      healthyOptions({
        fontsStatus: () =>
          Promise.resolve({
            manifestPresent: true,
            total: 7,
            missing: ['Vazirmatn-Bold.ttf'],
            mismatched: ['Vazirmatn-Regular.ttf'],
          }),
      }),
    );

    const found = findingByCode(report, FONTS_CODE);
    expect(found.data?.missingFiles).toEqual(['Vazirmatn-Bold.ttf']);
    expect(found.data?.mismatchedFiles).toEqual(['Vazirmatn-Regular.ttf']);
    expect(found.hint).toContain('bash setup.sh --fonts-only');
    const action = report.fixActions.find((candidate) => candidate.code === FONTS_CODE);
    expect(action?.kind).toBe('project');
    expect(action?.command).toBe('bash');
    expect(action?.args).toEqual(['setup.sh', '--fonts-only']);
    expect(action?.cwd).toBe('/fake/repo');
  });

  it('reports a missing fonts manifest', async () => {
    const report = await runDoctorChecks(
      healthyOptions({
        fontsStatus: () =>
          Promise.resolve({ manifestPresent: false, total: 0, missing: [], mismatched: [] }),
      }),
    );

    expect(findingByCode(report, FONTS_CODE).message).toContain('scripts/fonts.json');
  });
});

describe('runDoctorChecks GPU and torch failures (warnings, CPU fallback)', () => {
  it('reports a missing nvidia-smi as a warning that does not fail the report', async () => {
    const report = await runDoctorChecks(
      healthyOptions({ nvidiaDriverVersion: () => Promise.resolve(null) }),
    );

    const found = findingByCode(report, GPU_CODE);
    expect(found.severity).toBe('warning');
    expect(found.hint).toContain('sudo ubuntu-drivers autoinstall');
    expect(report.ok).toBe(true);
    expect(checkById(report, 'gpu').ok).toBe(false);
  });

  it('reports a GPU driver below the recorded minimum as a warning', async () => {
    const report = await runDoctorChecks(
      healthyOptions({ nvidiaDriverVersion: () => Promise.resolve('550.54') }),
    );

    const found = findingByCode(report, GPU_CODE);
    expect(found.message).toContain('550.54');
    expect(report.ok).toBe(true);
  });

  it('reports missing torch in the matte env with a uv sync fix', async () => {
    const report = await runDoctorChecks(
      healthyOptions({ torchCuda: () => Promise.resolve({ status: 'torch-missing' }) }),
    );

    const found = findingByCode(report, TORCH_CUDA_CODE);
    expect(found.severity).toBe('warning');
    expect(found.hint).toContain('uv sync --extra ml');
    const action = report.fixActions.find((candidate) => candidate.code === TORCH_CUDA_CODE);
    expect(action?.kind).toBe('project');
    expect(action?.args).toEqual(['sync', '--extra', 'ml']);
    expect(action?.cwd).toBe('/fake/repo/py/tools/mattehq');
  });

  it('reports torch without CUDA with the driver hint printed, not run', async () => {
    const report = await runDoctorChecks(
      healthyOptions({ torchCuda: () => Promise.resolve({ status: 'cuda-unavailable' }) }),
    );

    const found = findingByCode(report, TORCH_CUDA_CODE);
    expect(found.hint).toContain('sudo ubuntu-drivers autoinstall');
    const action = report.fixActions.find((candidate) => candidate.code === TORCH_CUDA_CODE);
    expect(action?.kind).toBe('system');
  });

  it('reports a failed torch probe as a warning naming the detail', async () => {
    const report = await runDoctorChecks(
      healthyOptions({
        torchCuda: () => Promise.resolve({ status: 'probe-failed', detail: 'uv run timed out' }),
      }),
    );

    const found = findingByCode(report, TORCH_CUDA_CODE);
    expect(found.message).toContain('uv run timed out');
    expect(report.ok).toBe(true);
  });
});

describe('runDoctorChecks machine guard failures', () => {
  it('reports the prlimit fallback as a warning naming the mechanism', async () => {
    const report = await runDoctorChecks(
      healthyOptions({ memoryCapKind: () => Promise.resolve('prlimit') }),
    );

    const found = findingByCode(report, SYSTEMD_SCOPE_CODE);
    expect(found.severity).toBe('warning');
    expect(found.message).toContain('prlimit');
    expect(report.ok).toBe(true);
    expect(checkById(report, 'memory-cap').required).toBe(false);
    expect(checkById(report, 'memory-cap').detail).toContain('prlimit');
  });

  it('reports no memory-cap mechanism at all as an error', async () => {
    const report = await runDoctorChecks(
      healthyOptions({ memoryCapKind: () => Promise.resolve('none') }),
    );

    const found = findingByCode(report, MEMORY_CAP_CODE);
    expect(found.severity).toBe('error');
    expect(found.hint).toContain('sudo apt install -y systemd');
    expect(report.ok).toBe(false);
  });

  it('reports disk space below the minimum free threshold', async () => {
    const report = await runDoctorChecks(
      healthyOptions({ diskFreeBytes: () => Promise.resolve(MINIMUM_DISK_FREE_BYTES - 1) }),
    );

    const found = findingByCode(report, DISK_FREE_CODE);
    expect(found.severity).toBe('error');
    expect(found.message).toContain('GiB');
  });

  it('passes disk space exactly at the minimum free threshold', async () => {
    const report = await runDoctorChecks(
      healthyOptions({ diskFreeBytes: () => Promise.resolve(MINIMUM_DISK_FREE_BYTES) }),
    );

    expect(report.findings).toEqual([]);
  });

  it('reports an unknown disk probe as a failure, not a pass', async () => {
    const report = await runDoctorChecks(
      healthyOptions({ diskFreeBytes: () => Promise.resolve(null) }),
    );

    expect(findingByCode(report, DISK_FREE_CODE).severity).toBe('error');
  });

  it('reports a cache over the size limit as a warning', async () => {
    const report = await runDoctorChecks(
      healthyOptions({ cacheSizeBytes: () => Promise.resolve(CACHE_SIZE_LIMIT_BYTES + 1) }),
    );

    const found = findingByCode(report, CACHE_SIZE_CODE);
    expect(found.severity).toBe('warning');
    expect(found.hint).toContain('cache prune');
    expect(report.ok).toBe(true);
  });

  it('passes a cache exactly at the size limit', async () => {
    const report = await runDoctorChecks(
      healthyOptions({ cacheSizeBytes: () => Promise.resolve(CACHE_SIZE_LIMIT_BYTES) }),
    );

    expect(report.findings).toEqual([]);
  });

  it('reports an unwritable lock directory with the mkdir hint', async () => {
    const report = await runDoctorChecks(
      healthyOptions({ lockDirWritable: () => Promise.resolve(false) }),
    );

    const found = findingByCode(report, LOCK_DIR_CODE);
    expect(found.severity).toBe('error');
    expect(found.hint).toContain('mkdir -p');
    expect(found.hint).toContain('.cache/cutwright');
  });

  it('names the configured GPU lock folder in the finding and fix (task P14.08)', async () => {
    const customLock = join(tmpdir(), 'cutwright-custom-gpu-lock', 'gpu.lock');
    const customDirectory = dirname(customLock);
    const report = await runDoctorChecks({
      ...healthyOptions({ lockDirWritable: () => Promise.resolve(false) }),
      env: { CUTWRIGHT_GPU_LOCK_PATH: customLock },
    });

    const found = findingByCode(report, LOCK_DIR_CODE);
    expect(found.data?.gpuDirectory).toBe(customDirectory);
    expect(found.hint).toContain(customDirectory);
    const action = report.fixActions.find((candidate) => candidate.code === LOCK_DIR_CODE);
    expect(action?.command).toContain(customDirectory);
  });
});

describe('runDoctorChecks OpenRouter key check (name only)', () => {
  it('reports a missing key as a warning that names only the variable', async () => {
    const report = await runDoctorChecks(
      healthyOptions({ openRouterKeyPresent: () => Promise.resolve(false) }),
    );

    const found = findingByCode(report, OPENROUTER_KEY_CODE);
    expect(found.severity).toBe('warning');
    expect(found.hint).toContain('OPENROUTER_API_KEY');
    expect(found.hint).toContain('.env');
    expect(report.ok).toBe(true);
  });
});

describe('applyDoctorFixes', () => {
  it('runs only project-local actions and never system commands', async () => {
    const report = await runDoctorChecks(
      healthyOptions({
        nodeVersion: () => Promise.resolve(null),
        uvSyncCheck: () => Promise.resolve(false),
        fontsStatus: () =>
          Promise.resolve({
            manifestPresent: true,
            total: 7,
            missing: ['Vazirmatn-Bold.ttf'],
            mismatched: [],
          }),
      }),
    );
    const calls: string[] = [];
    const applied = await applyDoctorFixes(report, (command, args) => {
      calls.push([command, ...args].join(' '));
      return Promise.resolve(0);
    });

    expect(calls).toEqual(['uv sync --all-packages', 'bash setup.sh --fonts-only']);
    expect(applied).toHaveLength(3);
    const systemFix = applied.find((candidate) => candidate.action.code === NODE_CHECK_CODE);
    expect(systemFix?.ok).toBe(false);
    expect(systemFix?.skipped).toBe(true);
    expect(
      applied.filter((candidate) => !candidate.skipped).every((candidate) => candidate.ok),
    ).toBe(true);
  });

  it('records a failed project fix and continues with the rest', async () => {
    const report = await runDoctorChecks(
      healthyOptions({
        uvSyncCheck: () => Promise.resolve(false),
        fontsStatus: () =>
          Promise.resolve({
            manifestPresent: true,
            total: 7,
            missing: ['Vazirmatn-Bold.ttf'],
            mismatched: [],
          }),
      }),
    );
    const applied = await applyDoctorFixes(report, (command) =>
      Promise.resolve(command === 'uv' ? 1 : 0),
    );

    const uvFix = applied.find((candidate) => candidate.action.command === 'uv');
    const fontsFix = applied.find((candidate) => candidate.action.command === 'bash');
    expect(uvFix?.ok).toBe(false);
    expect(fontsFix?.ok).toBe(true);
  });

  it('records a throwing runner as a failed fix', async () => {
    const report = await runDoctorChecks(
      healthyOptions({ uvSyncCheck: () => Promise.resolve(false) }),
    );
    const applied = await applyDoctorFixes(report, () => {
      throw new Error('spawn failed');
    });

    expect(applied[0]?.ok).toBe(false);
    expect(applied[0]?.error).toContain('spawn failed');
  });
});

describe('doctor version and output parsers', () => {
  it('extracts dotted versions and compares them numerically', () => {
    expect(parseDottedVersion('v22.22.3')).toBe('22.22.3');
    expect(parseDottedVersion('no version here')).toBeNull();
    expect(compareDottedVersions('22.22.3', '22.22.3')).toBe(0);
    expect(versionAtLeast('22.22.3', '22.22.3')).toBe(true);
    expect(versionAtLeast('22.9.0', '22.22.3')).toBe(false);
    expect(versionAtLeast('8.0', '8.0')).toBe(true);
    expect(versionAtLeast('7.9.9', '8.0')).toBe(false);
  });

  it('parses ffmpeg encoder lines by exact second-column match', () => {
    const text = [
      ' V..... libx264              libx264 H.264',
      ' V..... libx264rgb           libx264rgb',
    ].join('\n');

    expect(parseEncoderList(text)).toEqual(['libx264', 'libx264rgb']);
  });

  it('parses the hyperframes version line', () => {
    expect(parseHyperframesVersion('0.10.27\n')).toBe('0.10.27');
    expect(parseHyperframesVersion('hyperframes v0.10.27')).toBe('0.10.27');
    expect(parseHyperframesVersion('nothing')).toBeNull();
  });

  it('parses the torch CUDA probe JSON and rejects other output', () => {
    const parsed = parseTorchCudaOutput(
      JSON.stringify({ torchVersion: '2.11.0', cudaAvailable: true, cudaVersion: '12.6' }),
    );
    expect(parsed.status).toBe('available');

    const unavailable = parseTorchCudaOutput(
      JSON.stringify({ torchVersion: '2.11.0', cudaAvailable: false }),
    );
    expect(unavailable.status).toBe('cuda-unavailable');

    expect(parseTorchCudaOutput('not json').status).toBe('probe-failed');
  });
});

describe('real filesystem doctor probes', () => {
  let tempDirectory = '';

  beforeEach(() => {
    tempDirectory = mkdtempSync(join(tmpdir(), 'cutwright-doctor-test-'));
  });

  afterEach(() => {
    rmSync(tempDirectory, { recursive: true, force: true });
  });

  /**
   * Writes a minimal `scripts/fonts.json` plus font files into the temp
   * repo root, returning the expected fonts probe outcome helpers.
   *
   * @param files - File name to content mapping under `assets/fonts`.
   */
  function writeFontsRepo(files: Record<string, string>): void {
    const fontsDirectory = join(tempDirectory, 'assets', 'fonts');
    mkdirSync(join(tempDirectory, 'scripts'), { recursive: true });
    mkdirSync(fontsDirectory, { recursive: true });
    const manifestFiles = Object.entries(files).map(([fileName, content]) => ({
      file: fileName,
      url: `https://example.invalid/${fileName}`,
      sha256: createHash('sha256').update(content).digest('hex'),
    }));
    writeFileSync(
      join(tempDirectory, 'scripts', 'fonts.json'),
      JSON.stringify({ targetDir: 'assets/fonts', files: manifestFiles }),
    );
    for (const [fileName, content] of Object.entries(files)) {
      writeFileSync(join(fontsDirectory, fileName), content);
    }
  }

  it('verifies font hashes from scripts/fonts.json', async () => {
    writeFontsRepo({ 'Vazirmatn-Bold.ttf': 'bold-bytes', 'OFL.txt': 'license-bytes' });

    const status = await probeFontsStatus(tempDirectory);

    expect(status.manifestPresent).toBe(true);
    expect(status.total).toBe(2);
    expect(status.missing).toEqual([]);
    expect(status.mismatched).toEqual([]);
  });

  it('reports missing and corrupted font files by name', async () => {
    writeFontsRepo({ 'Vazirmatn-Bold.ttf': 'bold-bytes', 'OFL.txt': 'license-bytes' });
    writeFileSync(join(tempDirectory, 'assets', 'fonts', 'OFL.txt'), 'corrupted');
    rmSync(join(tempDirectory, 'assets', 'fonts', 'Vazirmatn-Bold.ttf'));

    const status = await probeFontsStatus(tempDirectory);

    expect(status.missing).toEqual(['Vazirmatn-Bold.ttf']);
    expect(status.mismatched).toEqual(['OFL.txt']);
  });

  it('reports a missing fonts manifest', async () => {
    const status = await probeFontsStatus(tempDirectory);

    expect(status.manifestPresent).toBe(false);
  });

  it('verifies the configured fonts folder override and doctor uses it (task P14.08)', async () => {
    const files = { 'Vazirmatn-Bold.ttf': 'bold-bytes', 'OFL.txt': 'license-bytes' };
    writeFontsRepo(files);
    // The install folder is incomplete; only the override is complete.
    rmSync(join(tempDirectory, 'assets', 'fonts', 'Vazirmatn-Bold.ttf'));
    const overrideDirectory = join(tempDirectory, 'custom-fonts');
    mkdirSync(overrideDirectory, { recursive: true });
    for (const [fileName, content] of Object.entries(files)) {
      writeFileSync(join(overrideDirectory, fileName), content);
    }

    const status = await probeFontsStatus(tempDirectory, overrideDirectory);
    expect(status.missing).toEqual([]);
    expect(status.mismatched).toEqual([]);

    const otherProbes: Partial<DoctorProbes> = { ...healthyProbes() };
    Reflect.deleteProperty(otherProbes, 'fontsStatus');
    const report = await runDoctorChecks({
      repoRoot: tempDirectory,
      env: { CUTWRIGHT_FONTS_DIR: overrideDirectory },
      expectedHyperframesVersion: '0.10.27',
      probes: otherProbes,
    });
    expect(report.findings.map((finding) => finding.code)).not.toContain(FONTS_CODE);
  });

  it('sums a directory tree for the cache size probe', async () => {
    mkdirSync(join(tempDirectory, 'nested'), { recursive: true });
    writeFileSync(join(tempDirectory, 'a.bin'), '12345');
    writeFileSync(join(tempDirectory, 'nested', 'b.bin'), '123');

    await expect(computeDirectorySize(tempDirectory)).resolves.toBe(8);
    await expect(computeDirectorySize(join(tempDirectory, 'absent'))).resolves.toBe(0);
  });

  it('probes lock directory writability', async () => {
    await expect(probeLockDirWritable(tempDirectory)).resolves.toBe(true);

    const filePath = join(tempDirectory, 'a-file');
    writeFileSync(filePath, 'x');
    await expect(probeLockDirWritable(join(filePath, 'child'))).resolves.toBe(false);
  });

  it('finds the OpenRouter key by name in env or .env, never by value', async () => {
    const secretValue = ['sk', 'doctor', 'test', 'secret', 'value'].join('-');
    await expect(
      probeOpenRouterKeyPresent({ OPENROUTER_API_KEY: secretValue }, tempDirectory),
    ).resolves.toBe(true);
    await expect(probeOpenRouterKeyPresent({}, tempDirectory)).resolves.toBe(false);
    await expect(
      probeOpenRouterKeyPresent({ OPENROUTER_API_KEY: '' }, tempDirectory),
    ).resolves.toBe(false);

    writeFileSync(join(tempDirectory, '.env'), `OTHER=1\nOPENROUTER_API_KEY=${secretValue}\n`);
    const present = await probeOpenRouterKeyPresent({}, tempDirectory);
    expect(present).toBe(true);
    expect(JSON.stringify({ present })).not.toContain(secretValue);

    writeFileSync(join(tempDirectory, '.env'), 'OPENROUTER_API_KEY=\n');
    await expect(probeOpenRouterKeyPresent({}, tempDirectory)).resolves.toBe(false);
  });
});

describe('throwing and empty probes become findings, not crashes', () => {
  it('reports a throwing fonts probe with its message', async () => {
    const report = await runDoctorChecks(
      healthyOptions({
        fontsStatus: () => Promise.reject(new Error('disk read failed')),
      }),
    );

    expect(findingByCode(report, FONTS_CODE).message).toContain('disk read failed');
  });

  it('reports a throwing torch probe as a warning', async () => {
    const report = await runDoctorChecks(
      healthyOptions({
        torchCuda: () => Promise.reject(new Error('uv missing')),
      }),
    );

    const found = findingByCode(report, TORCH_CUDA_CODE);
    expect(found.severity).toBe('warning');
    expect(found.message).toContain('uv missing');
    expect(report.ok).toBe(true);
  });

  it('reports a throwing lock probe as the lock finding', async () => {
    const report = await runDoctorChecks(
      healthyOptions({
        lockDirWritable: () => Promise.reject(new Error('permission denied')),
      }),
    );

    expect(findingByCode(report, LOCK_DIR_CODE).severity).toBe('error');
  });

  it('reports an unknown cache size as a warning', async () => {
    const report = await runDoctorChecks(
      healthyOptions({ cacheSizeBytes: () => Promise.resolve(null) }),
    );

    const found = findingByCode(report, CACHE_SIZE_CODE);
    expect(found.severity).toBe('warning');
    expect(report.ok).toBe(true);
  });

  it('skips ffmpeg header and legend lines when parsing encoders', () => {
    const text = [
      'Encoders:',
      ' V..... = Video',
      ' V..... libx264              libx264 H.264 (codec h264)',
      ' A..... aac                  AAC (codec aac)',
      '',
    ].join('\n');

    expect(parseEncoderList(text)).toEqual(['libx264', 'aac']);
    expect(parseDottedVersion('')).toBeNull();
  });

  it('rejects well-formed JSON with the wrong torch shape', () => {
    const parsed = parseTorchCudaOutput(JSON.stringify({ something: 'else' }));

    expect(parsed.status).toBe('probe-failed');
    expect(parsed.detail).toContain('expected JSON');
  });
});

describe('applyDoctorFixes with the default real runner', () => {
  it('maps real exit codes and spawn failures without throwing', async () => {
    const report: DoctorReport = {
      ok: false,
      checks: [],
      findings: [],
      repoRoot: '/fake/repo',
      fixActions: [
        {
          checkId: 'fake-ok',
          code: PYTHON_SYNC_CODE,
          kind: 'project',
          command: process.execPath,
          args: ['--version'],
          description: 'fake ok fix',
        },
        {
          checkId: 'fake-fail',
          code: PYTHON_SYNC_CODE,
          kind: 'project',
          command: process.execPath,
          args: ['-e', 'process.exit(3)'],
          description: 'fake failing fix',
        },
        {
          checkId: 'fake-spawn',
          code: PYTHON_SYNC_CODE,
          kind: 'project',
          command: 'cutwright-doctor-nonexistent-binary-xyz',
          args: [],
          description: 'fake unstartable fix',
        },
      ],
    };

    const applied = await applyDoctorFixes(report);

    expect(applied.map((candidate) => candidate.ok)).toEqual([true, false, false]);
    expect(applied.map((candidate) => candidate.exitCode)).toEqual([0, 3, 1]);
  });
});

describe('runDoctorChecks against the real repo policy files', () => {
  it('loads minimums and the HyperFrames pin from the repo root', async () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
    const report = await runDoctorChecks({ ...healthyOptions(), repoRoot });

    expect(report.ok).toBe(true);
    expect(checkById(report, 'node').detail).toContain('22.22.3');
    expect(checkById(report, 'hyperframes').ok).toBe(true);
  });
});

describe('real doctor probes against this machine', () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
  const probes = createRealDoctorProbes({ repoRoot, env: process.env });

  it('reads the node, pnpm and uv versions', async () => {
    await expect(probes.nodeVersion()).resolves.toMatch(/^\d+\.\d+/);
    await expect(probes.pnpmVersion()).resolves.toMatch(/^\d+\.\d+/);
    await expect(probes.uvVersion()).resolves.toMatch(/^\d+\.\d+/);
  });

  it('reads the ffmpeg version token and encoders', async () => {
    const observed = await probes.ffmpeg();

    expect(observed.versionToken).not.toBeNull();
    expect(observed.encoders).not.toBeNull();
    expect(observed.encoders).toContain('libx264');
  });

  it('measures disk, cache and the memory-cap mechanism', async () => {
    const freeBytes = await probes.diskFreeBytes();
    expect(typeof freeBytes).toBe('number');
    expect(freeBytes ?? 0).toBeGreaterThan(0);
    const cacheBytes = await probes.cacheSizeBytes();
    expect(typeof cacheBytes).toBe('number');
    expect(['systemd-run', 'prlimit', 'none']).toContain(await probes.memoryCapKind());
    const driverVersion = await probes.nvidiaDriverVersion();
    expect(driverVersion === null || /^\d+\.\d+/.test(driverVersion)).toBe(true);
    // Walking ~/.cache/cutwright takes seconds on the reference machine
    // (~17 GB), and can exceed the 5s default under parallel load;
    // like the real-machine probes below, budget it generously.
  }, 120_000);

  it('probes HyperFrames and its browser via pnpm exec', async () => {
    const observed = await probes.hyperframes();

    expect(observed.version).not.toBeNull();
    expect(observed.browserPath).not.toBeNull();
    expect(observed.browserLaunches).toBe(true);
  }, 120_000);

  it('probes HyperFrames telemetry with the Cutwright environment switch', async () => {
    await expect(probes.hyperframesTelemetry()).resolves.toMatchObject({
      enabled: false,
      source: 'HYPERFRAMES_NO_TELEMETRY',
    });
  }, 120_000);

  it('answers uv sync --check and the torch probe without installing', async () => {
    expect(typeof (await probes.uvSyncCheck())).toBe('boolean');
    const torch = await probes.torchCuda();
    // A probe-failed here would mean the probe itself is broken (uv
    // and python are present on the reference machine); the matte env
    // legitimately answers torch-missing until its ml extra is
    // synced, or available/cuda-unavailable once torch imports.
    expect(['available', 'torch-missing', 'cuda-unavailable']).toContain(torch.status);
    expect(typeof (await probes.openRouterKeyPresent())).toBe('boolean');
    await expect(probes.lockDirWritable()).resolves.toBe(true);
  }, 180_000);
});
