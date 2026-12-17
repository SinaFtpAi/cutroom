import type { Finding } from '@cutwright/core';

import type { MemoryCapKind } from '../spawn.js';

/**
 * Shared types, finding codes and defaults for `cutwright doctor`
 * (task P2.11). Every check produces at most one finding in the
 * `E91xx` machine-and-doctor range; required checks are errors and
 * optional degradations with a CPU or local fallback (constitution
 * C9) are warnings, so a machine without a GPU can still pass. The
 * codes are registered in `@cutwright/core`: `CR-E9110` to `CR-E9118`,
 * `CR-W9119` to `CR-W9121`, `CR-E9122`, `CR-E9123`, `CR-W9124`,
 * `CR-E9125`, `CR-W9126` and `CR-E9127`.
 */

/** Finding code: Node.js missing or below the recorded minimum. */
export const NODE_CHECK_CODE = 'CR-E9110';
/** Finding code: pnpm missing or below the recorded minimum. */
export const PNPM_CHECK_CODE = 'CR-E9111';
/** Finding code: uv missing or below the recorded minimum. */
export const UV_CHECK_CODE = 'CR-E9112';
/** Finding code: Python environments are not synced (`uv sync --check`). */
export const PYTHON_SYNC_CODE = 'CR-E9113';
/** Finding code: ffmpeg missing or below the recorded minimum. */
export const FFMPEG_VERSION_CODE = 'CR-E9114';
/** Finding code: a required ffmpeg encoder is missing. */
export const FFMPEG_ENCODER_CODE = 'CR-E9115';
/** Finding code: HyperFrames missing or not the pinned version. */
export const HYPERFRAMES_CODE = 'CR-E9116';
/** Finding code: the HyperFrames headless browser does not launch. */
export const HYPERFRAMES_BROWSER_CODE = 'CR-E9117';
/** Finding code: a pinned font is missing or its SHA-256 differs. */
export const FONTS_CODE = 'CR-E9118';
/** Finding code: no NVIDIA driver, or below the recorded minimum (warning). */
export const GPU_CODE = 'CR-W9119';
/** Finding code: torch CUDA unavailable in the matte env (warning). */
export const TORCH_CUDA_CODE = 'CR-W9120';
/** Finding code: systemd user scopes unavailable, prlimit fallback (warning). */
export const SYSTEMD_SCOPE_CODE = 'CR-W9121';
/** Finding code: no memory-cap mechanism works at all. */
export const MEMORY_CAP_CODE = 'CR-E9122';
/** Finding code: free disk space below the doctor minimum. */
export const DISK_FREE_CODE = 'CR-E9123';
/** Finding code: the Cutwright cache is over its size limit (warning). */
export const CACHE_SIZE_CODE = 'CR-W9124';
/** Finding code: a lock directory cannot be created or written. */
export const LOCK_DIR_CODE = 'CR-E9125';
/** Finding code: `OPENROUTER_API_KEY` is not set by name (warning). */
export const OPENROUTER_KEY_CODE = 'CR-W9126';
/** Finding code: HyperFrames telemetry is not switched off or cannot be verified. */
export const HYPERFRAMES_TELEMETRY_CODE = 'CR-E9127';

/**
 * Encoders every ffmpeg must offer, in report order. Exact names only:
 * a build offering `libx264rgb` does not satisfy `libx264` (the same
 * rule `setup.sh` and `docs/setup.md` state).
 */
export const REQUIRED_FFMPEG_ENCODERS = ['libx264', 'libvpx-vp9', 'aac', 'prores_ks'] as const;

/**
 * Minimum free disk the doctor accepts, in bytes: 10 GiB. Renders and
 * caches are the large writers on the run computer, so a doctor that
 * passes with less headroom would let the first heavy node fail late;
 * the executor additionally refuses a node under 2x its own estimate
 * (architecture section 9).
 */
export const MINIMUM_DISK_FREE_BYTES = 10 * 1024 * 1024 * 1024;

/**
 * Cache size limit the doctor warns over, in bytes: 20 GiB, matching
 * the `cache prune --max-size 20G` default of architecture section 7.
 */
export const CACHE_SIZE_LIMIT_BYTES = 20 * 1024 * 1024 * 1024;

/**
 * Built-in tool minimums, mirroring `scripts/versions.json` (the file
 * `setup.sh` reads). `runDoctorChecks` replaces these with the file
 * values when the file is present in the repo root, so the JSON stays
 * the single runtime source and these are only the fallback for a
 * repo copy without it.
 */
export const DEFAULT_TOOL_MINIMUMS: Readonly<Record<string, string>> = {
  node: '22.22.3',
  pnpm: '12.28.0',
  uv: '0.13.5',
  ffmpeg: '8.0',
  'nvidia-smi': '616.56',
};

/**
 * Built-in Ubuntu install hints, mirroring `scripts/versions.json`
 * exactly; replaced by the file values when present (see
 * {@link DEFAULT_TOOL_MINIMUMS}).
 */
export const DEFAULT_INSTALL_HINTS: Readonly<Record<string, string>> = {
  node: 'curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get install -y nodejs',
  pnpm: 'corepack enable && corepack prepare pnpm@12.28.0 --activate',
  uv: 'curl -LsSf https://astral.sh/uv/install.sh | sh',
  ffmpeg: 'sudo apt install -y ffmpeg',
  'nvidia-smi': 'sudo ubuntu-drivers autoinstall',
};

/** What the ffmpeg probe observed: a version token and encoder names. */
export interface FfmpegProbe {
  /** First dotted version or git-snapshot token from `ffmpeg -version`. */
  versionToken: string | null;
  /** Exact encoder names from `ffmpeg -encoders`, or null when absent. */
  encoders: readonly string[] | null;
}

/** What the HyperFrames probe observed, via subprocess only (R-03). */
export interface HyperframesProbe {
  /** Installed HyperFrames version, or null when the CLI is absent. */
  version: string | null;
  /** Headless Chrome executable path, or null when none is cached. */
  browserPath: string | null;
  /** True when the browser executable launched (`--version` exited 0). */
  browserLaunches: boolean;
}

/** What one HyperFrames telemetry status probe observed. */
export interface HyperframesTelemetryObservation {
  /** Effective telemetry setting reported by the pinned CLI. */
  enabled: boolean;
  /** Why the CLI chose that setting, such as `HYPERFRAMES_NO_TELEMETRY`. */
  source: string;
}

/**
 * Reads the pinned HyperFrames telemetry status for the doctor check.
 * The real probe runs `hyperframes telemetry status --json` with the
 * telemetry switches applied; tests inject a canned one.
 */
export type HyperframesTelemetryProbe = () => Promise<HyperframesTelemetryObservation>;

/** Why the torch CUDA probe did not report an available CUDA torch. */
export type TorchCudaStatus = 'available' | 'torch-missing' | 'cuda-unavailable' | 'probe-failed';

/** What the torch probe observed in the mattehq environment. */
export interface TorchCudaProbe {
  /** Probe outcome: available, or the reason it is not. */
  status: TorchCudaStatus;
  /** Torch version when torch imported, for example `2.11.0`. */
  torchVersion?: string | undefined;
  /** CUDA version torch was built with, when it reported one. */
  cudaVersion?: string | undefined;
  /** Short failure detail for `probe-failed`, never a secret. */
  detail?: string | undefined;
}

/** What the fonts probe observed against `scripts/fonts.json`. */
export interface FontsProbe {
  /** True when `scripts/fonts.json` could be read and parsed. */
  manifestPresent: boolean;
  /** Number of files the manifest pins. */
  total: number;
  /** Pinned files absent on disk, by file name. */
  missing: readonly string[];
  /** Pinned files whose SHA-256 differs, by file name. */
  mismatched: readonly string[];
}

/**
 * Injectable environment probes for {@link runDoctorChecks}: tests
 * pass fakes to exercise every failure without changing the machine,
 * production uses {@link createRealDoctorProbes}. Probes report raw
 * observations only (a key's presence, never its value) and must not
 * install or download anything; `--fix` is the only mutating path.
 */
export interface DoctorProbes {
  /** Dotted Node version (`node --version`), or null when absent. */
  nodeVersion: () => Promise<string | null>;
  /** Dotted pnpm version, or null when absent. */
  pnpmVersion: () => Promise<string | null>;
  /** Dotted uv version, or null when absent. */
  uvVersion: () => Promise<string | null>;
  /** True when `uv sync --check --all-packages` exits 0 in `py/`. */
  uvSyncCheck: () => Promise<boolean>;
  /** Observed ffmpeg version token and encoders. */
  ffmpeg: () => Promise<FfmpegProbe>;
  /** Observed HyperFrames version and headless browser state. */
  hyperframes: () => Promise<HyperframesProbe>;
  /** Observed HyperFrames telemetry setting under Cutwright's environment switches. */
  hyperframesTelemetry: HyperframesTelemetryProbe;
  /** Dotted NVIDIA driver version from `nvidia-smi`, or null. */
  nvidiaDriverVersion: () => Promise<string | null>;
  /** Torch and CUDA state inside the mattehq environment. */
  torchCuda: () => Promise<TorchCudaProbe>;
  /** Memory-cap mechanism that works on this machine. */
  memoryCapKind: () => Promise<MemoryCapKind>;
  /** Free bytes on the repo filesystem, or null when undetermined. */
  diskFreeBytes: () => Promise<number | null>;
  /** Bytes under `~/.cache/cutwright`, or null when undetermined. */
  cacheSizeBytes: () => Promise<number | null>;
  /**
   * True when both machine-guard lock directories accept a write. The
   * real probe intentionally ensures each directory exists (creating
   * it recursively) before probing writability; see
   * `probeLockDirWritable` in `probes.ts`.
   */
  lockDirWritable: () => Promise<boolean>;
  /** True when `OPENROUTER_API_KEY` is set by name (value never read out). */
  openRouterKeyPresent: () => Promise<boolean>;
  /** Font presence and hash state against `scripts/fonts.json`. */
  fontsStatus: () => Promise<FontsProbe>;
}

/** One check line of a doctor report: identity, verdict and evidence. */
export interface DoctorCheckResult {
  /** Stable check id, for example `node` or `ffmpeg-encoders`. */
  id: string;
  /** Human-readable check name. */
  name: string;
  /** True when a failure is an error rather than a warning. */
  required: boolean;
  /** True when the check passed. */
  ok: boolean;
  /** One line of evidence: the observed version, size or mechanism. */
  detail: string;
}

/** Whether a fix runs under `--fix` or is only printed for the user. */
export type DoctorFixKind = 'project' | 'system';

/**
 * One repair action for a failed check. Project actions are local to
 * the repo or the user cache (pnpm install, uv sync, font fetch,
 * browser download) and are the only ones `--fix` runs; system actions
 * carry the exact Ubuntu command as a single shell string in
 * `command` with no `args`, and are printed, never executed.
 */
export interface DoctorFixAction {
  /** Id of the check this action repairs. */
  checkId: string;
  /** Finding code of the failed check. */
  code: string;
  /** `project` actions run under `--fix`; `system` actions only print. */
  kind: DoctorFixKind;
  /** Executable for project actions; the full shell command for system ones. */
  command: string;
  /** Arguments without the executable (empty for system actions). */
  args: readonly string[];
  /** Working directory for project actions, when not the repo root. */
  cwd?: string | undefined;
  /** Why this command fixes the check, in one sentence. */
  description: string;
}

/** The full result of one doctor run: checks, findings and fix plan. */
export interface DoctorReport {
  /** True when no error-severity finding fired (warnings may remain). */
  ok: boolean;
  /** Every check, in stable report order. */
  checks: readonly DoctorCheckResult[];
  /** One finding per failed check, in check order. */
  findings: readonly Finding[];
  /** Repair plan for the failed checks, in check order. */
  fixActions: readonly DoctorFixAction[];
  /** Repo root the checks ran against. */
  repoRoot: string;
}

/** Options for {@link runDoctorChecks}; every field has a real default. */
export interface DoctorOptions {
  /** Repo root holding `scripts/`, `py/` and `packages/` (cwd default). */
  repoRoot?: string | undefined;
  /** Environment for probes and the OpenRouter name check. */
  env?: NodeJS.ProcessEnv | undefined;
  /** Probe overrides; missing probes use the real ones. */
  probes?: Partial<DoctorProbes> | undefined;
  /** Tool minimum overrides merged over `scripts/versions.json`. */
  minimums?: Readonly<Partial<Record<string, string>>> | undefined;
  /** Install hint overrides merged over `scripts/versions.json`. */
  installHints?: Readonly<Partial<Record<string, string>>> | undefined;
  /** Pinned HyperFrames version; default reads `packages/render`. */
  expectedHyperframesVersion?: string | undefined;
  /** Free-disk threshold in bytes; default {@link MINIMUM_DISK_FREE_BYTES}. */
  minimumDiskFreeBytes?: number | undefined;
  /** Cache warning threshold in bytes; default {@link CACHE_SIZE_LIMIT_BYTES}. */
  cacheSizeLimitBytes?: number | undefined;
}
