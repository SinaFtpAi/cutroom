import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
  probeFontsStatus,
  probeLockDirWritable,
  probeOpenRouterKeyPresent,
} from '../src/doctor/probes.js';
import * as mediaIndex from '../src/index.js';

/**
 * Tests for task P2.11 (`cutroom doctor` checks in `@cutroom/media`).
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
    nodeVersion: async () => '22.22.3',
    pnpmVersion: async () => '12.28.0',
    uvVersion: async () => '0.13.5',
    uvSyncCheck: async () => true,
    ffmpeg: async () => HEALTHY_FFMPEG,
    hyperframes: async () => ({
      version: '0.10.27',
      browserPath: '/fake/chrome-headless-shell',
      browserLaunches: true,
    }),
    nvidiaDriverVersion: async () => '616.56',
    torchCuda: async () => HEALTHY_TORCH,
    memoryCapKind: async () => 'systemd-run',
    diskFreeBytes: async () => 100 * GIB,
    cacheSizeBytes: async () => GIB,
    lockDirWritable: async () => true,
    openRouterKeyPresent: async () => true,
    fontsStatus: async () => HEALTHY_FONTS,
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
    expect(report.checks).toHaveLength(16);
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
    const report = await runDoctorChecks(healthyOptions({ nodeVersion: async () => null }));

    const found = findingByCode(report, NODE_CHECK_CODE);
    expect(found.severity).toBe('error');
    expect(found.hint).toContain('apt-get install -y nodejs');
    expect(found.hint).toContain('nodesource');
    expect(report.ok).toBe(false);
    expect(checkById(report, 'node').ok).toBe(false);
  });

  it('reports a node version below the recorded minimum', async () => {
    const report = await runDoctorChecks(healthyOptions({ nodeVersion: async () => '20.19.0' }));

    const found = findingByCode(report, NODE_CHECK_CODE);
    expect(found.message).toContain('20.19.0');
    expect(checkById(report, 'node').detail).toContain('22.22.3');
  });

  it('reports a missing pnpm with the corepack hint', async () => {
    const report = await runDoctorChecks(healthyOptions({ pnpmVersion: async () => null }));

    const found = findingByCode(report, PNPM_CHECK_CODE);
    expect(found.hint).toContain('corepack enable');
    expect(found.hint).toContain('corepack prepare pnpm@12.28.0');
    expect(report.ok).toBe(false);
  });

  it('reports a pnpm version below the recorded minimum', async () => {
    const report = await runDoctorChecks(healthyOptions({ pnpmVersion: async () => '9.0.0' }));

    expect(findingByCode(report, PNPM_CHECK_CODE).message).toContain('9.0.0');
  });

  it('reports a missing uv with the astral install hint', async () => {
    const report = await runDoctorChecks(healthyOptions({ uvVersion: async () => null }));

    const found = findingByCode(report, UV_CHECK_CODE);
    expect(found.hint).toContain('astral.sh/uv/install.sh');
    expect(report.ok).toBe(false);
  });

  it('reports a uv version below the recorded minimum', async () => {
    const report = await runDoctorChecks(healthyOptions({ uvVersion: async () => '0.9.0' }));

    expect(findingByCode(report, UV_CHECK_CODE).message).toContain('0.9.0');
  });
});

describe('runDoctorChecks python environment check', () => {
  it('reports unsynced python environments and plans a uv sync fix', async () => {
    const report = await runDoctorChecks(healthyOptions({ uvSyncCheck: async () => false }));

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
        uvSyncCheck: async () => {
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
      healthyOptions({ ffmpeg: async () => ({ versionToken: null, encoders: null }) }),
    );

    const found = findingByCode(report, FFMPEG_VERSION_CODE);
    expect(found.hint).toContain('sudo apt install -y ffmpeg');
    expect(findingByCode(report, FFMPEG_ENCODER_CODE).hint).toContain('sudo apt install -y ffmpeg');
    expect(report.ok).toBe(false);
  });

  it('reports a numeric ffmpeg below the minimum', async () => {
    const report = await runDoctorChecks(
      healthyOptions({
        ffmpeg: async () => ({ versionToken: '6.0.1', encoders: HEALTHY_FFMPEG.encoders }),
      }),
    );

    expect(findingByCode(report, FFMPEG_VERSION_CODE).message).toContain('6.0.1');
  });

  it('trusts a git-snapshot ffmpeg when its encoders are present', async () => {
    const report = await runDoctorChecks(
      healthyOptions({
        ffmpeg: async () => ({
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
        ffmpeg: async () => ({ versionToken: '8.0.1', encoders: ['libx264rgb', 'aac'] }),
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
        hyperframes: async () => ({ version: null, browserPath: null, browserLaunches: false }),
      }),
    );

    const found = findingByCode(report, HYPERFRAMES_CODE);
    expect(found.hint).toContain('pnpm install --frozen-lockfile');
    const action = report.fixActions.find((candidate) => candidate.code === HYPERFRAMES_CODE);
    expect(action?.kind).toBe('project');
    expect(action?.command).toBe('pnpm');
    expect(action?.args).toEqual(['install', '--frozen-lockfile']);
    // A missing install also fails the browser check with its own code.
    expect(findingByCode(report, HYPERFRAMES_BROWSER_CODE).severity).toBe('error');
  });

  it('reports a HyperFrames version other than the pinned one', async () => {
    const report = await runDoctorChecks(
      healthyOptions({
        hyperframes: async () => ({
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

  it('reports a browser that does not launch headless', async () => {
    const report = await runDoctorChecks(
      healthyOptions({
        hyperframes: async () => ({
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
  });

  it('reports a missing browser path even when a launch was not attempted', async () => {
    const report = await runDoctorChecks(
      healthyOptions({
        hyperframes: async () => ({ version: '0.10.27', browserPath: null, browserLaunches: false }),
      }),
    );

    expect(findingByCode(report, HYPERFRAMES_BROWSER_CODE).message).toContain('no browser');
  });
});

describe('runDoctorChecks fonts failures', () => {
  it('reports missing and mismatched fonts in one finding with a setup fix', async () => {
    const report = await runDoctorChecks(
      healthyOptions({
        fontsStatus: async () => ({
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
        fontsStatus: async () => ({ manifestPresent: false, total: 0, missing: [], mismatched: [] }),
      }),
    );

    expect(findingByCode(report, FONTS_CODE).message).toContain('scripts/fonts.json');
  });
});

describe('runDoctorChecks GPU and torch failures (warnings, CPU fallback)', () => {
  it('reports a missing nvidia-smi as a warning that does not fail the report', async () => {
    const report = await runDoctorChecks(healthyOptions({ nvidiaDriverVersion: async () => null }));

    const found = findingByCode(report, GPU_CODE);
    expect(found.severity).toBe('warning');
    expect(found.hint).toContain('sudo ubuntu-drivers autoinstall');
    expect(report.ok).toBe(true);
    expect(checkById(report, 'gpu').ok).toBe(false);
  });

  it('reports a GPU driver below the recorded minimum as a warning', async () => {
    const report = await runDoctorChecks(
      healthyOptions({ nvidiaDriverVersion: async () => '550.54' }),
    );

    const found = findingByCode(report, GPU_CODE);
    expect(found.message).toContain('550.54');
    expect(report.ok).toBe(true);
  });

  it('reports missing torch in the matte env with a uv sync fix', async () => {
    const report = await runDoctorChecks(
      healthyOptions({ torchCuda: async () => ({ status: 'torch-missing' }) }),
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
      healthyOptions({ torchCuda: async () => ({ status: 'cuda-unavailable' }) }),
    );

    const found = findingByCode(report, TORCH_CUDA_CODE);
    expect(found.hint).toContain('sudo ubuntu-drivers autoinstall');
    const action = report.fixActions.find((candidate) => candidate.code === TORCH_CUDA_CODE);
    expect(action?.kind).toBe('system');
  });

  it('reports a failed torch probe as a warning naming the detail', async () => {
    const report = await runDoctorChecks(
      healthyOptions({
        torchCuda: async () => ({ status: 'probe-failed', detail: 'uv run timed out' }),
      }),
    );

    const found = findingByCode(report, TORCH_CUDA_CODE);
    expect(found.message).toContain('uv run timed out');
    expect(report.ok).toBe(true);
  });
});

describe('runDoctorChecks machine guard failures', () => {
  it('reports the prlimit fallback as a warning naming the mechanism', async () => {
    const report = await runDoctorChecks(healthyOptions({ memoryCapKind: async () => 'prlimit' }));

    const found = findingByCode(report, SYSTEMD_SCOPE_CODE);
    expect(found.severity).toBe('warning');
    expect(found.message).toContain('prlimit');
    expect(report.ok).toBe(true);
    expect(checkById(report, 'memory-cap').detail).toContain('prlimit');
  });

  it('reports no memory-cap mechanism at all as an error', async () => {
    const report = await runDoctorChecks(healthyOptions({ memoryCapKind: async () => 'none' }));

    const found = findingByCode(report, MEMORY_CAP_CODE);
    expect(found.severity).toBe('error');
    expect(found.hint).toContain('sudo apt install -y systemd');
    expect(report.ok).toBe(false);
  });

  it('reports disk space below the minimum free threshold', async () => {
    const report = await runDoctorChecks(
      healthyOptions({ diskFreeBytes: async () => MINIMUM_DISK_FREE_BYTES - 1 }),
    );

    const found = findingByCode(report, DISK_FREE_CODE);
    expect(found.severity).toBe('error');
    expect(found.message).toContain('GiB');
  });

  it('passes disk space exactly at the minimum free threshold', async () => {
    const report = await runDoctorChecks(
      healthyOptions({ diskFreeBytes: async () => MINIMUM_DISK_FREE_BYTES }),
    );

    expect(report.findings).toEqual([]);
  });

  it('reports an unknown disk probe as a failure, not a pass', async () => {
    const report = await runDoctorChecks(healthyOptions({ diskFreeBytes: async () => null }));

    expect(findingByCode(report, DISK_FREE_CODE).severity).toBe('error');
  });

  it('reports a cache over the size limit as a warning', async () => {
    const report = await runDoctorChecks(
      healthyOptions({ cacheSizeBytes: async () => CACHE_SIZE_LIMIT_BYTES + 1 }),
    );

    const found = findingByCode(report, CACHE_SIZE_CODE);
    expect(found.severity).toBe('warning');
    expect(found.hint).toContain('cache prune');
    expect(report.ok).toBe(true);
  });

  it('passes a cache exactly at the size limit', async () => {
    const report = await runDoctorChecks(
      healthyOptions({ cacheSizeBytes: async () => CACHE_SIZE_LIMIT_BYTES }),
    );

    expect(report.findings).toEqual([]);
  });

  it('reports an unwritable lock directory with the mkdir hint', async () => {
    const report = await runDoctorChecks(healthyOptions({ lockDirWritable: async () => false }));

    const found = findingByCode(report, LOCK_DIR_CODE);
    expect(found.severity).toBe('error');
    expect(found.hint).toContain('mkdir -p');
    expect(found.hint).toContain('.cache/cutroom');
  });
});

describe('runDoctorChecks OpenRouter key check (name only)', () => {
  it('reports a missing key as a warning that names only the variable', async () => {
    const report = await runDoctorChecks(
      healthyOptions({ openRouterKeyPresent: async () => false }),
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
        nodeVersion: async () => null,
        uvSyncCheck: async () => false,
        fontsStatus: async () => ({
          manifestPresent: true,
          total: 7,
          missing: ['Vazirmatn-Bold.ttf'],
          mismatched: [],
        }),
      }),
    );
    const calls: string[] = [];
    const applied = await applyDoctorFixes(report, async (command, args) => {
      calls.push([command, ...args].join(' '));
      return 0;
    });

    expect(calls).toEqual(['uv sync --all-packages', 'bash setup.sh --fonts-only']);
    expect(applied).toHaveLength(3);
    const systemFix = applied.find((candidate) => candidate.action.code === NODE_CHECK_CODE);
    expect(systemFix?.ok).toBe(false);
    expect(systemFix?.skipped).toBe(true);
    expect(applied.filter((candidate) => !candidate.skipped).every((candidate) => candidate.ok)).toBe(
      true,
    );
  });

  it('records a failed project fix and continues with the rest', async () => {
    const report = await runDoctorChecks(
      healthyOptions({
        uvSyncCheck: async () => false,
        fontsStatus: async () => ({
          manifestPresent: true,
          total: 7,
          missing: ['Vazirmatn-Bold.ttf'],
          mismatched: [],
        }),
      }),
    );
    const applied = await applyDoctorFixes(report, async (command) => (command === 'uv' ? 1 : 0));

    const uvFix = applied.find((candidate) => candidate.action.command === 'uv');
    const fontsFix = applied.find((candidate) => candidate.action.command === 'bash');
    expect(uvFix?.ok).toBe(false);
    expect(fontsFix?.ok).toBe(true);
  });

  it('records a throwing runner as a failed fix', async () => {
    const report = await runDoctorChecks(healthyOptions({ uvSyncCheck: async () => false }));
    const applied = await applyDoctorFixes(report, async () => {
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
    const text = [' V..... libx264              libx264 H.264', ' V..... libx264rgb           libx264rgb'].join(
      '\n',
    );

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
    tempDirectory = mkdtempSync(join(tmpdir(), 'cutroom-doctor-test-'));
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
    const secretValue = 'sk-doctor-test-secret-value';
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
