import { homedir } from 'node:os';
import { join } from 'node:path';

import { attempt, doctorFinding, failed, formatGiB, passed, systemAction } from './checks.js';
import type { DoctorCheckContext, DoctorCheckOutcome } from './checks.js';
import type { DoctorFixAction } from './types.js';
import {
  CACHE_SIZE_CODE,
  DISK_FREE_CODE,
  GPU_CODE,
  LOCK_DIR_CODE,
  MEMORY_CAP_CODE,
  OPENROUTER_KEY_CODE,
  SYSTEMD_SCOPE_CODE,
  TORCH_CUDA_CODE,
} from './types.js';
import { versionAtLeast } from './parsers.js';

/**
 * Machine-guard and optional-capability doctor checks (task P2.11):
 * GPU driver, torch CUDA, memory-cap mechanism, disk space, cache
 * size, lock directories and the OpenRouter key name check. Splitting
 * these from the tool checks in `checks.ts` keeps both files within
 * the quality size guideline.
 */

/**
 * Checks the NVIDIA driver. Optional per constitution C9: without a
 * GPU the nodes fall back to CPU, so this is a warning that never
 * fails the report on its own.
 *
 * @param context - Check context.
 * @returns The gpu check outcome.
 */
export async function checkGpu(context: DoctorCheckContext): Promise<DoctorCheckOutcome> {
  const checkId = 'gpu';
  const name = 'GPU driver';
  const minimum = context.minimums['nvidia-smi'] ?? '';
  const hint = context.installHints['nvidia-smi'] ?? 'sudo ubuntu-drivers autoinstall';
  const fixAction = systemAction(
    checkId,
    GPU_CODE,
    hint,
    'Install NVIDIA drivers on Ubuntu (GPU work falls back to CPU until then).',
  );
  const attemptResult = await attempt(async () => context.probes.nvidiaDriverVersion());
  const driver = attemptResult.succeeded ? attemptResult.value : null;
  if (driver === null) {
    return failed(
      checkId,
      name,
      false,
      'nvidia-smi not found',
      doctorFinding(
        GPU_CODE,
        'warning',
        'No NVIDIA GPU driver was found; GPU nodes fall back to the CPU.',
        hint,
        { minimum },
      ),
      fixAction,
    );
  }
  if (!versionAtLeast(driver, minimum)) {
    return failed(
      checkId,
      name,
      false,
      `${driver} (minimum ${minimum})`,
      doctorFinding(
        GPU_CODE,
        'warning',
        `NVIDIA driver ${driver} is below the recorded minimum ${minimum}; GPU nodes fall back to the CPU.`,
        hint,
        { version: driver, minimum },
      ),
      fixAction,
    );
  }
  return passed(checkId, name, false, `${driver} (minimum ${minimum})`);
}

/**
 * Checks torch CUDA inside the mattehq environment. Missing torch is
 * a project-local fix (`uv sync --extra ml`); torch without a working
 * GPU is a driver problem printed for the user, never run.
 *
 * @param context - Check context.
 * @returns The torch-cuda check outcome.
 */
export async function checkTorchCuda(context: DoctorCheckContext): Promise<DoctorCheckOutcome> {
  const checkId = 'torch-cuda';
  const name = 'torch CUDA (matte env)';
  const syncFix: DoctorFixAction = {
    checkId,
    code: TORCH_CUDA_CODE,
    kind: 'project',
    command: 'uv',
    args: ['sync', '--extra', 'ml'],
    cwd: join(context.repoRoot, 'py', 'tools', 'mattehq'),
    description: 'Install the mattehq ML extra (torch with CUDA wheels).',
  };
  const driverHint = context.installHints['nvidia-smi'] ?? 'sudo ubuntu-drivers autoinstall';
  const attemptResult = await attempt(async () => context.probes.torchCuda());
  if (!attemptResult.succeeded) {
    return failed(
      checkId,
      name,
      false,
      attemptResult.errorText,
      doctorFinding(
        TORCH_CUDA_CODE,
        'warning',
        `Torch CUDA could not be probed (${attemptResult.errorText}); matte falls back to the CPU.`,
        'Run uv sync --extra ml in py/tools/mattehq, or run cutwright doctor --fix.',
      ),
      syncFix,
    );
  }
  const observed = attemptResult.value;
  if (observed.status === 'available') {
    const cudaText = observed.cudaVersion === undefined ? '' : `, CUDA ${observed.cudaVersion}`;
    return passed(
      checkId,
      name,
      false,
      `torch ${observed.torchVersion ?? 'present'} with CUDA available${cudaText}`,
    );
  }
  if (observed.status === 'torch-missing') {
    return failed(
      checkId,
      name,
      false,
      'torch is not installed in the mattehq env',
      doctorFinding(
        TORCH_CUDA_CODE,
        'warning',
        'Torch is not installed in the matte environment; matte falls back to the CPU.',
        'Run uv sync --extra ml in py/tools/mattehq, or run cutwright doctor --fix.',
      ),
      syncFix,
    );
  }
  if (observed.status === 'cuda-unavailable') {
    return failed(
      checkId,
      name,
      false,
      `torch ${observed.torchVersion ?? 'present'} without CUDA`,
      doctorFinding(
        TORCH_CUDA_CODE,
        'warning',
        'Torch is installed but CUDA is unavailable; matte falls back to the CPU.',
        driverHint,
        { torchVersion: observed.torchVersion ?? null },
      ),
      systemAction(
        checkId,
        TORCH_CUDA_CODE,
        driverHint,
        'Install NVIDIA drivers on Ubuntu so torch can use the GPU.',
      ),
    );
  }
  const detailText = observed.detail ?? 'the probe returned no detail';
  return failed(
    checkId,
    name,
    false,
    detailText,
    doctorFinding(
      TORCH_CUDA_CODE,
      'warning',
      `Torch CUDA probe failed (${detailText}); matte falls back to the CPU.`,
      'Run uv sync --extra ml in py/tools/mattehq, then run cutwright doctor again.',
    ),
    syncFix,
  );
}

/**
 * Checks the memory-cap mechanism (architecture section 9): a
 * systemd-run user scope is the preferred cap, prlimit is the stated
 * fallback (a warning naming the mechanism), and no mechanism at all
 * is an error because uncapped heavy work can take the machine down.
 *
 * @param context - Check context.
 * @returns The memory-cap check outcome.
 */
export async function checkMemoryCap(context: DoctorCheckContext): Promise<DoctorCheckOutcome> {
  const checkId = 'memory-cap';
  const name = 'Memory cap';
  const attemptResult = await attempt(async () => context.probes.memoryCapKind());
  const kind = attemptResult.succeeded ? attemptResult.value : 'none';
  if (kind === 'systemd-run') {
    return passed(checkId, name, true, 'systemd-run user scope (MemoryMax cgroup cap)');
  }
  if (kind === 'prlimit') {
    return failed(
      checkId,
      name,
      false,
      'prlimit fallback (systemd user scope unavailable)',
      doctorFinding(
        SYSTEMD_SCOPE_CODE,
        'warning',
        'Systemd user scopes are unavailable; memory caps fall back to prlimit.',
        'For a cgroup memory cap use a host with systemd user scopes (on Ubuntu: sudo apt install -y systemd); the prlimit fallback still caps memory.',
        { capKind: kind },
      ),
    );
  }
  return failed(
    checkId,
    name,
    true,
    'no working memory-cap mechanism',
    doctorFinding(
      MEMORY_CAP_CODE,
      'error',
      'No memory-cap mechanism works on this machine (no systemd user scope, no prlimit).',
      'Install the cap tools on Ubuntu with: sudo apt install -y systemd util-linux.',
      { capKind: kind },
    ),
    systemAction(
      checkId,
      MEMORY_CAP_CODE,
      'sudo apt install -y systemd util-linux',
      'Install systemd user scopes and prlimit on Ubuntu.',
    ),
  );
}

/**
 * Checks free disk space on the repo filesystem against the doctor
 * minimum, failing early instead of mid-render.
 *
 * @param context - Check context.
 * @returns The disk check outcome.
 */
export async function checkDisk(context: DoctorCheckContext): Promise<DoctorCheckOutcome> {
  const checkId = 'disk';
  const name = 'Disk space';
  const minimum = context.minimumDiskFreeBytes;
  const attemptResult = await attempt(async () => context.probes.diskFreeBytes());
  const freeBytes = attemptResult.succeeded ? attemptResult.value : null;
  const hint =
    'Free disk space (see df -h), for example by pruning the Cutwright cache, then run cutwright doctor again.';
  if (freeBytes === null) {
    return failed(
      checkId,
      name,
      true,
      'free space unknown',
      doctorFinding(DISK_FREE_CODE, 'error', 'Free disk space could not be determined.', hint, {
        minimumBytes: minimum,
      }),
    );
  }
  if (freeBytes < minimum) {
    return failed(
      checkId,
      name,
      true,
      `${formatGiB(freeBytes)} free (minimum ${formatGiB(minimum)})`,
      doctorFinding(
        DISK_FREE_CODE,
        'error',
        `Only ${formatGiB(freeBytes)} is free; at least ${formatGiB(minimum)} is required.`,
        hint,
        { freeBytes, minimumBytes: minimum },
      ),
    );
  }
  return passed(
    checkId,
    name,
    true,
    `${formatGiB(freeBytes)} free (minimum ${formatGiB(minimum)})`,
  );
}

/**
 * Checks the Cutwright cache size against its limit. Over the limit is
 * a warning with the prune command printed, because pruning is
 * destructive and must ask for `--yes` (quality section 2).
 *
 * @param context - Check context.
 * @returns The cache-size check outcome.
 */
export async function checkCacheSize(context: DoctorCheckContext): Promise<DoctorCheckOutcome> {
  const checkId = 'cache-size';
  const name = 'Cache size';
  const limit = context.cacheSizeLimitBytes;
  const attemptResult = await attempt(async () => context.probes.cacheSizeBytes());
  const cacheBytes = attemptResult.succeeded ? attemptResult.value : null;
  const hint = 'Run cutwright cache prune --max-size 20G --yes to prune the cache to its limit.';
  if (cacheBytes === null) {
    return failed(
      checkId,
      name,
      false,
      'cache size unknown',
      doctorFinding(
        CACHE_SIZE_CODE,
        'warning',
        'The Cutwright cache size could not be determined.',
        hint,
        { limitBytes: limit },
      ),
    );
  }
  if (cacheBytes > limit) {
    return failed(
      checkId,
      name,
      false,
      `${formatGiB(cacheBytes)} in ~/.cache/cutwright (limit ${formatGiB(limit)})`,
      doctorFinding(
        CACHE_SIZE_CODE,
        'warning',
        `The Cutwright cache is ${formatGiB(cacheBytes)}, over its ${formatGiB(limit)} limit.`,
        hint,
        { cacheBytes, limitBytes: limit },
      ),
    );
  }
  return passed(
    checkId,
    name,
    false,
    `${formatGiB(cacheBytes)} in ~/.cache/cutwright (limit ${formatGiB(limit)})`,
  );
}

/**
 * Checks that both machine-guard lock directories (architecture
 * section 9) can be created and written. The `lockDirWritable` probe
 * intentionally ensures each directory exists (creating it
 * recursively) before probing writability with a temp file, so a
 * passing check may create the heavy lock directory and the GPU lock
 * directory (the `CUTWRIGHT_GPU_LOCK_PATH` folder, task P14.08) as a
 * side effect. When the probe still fails,
 * the fix command is only printed for the user to run.
 *
 * @param context - Check context.
 * @returns The lock-dir check outcome.
 */
export async function checkLockDir(context: DoctorCheckContext): Promise<DoctorCheckOutcome> {
  const checkId = 'lock-dir';
  const name = 'Lock directories';
  const homeDirectory = homedir();
  const heavyDirectory = join(homeDirectory, '.cache', 'cutwright');
  // Use the effective folder passed in the context (resolved from the
  // doctor env), not process.env, so the detail, finding and fix name
  // the directory the lock probe actually created.
  const gpuDirectory = context.gpuLockDirectory;
  const hint = `Create the lock directories with: mkdir -p ${heavyDirectory} ${gpuDirectory} && chmod u+w ${heavyDirectory} ${gpuDirectory}.`;
  const fixAction = systemAction(
    checkId,
    LOCK_DIR_CODE,
    `mkdir -p ${heavyDirectory} ${gpuDirectory} && chmod u+w ${heavyDirectory} ${gpuDirectory}`,
    'Create the machine-guard lock directories.',
  );
  const attemptResult = await attempt(async () => context.probes.lockDirWritable());
  if (attemptResult.succeeded && attemptResult.value) {
    return passed(checkId, name, true, `${heavyDirectory} and ${gpuDirectory} writable`);
  }
  return failed(
    checkId,
    name,
    true,
    'a lock directory is not writable',
    doctorFinding(
      LOCK_DIR_CODE,
      'error',
      'A machine-guard lock directory cannot be created or written.',
      hint,
      { heavyDirectory, gpuDirectory },
    ),
    fixAction,
  );
}

/**
 * Checks that `OPENROUTER_API_KEY` is set, by name only. The hint
 * names the variable and the `.env` file; no value is ever read out
 * by the probe or included here (constitution C7).
 *
 * @param context - Check context.
 * @returns The openrouter-key check outcome.
 */
export async function checkOpenRouterKey(context: DoctorCheckContext): Promise<DoctorCheckOutcome> {
  const checkId = 'openrouter-key';
  const name = 'OpenRouter API key';
  const hint =
    'Set OPENROUTER_API_KEY in the environment or in the repo .env file (cloud transcription only; local engines need no key).';
  const attemptResult = await attempt(async () => context.probes.openRouterKeyPresent());
  if (attemptResult.succeeded && attemptResult.value) {
    return passed(checkId, name, false, 'OPENROUTER_API_KEY is set (value not shown)');
  }
  return failed(
    checkId,
    name,
    false,
    'OPENROUTER_API_KEY is not set',
    doctorFinding(
      OPENROUTER_KEY_CODE,
      'warning',
      'OPENROUTER_API_KEY is not set; cloud transcription is unavailable.',
      hint,
    ),
  );
}
