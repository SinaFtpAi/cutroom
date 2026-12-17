import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { resolveGpuLockPath } from '@cutwright/core';
import { z } from 'zod';

import {
  checkFonts,
  checkFfmpeg,
  checkHyperframesAll,
  checkHyperframesTelemetry,
  checkNode,
  checkPnpm,
  checkPythonSync,
  checkUv,
} from './checks.js';
import type { DoctorCheckContext, DoctorCheckOutcome } from './checks.js';
import {
  checkCacheSize,
  checkDisk,
  checkGpu,
  checkLockDir,
  checkMemoryCap,
  checkOpenRouterKey,
  checkTorchCuda,
} from './checks-machine.js';
import { createRealDoctorProbes } from './probes.js';
import type { DoctorOptions, DoctorProbes, DoctorReport } from './types.js';
import {
  CACHE_SIZE_LIMIT_BYTES,
  DEFAULT_INSTALL_HINTS,
  DEFAULT_TOOL_MINIMUMS,
  MINIMUM_DISK_FREE_BYTES,
} from './types.js';

/**
 * Orchestration for `cutwright doctor` (task P2.11): resolves the real
 * probes and policy (tool minimums and install hints from
 * `scripts/versions.json` when present, the HyperFrames pin from
 * `packages/render/package.json`), runs every check, and folds the
 * outcomes into one {@link DoctorReport}. A missing or malformed
 * policy file falls back to the built-in recorded values so doctor
 * still reports on a partial checkout.
 */

/** Boundary schema for one tool entry of `scripts/versions.json`. */
const VersionToolSchema = z.looseObject({
  minimum: z.string().min(1),
  required: z.boolean(),
  installHint: z.string().min(1),
});

/** Boundary schema for `scripts/versions.json`. */
const VersionsFileSchema = z.looseObject({
  tools: z.record(z.string(), VersionToolSchema),
});

/** Boundary schema for `packages/render/package.json` (pin lookup). */
const RenderPackageSchema = z.looseObject({
  devDependencies: z.record(z.string(), z.string()).optional(),
});

/** Minimums and hints loaded from `scripts/versions.json`. */
interface VersionsPolicy {
  minimums: Record<string, string>;
  installHints: Record<string, string>;
}

/**
 * Reads one JSON file and parses it as unknown JSON, returning null
 * on any failure (absent file, broken JSON). Policy files are
 * advisory for doctor: their absence must not abort the checks.
 *
 * @param filePath - JSON file to read.
 * @returns The parsed JSON value, or null.
 */
async function readJsonFile(filePath: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(filePath, 'utf8')) as unknown;
  } catch {
    return null;
  }
}

/**
 * Loads tool minimums and install hints from
 * `<repoRoot>/scripts/versions.json`, falling back to the built-in
 * recorded values for tools the file does not name.
 *
 * @param repoRoot - Repo root holding `scripts/versions.json`.
 * @returns Resolved minimums and hints by tool name.
 */
async function loadVersionsPolicy(repoRoot: string): Promise<VersionsPolicy> {
  const parsed = VersionsFileSchema.safeParse(
    await readJsonFile(join(repoRoot, 'scripts', 'versions.json')),
  );
  const minimums: Record<string, string> = { ...DEFAULT_TOOL_MINIMUMS };
  const installHints: Record<string, string> = { ...DEFAULT_INSTALL_HINTS };
  if (parsed.success) {
    for (const [toolName, tool] of Object.entries(parsed.data.tools)) {
      minimums[toolName] = tool.minimum;
      installHints[toolName] = tool.installHint;
    }
  }
  return { minimums, installHints };
}

/**
 * Reads the pinned HyperFrames version from
 * `<repoRoot>/packages/render/package.json` devDependencies.
 *
 * @param repoRoot - Repo root holding `packages/render`.
 * @returns The pinned `hyperframes` version, or undefined.
 */
async function loadExpectedHyperframesVersion(repoRoot: string): Promise<string | undefined> {
  const parsed = RenderPackageSchema.safeParse(
    await readJsonFile(join(repoRoot, 'packages', 'render', 'package.json')),
  );
  if (!parsed.success) {
    return undefined;
  }
  return parsed.data.devDependencies?.hyperframes;
}

/**
 * Merges probe overrides over the real probe set, ignoring keys set
 * to undefined so a partial override object cannot blank a probe.
 *
 * @param realProbes - Real probe set built for this run.
 * @param overrides - Caller-supplied probe overrides (tests).
 * @returns The merged probe set.
 */
function mergeProbes(
  realProbes: DoctorProbes,
  overrides: Partial<DoctorProbes> | undefined,
): DoctorProbes {
  if (overrides === undefined) {
    return realProbes;
  }
  return {
    nodeVersion: overrides.nodeVersion ?? realProbes.nodeVersion,
    pnpmVersion: overrides.pnpmVersion ?? realProbes.pnpmVersion,
    uvVersion: overrides.uvVersion ?? realProbes.uvVersion,
    uvSyncCheck: overrides.uvSyncCheck ?? realProbes.uvSyncCheck,
    ffmpeg: overrides.ffmpeg ?? realProbes.ffmpeg,
    hyperframes: overrides.hyperframes ?? realProbes.hyperframes,
    hyperframesTelemetry: overrides.hyperframesTelemetry ?? realProbes.hyperframesTelemetry,
    nvidiaDriverVersion: overrides.nvidiaDriverVersion ?? realProbes.nvidiaDriverVersion,
    torchCuda: overrides.torchCuda ?? realProbes.torchCuda,
    memoryCapKind: overrides.memoryCapKind ?? realProbes.memoryCapKind,
    diskFreeBytes: overrides.diskFreeBytes ?? realProbes.diskFreeBytes,
    cacheSizeBytes: overrides.cacheSizeBytes ?? realProbes.cacheSizeBytes,
    lockDirWritable: overrides.lockDirWritable ?? realProbes.lockDirWritable,
    openRouterKeyPresent: overrides.openRouterKeyPresent ?? realProbes.openRouterKeyPresent,
    fontsStatus: overrides.fontsStatus ?? realProbes.fontsStatus,
  };
}

/**
 * Merges string-record overrides over a base record, skipping
 * undefined values so the result stays a total record.
 *
 * @param base - Base values by key.
 * @param overrides - Partial overrides by key.
 * @returns The merged total record.
 */
function mergeStringRecord(
  base: Readonly<Record<string, string>>,
  overrides: Readonly<Partial<Record<string, string>>> | undefined,
): Record<string, string> {
  const merged: Record<string, string> = { ...base };
  if (overrides !== undefined) {
    for (const [key, value] of Object.entries(overrides)) {
      if (value !== undefined) {
        merged[key] = value;
      }
    }
  }
  return merged;
}

/**
 * Runs all doctor checks against one repo root and environment and
 * returns the combined report: checks in stable order, one finding
 * per failed check, the matching fix plan, and `ok` true exactly when
 * no error-severity finding fired. Check-only: nothing is installed,
 * synced or downloaded here; `--fix` lives in `applyDoctorFixes`.
 *
 * @param options - Repo root, environment, probe and policy overrides.
 * @returns The doctor report for this machine and repo state.
 */
export async function runDoctorChecks(options: DoctorOptions = {}): Promise<DoctorReport> {
  const repoRoot = options.repoRoot ?? process.cwd();
  const env = options.env ?? process.env;
  const realProbes = createRealDoctorProbes({ repoRoot, env });
  const probes = mergeProbes(realProbes, options.probes);
  const filePolicy = await loadVersionsPolicy(repoRoot);
  const expectedHyperframesVersion =
    options.expectedHyperframesVersion ?? (await loadExpectedHyperframesVersion(repoRoot));
  const context: DoctorCheckContext = {
    probes,
    repoRoot,
    minimums: mergeStringRecord(filePolicy.minimums, options.minimums),
    installHints: mergeStringRecord(filePolicy.installHints, options.installHints),
    ...(expectedHyperframesVersion === undefined ? {} : { expectedHyperframesVersion }),
    minimumDiskFreeBytes: options.minimumDiskFreeBytes ?? MINIMUM_DISK_FREE_BYTES,
    cacheSizeLimitBytes: options.cacheSizeLimitBytes ?? CACHE_SIZE_LIMIT_BYTES,
    gpuLockDirectory: dirname(resolveGpuLockPath(env)),
  };
  const outcomes = await runAllChecks(context);
  const findings = outcomes.flatMap((outcome) =>
    outcome.finding === undefined ? [] : [outcome.finding],
  );
  const fixActions = outcomes.flatMap((outcome) =>
    outcome.fixAction === undefined ? [] : [outcome.fixAction],
  );
  return {
    ok: !findings.some((found) => found.severity === 'error'),
    checks: outcomes.map((outcome) => outcome.result),
    findings,
    fixActions,
    repoRoot,
  };
}

/**
 * Runs every doctor check in stable report order and collects the
 * outcomes. Pairs (ffmpeg, HyperFrames) share one probe observation.
 *
 * @param context - Check context with probes and policy.
 * @returns Every check outcome, in report order.
 */
async function runAllChecks(context: DoctorCheckContext): Promise<readonly DoctorCheckOutcome[]> {
  const outcomes: DoctorCheckOutcome[] = [];
  outcomes.push(await checkNode(context));
  outcomes.push(await checkPnpm(context));
  outcomes.push(await checkUv(context));
  outcomes.push(await checkPythonSync(context));
  outcomes.push(...(await checkFfmpeg(context)));
  outcomes.push(...(await checkHyperframesAll(context)));
  outcomes.push(await checkHyperframesTelemetry(async () => context.probes.hyperframesTelemetry()));
  outcomes.push(await checkFonts(context));
  outcomes.push(await checkGpu(context));
  outcomes.push(await checkTorchCuda(context));
  outcomes.push(await checkMemoryCap(context));
  outcomes.push(await checkDisk(context));
  outcomes.push(await checkCacheSize(context));
  outcomes.push(await checkLockDir(context));
  outcomes.push(await checkOpenRouterKey(context));
  return outcomes;
}
