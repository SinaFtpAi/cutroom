import { join } from 'node:path';

import type { Finding, Severity } from '@cutroom/core';

import { parseDottedVersion, versionAtLeast } from './parsers.js';
import type { DoctorCheckResult, DoctorFixAction, DoctorProbes } from './types.js';
import {
  FFMPEG_ENCODER_CODE,
  FFMPEG_VERSION_CODE,
  FONTS_CODE,
  HYPERFRAMES_BROWSER_CODE,
  HYPERFRAMES_CODE,
  NODE_CHECK_CODE,
  PNPM_CHECK_CODE,
  PYTHON_SYNC_CODE,
  REQUIRED_FFMPEG_ENCODERS,
  UV_CHECK_CODE,
} from './types.js';

/**
 * Tool doctor checks of task P2.11 (node, pnpm, uv, Python sync,
 * ffmpeg, HyperFrames, fonts), one outcome each: a check result line,
 * at most one finding, and at most one fix action. The machine-guard
 * checks live in `checks-machine.ts`. Findings are built directly as
 * plain objects (the `CR-E91xx` codes are registered by Lane A after
 * this task; see `types.ts`).
 */

/** Everything a check needs: probes plus resolved policy values. */
export interface DoctorCheckContext {
  /** Probe set (real or faked) the checks observe. */
  probes: DoctorProbes;
  /** Repo root for fix working directories and hints. */
  repoRoot: string;
  /** Tool minimums by tool name. */
  minimums: Readonly<Record<string, string>>;
  /** Ubuntu install hints by tool name. */
  installHints: Readonly<Record<string, string>>;
  /** Pinned HyperFrames version, when known. */
  expectedHyperframesVersion?: string | undefined;
  /** Free-disk threshold in bytes. */
  minimumDiskFreeBytes: number;
  /** Cache warning threshold in bytes. */
  cacheSizeLimitBytes: number;
}

/** One check's outcome: result line, optional finding, optional fix. */
export interface DoctorCheckOutcome {
  /** Check result line for the report. */
  result: DoctorCheckResult;
  /** Finding when the check failed, absent when it passed. */
  finding?: Finding;
  /** Fix action when the check failed and a command exists. */
  fixAction?: DoctorFixAction;
}

/** A probe attempt: the value, or the error text that replaced it. */
type Attempt<T> = { succeeded: true; value: T } | { succeeded: false; errorText: string };

/** Bytes in one gibibyte for human-readable sizes. */
const BYTES_PER_GIB = 1024 * 1024 * 1024;

/**
 * Runs one probe, converting a throw into its message so a broken
 * probe fails its own check kindly instead of aborting the doctor.
 *
 * @param probe - Probe call to attempt.
 * @returns The value, or the caught error's message.
 */
export async function attempt<T>(probe: () => Promise<T>): Promise<Attempt<T>> {
  try {
    return { succeeded: true, value: await probe() };
  } catch (error) {
    return {
      succeeded: false,
      errorText: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Builds one doctor finding directly (the E91xx codes register in
 * Lane A; {@link finding} from core would throw for them today).
 *
 * @param code - Doctor finding code, for example `CR-E9110`.
 * @param severity - Error for required checks, warning for optional.
 * @param message - One sentence naming what is wrong and what was seen.
 * @param hint - One sentence with the exact Ubuntu fix command.
 * @param data - Structured detail for JSON consumers.
 * @returns The plain finding object.
 */
export function doctorFinding(
  code: string,
  severity: Severity,
  message: string,
  hint: string,
  data?: Record<string, unknown>,
): Finding {
  return {
    code,
    severity,
    message,
    hint,
    docs: `docs/findings/${code}.md`,
    ...(data === undefined ? {} : { data }),
  };
}

/**
 * Builds a passed check outcome.
 *
 * @param checkId - Stable check id.
 * @param name - Human-readable check name.
 * @param required - Whether a failure would be an error.
 * @param detail - Evidence line.
 * @returns The passing outcome.
 */
export function passed(
  checkId: string,
  name: string,
  required: boolean,
  detail: string,
): DoctorCheckOutcome {
  return { result: { id: checkId, name, required, ok: true, detail } };
}

/**
 * Builds a failed check outcome with its finding and optional fix.
 *
 * @param checkId - Stable check id.
 * @param name - Human-readable check name.
 * @param required - Whether this failure is an error.
 * @param detail - Evidence line naming what was observed.
 * @param finding - The one finding for this check.
 * @param fixAction - Repair action, when a command exists.
 * @returns The failing outcome.
 */
export function failed(
  checkId: string,
  name: string,
  required: boolean,
  detail: string,
  finding: Finding,
  fixAction?: DoctorFixAction,
): DoctorCheckOutcome {
  return {
    result: { id: checkId, name, required, ok: false, detail },
    finding,
    ...(fixAction === undefined ? {} : { fixAction }),
  };
}

/**
 * Builds a printed-only system fix action carrying one shell command.
 *
 * @param checkId - Id of the check this repairs.
 * @param code - Finding code of the check.
 * @param command - Exact Ubuntu command for the user to run.
 * @param description - Why the command fixes the check.
 * @returns The system fix action.
 */
export function systemAction(
  checkId: string,
  code: string,
  command: string,
  description: string,
): DoctorFixAction {
  return { checkId, code, kind: 'system', command, args: [], description };
}

/**
 * Formats a byte count as GiB with one decimal, for disk and cache
 * details and messages.
 *
 * @param bytes - Byte count.
 * @returns Text such as `9.9 GiB`.
 */
export function formatGiB(bytes: number): string {
  return `${(bytes / BYTES_PER_GIB).toFixed(1)} GiB`;
}

/**
 * Checks one `name --version` style tool (node, pnpm, uv) against its
 * recorded minimum, with the versions.json install hint as the fix.
 *
 * @param context - Check context with probes and policy.
 * @param checkId - Stable check id.
 * @param name - Human-readable tool name.
 * @param code - Finding code for this tool.
 * @param actualVersion - Parsed dotted version, or null when absent.
 * @param minimumKey - Minimums and hints key for this tool.
 * @returns The check outcome.
 */
function checkToolVersion(
  context: DoctorCheckContext,
  checkId: string,
  name: string,
  code: string,
  actualVersion: string | null,
  minimumKey: string,
): DoctorCheckOutcome {
  const minimum = context.minimums[minimumKey] ?? '';
  const hint = context.installHints[minimumKey] ?? `Install ${name} on Ubuntu.`;
  const fixAction = systemAction(checkId, code, hint, `Install or upgrade ${name} on Ubuntu.`);
  if (actualVersion === null) {
    return failed(
      checkId,
      name,
      true,
      'not found on PATH',
      doctorFinding(code, 'error', `${name} was not found on PATH.`, hint, {
        minimum,
      }),
      fixAction,
    );
  }
  if (!versionAtLeast(actualVersion, minimum)) {
    return failed(
      checkId,
      name,
      true,
      `${actualVersion} (minimum ${minimum})`,
      doctorFinding(
        code,
        'error',
        `${name} ${actualVersion} is below the required minimum ${minimum}.`,
        hint,
        { version: actualVersion, minimum },
      ),
      fixAction,
    );
  }
  return passed(checkId, name, true, `${actualVersion} (minimum ${minimum})`);
}

/**
 * Checks Node.js against the recorded minimum.
 *
 * @param context - Check context.
 * @returns The node check outcome.
 */
export async function checkNode(context: DoctorCheckContext): Promise<DoctorCheckOutcome> {
  const attemptResult = await attempt(async () => context.probes.nodeVersion());
  const actual = attemptResult.succeeded ? attemptResult.value : null;
  return checkToolVersion(context, 'node', 'Node.js', NODE_CHECK_CODE, actual, 'node');
}

/**
 * Checks pnpm against the recorded minimum.
 *
 * @param context - Check context.
 * @returns The pnpm check outcome.
 */
export async function checkPnpm(context: DoctorCheckContext): Promise<DoctorCheckOutcome> {
  const attemptResult = await attempt(async () => context.probes.pnpmVersion());
  const actual = attemptResult.succeeded ? attemptResult.value : null;
  return checkToolVersion(context, 'pnpm', 'pnpm', PNPM_CHECK_CODE, actual, 'pnpm');
}

/**
 * Checks uv against the recorded minimum.
 *
 * @param context - Check context.
 * @returns The uv check outcome.
 */
export async function checkUv(context: DoctorCheckContext): Promise<DoctorCheckOutcome> {
  const attemptResult = await attempt(async () => context.probes.uvVersion());
  const actual = attemptResult.succeeded ? attemptResult.value : null;
  return checkToolVersion(context, 'uv', 'uv', UV_CHECK_CODE, actual, 'uv');
}

/**
 * Checks that the Python workspace matches its lockfile
 * (`uv sync --check --all-packages` in `py/`). The fix is the
 * project-local sync itself, so `--fix` may run it.
 *
 * @param context - Check context.
 * @returns The python-environments check outcome.
 */
export async function checkPythonSync(context: DoctorCheckContext): Promise<DoctorCheckOutcome> {
  const checkId = 'python-envs';
  const name = 'Python environments';
  const attemptResult = await attempt(async () => context.probes.uvSyncCheck());
  const fixAction: DoctorFixAction = {
    checkId,
    code: PYTHON_SYNC_CODE,
    kind: 'project',
    command: 'uv',
    args: ['sync', '--all-packages'],
    cwd: join(context.repoRoot, 'py'),
    description: 'Sync the Python workspace to its lockfile.',
  };
  if (!attemptResult.succeeded) {
    return failed(
      checkId,
      name,
      true,
      `uv sync --check failed: ${attemptResult.errorText}`,
      doctorFinding(
        PYTHON_SYNC_CODE,
        'error',
        `Python environments are not synced (${attemptResult.errorText}).`,
        'Run uv sync --all-packages in the py/ directory, or run cutroom doctor --fix.',
      ),
      fixAction,
    );
  }
  if (!attemptResult.value) {
    return failed(
      checkId,
      name,
      true,
      'uv sync --check reports the environment is outdated',
      doctorFinding(
        PYTHON_SYNC_CODE,
        'error',
        'Python environments do not match uv.lock.',
        'Run uv sync --all-packages in the py/ directory, or run cutroom doctor --fix.',
      ),
      fixAction,
    );
  }
  return passed(checkId, name, true, 'uv sync --check passes');
}

/**
 * Checks the ffmpeg build itself: a numeric build must meet the
 * recorded minimum, and a git snapshot (no dotted version, as on the
 * GPU PC) is trusted here and gated by the encoder check instead,
 * mirroring `setup.sh`.
 *
 * @param context - Check context.
 * @param versionToken - Observed version token, or null when absent.
 * @returns The ffmpeg check outcome.
 */
function checkFfmpegVersion(
  context: DoctorCheckContext,
  versionToken: string | null,
): DoctorCheckOutcome {
  const checkId = 'ffmpeg';
  const name = 'ffmpeg';
  const minimum = context.minimums.ffmpeg ?? '';
  const hint = context.installHints.ffmpeg ?? 'sudo apt install -y ffmpeg';
  const fixAction = systemAction(
    checkId,
    FFMPEG_VERSION_CODE,
    hint,
    'Install or upgrade ffmpeg on Ubuntu.',
  );
  if (versionToken === null) {
    return failed(
      checkId,
      name,
      true,
      'not found on PATH',
      doctorFinding(FFMPEG_VERSION_CODE, 'error', 'ffmpeg was not found on PATH.', hint, {
        minimum,
      }),
      fixAction,
    );
  }
  const dotted = parseDottedVersion(versionToken);
  if (dotted === null) {
    return passed(checkId, name, true, `${versionToken} (git snapshot; encoders checked next)`);
  }
  if (!versionAtLeast(dotted, minimum)) {
    return failed(
      checkId,
      name,
      true,
      `${dotted} (minimum ${minimum})`,
      doctorFinding(
        FFMPEG_VERSION_CODE,
        'error',
        `ffmpeg ${dotted} is below the required minimum ${minimum}.`,
        hint,
        { version: dotted, minimum },
      ),
      fixAction,
    );
  }
  return passed(checkId, name, true, `${dotted} (minimum ${minimum})`);
}

/**
 * Checks that ffmpeg offers every required encoder by exact name.
 *
 * @param context - Check context.
 * @param encoders - Observed encoder names, or null when ffmpeg is absent.
 * @returns The ffmpeg-encoders check outcome.
 */
function checkFfmpegEncoders(
  context: DoctorCheckContext,
  encoders: readonly string[] | null,
): DoctorCheckOutcome {
  const checkId = 'ffmpeg-encoders';
  const name = 'ffmpeg encoders';
  const hint = context.installHints.ffmpeg ?? 'sudo apt install -y ffmpeg';
  const fixAction = systemAction(
    checkId,
    FFMPEG_ENCODER_CODE,
    hint,
    'Install an ffmpeg build with the required encoders on Ubuntu.',
  );
  const present = new Set(encoders ?? []);
  const missing = REQUIRED_FFMPEG_ENCODERS.filter((encoder) => !present.has(encoder));
  if (encoders === null || missing.length > 0) {
    return failed(
      checkId,
      name,
      true,
      missing.length > 0 ? `missing: ${missing.join(', ')}` : 'not checked (ffmpeg absent)',
      doctorFinding(
        FFMPEG_ENCODER_CODE,
        'error',
        encoders === null
          ? 'ffmpeg encoders cannot be checked because ffmpeg is not available.'
          : `ffmpeg is missing required encoders: ${missing.join(', ')}.`,
        hint,
        { missingEncoders: [...missing] },
      ),
      fixAction,
    );
  }
  return passed(checkId, name, true, `present: ${REQUIRED_FFMPEG_ENCODERS.join(', ')}`);
}

/**
 * Checks ffmpeg version and encoders from one probe observation.
 *
 * @param context - Check context.
 * @returns The ffmpeg and ffmpeg-encoders outcomes, in report order.
 */
export async function checkFfmpeg(
  context: DoctorCheckContext,
): Promise<readonly [DoctorCheckOutcome, DoctorCheckOutcome]> {
  const attemptResult = await attempt(async () => context.probes.ffmpeg());
  const observed = attemptResult.succeeded
    ? attemptResult.value
    : { versionToken: null, encoders: null };
  return [
    checkFfmpegVersion(context, observed.versionToken),
    checkFfmpegEncoders(context, observed.encoders),
  ];
}

/**
 * Checks the HyperFrames install (via subprocess only, R-03) against
 * the pinned version when one is known. The fix is the project-local
 * `pnpm install`, which provides the render package's pinned CLI.
 *
 * @param context - Check context.
 * @param version - Observed HyperFrames version, or null when absent.
 * @returns The hyperframes check outcome.
 */
function checkHyperframes(context: DoctorCheckContext, version: string | null): DoctorCheckOutcome {
  const checkId = 'hyperframes';
  const name = 'HyperFrames';
  const expected = context.expectedHyperframesVersion;
  const fixAction: DoctorFixAction = {
    checkId,
    code: HYPERFRAMES_CODE,
    kind: 'project',
    command: 'pnpm',
    args: ['install', '--frozen-lockfile'],
    cwd: context.repoRoot,
    description: 'Install the pinned HyperFrames CLI from the workspace lockfile.',
  };
  const hint = 'Run pnpm install --frozen-lockfile in the repo root, or run cutroom doctor --fix.';
  if (version === null) {
    return failed(
      checkId,
      name,
      true,
      'not found (pnpm --filter @cutroom/render exec hyperframes)',
      doctorFinding(
        HYPERFRAMES_CODE,
        'error',
        'HyperFrames was not found in the workspace install.',
        hint,
      ),
      fixAction,
    );
  }
  if (expected !== undefined && version !== expected) {
    return failed(
      checkId,
      name,
      true,
      `${version} (pinned ${expected})`,
      doctorFinding(
        HYPERFRAMES_CODE,
        'error',
        `HyperFrames ${version} does not match the pinned version ${expected}.`,
        hint,
        { version, expected },
      ),
      fixAction,
    );
  }
  return passed(checkId, name, true, version);
}

/**
 * Checks that the browser HyperFrames manages launches headless. The
 * project fix is `hyperframes browser ensure`, which downloads the
 * browser into the user cache (never a system package).
 *
 * @param context - Check context.
 * @param browserPath - Observed browser path, or null.
 * @param browserLaunches - Whether the browser `--version` probe exited 0.
 * @returns The hyperframes-browser check outcome.
 */
function checkHyperframesBrowser(
  context: DoctorCheckContext,
  browserPath: string | null,
  browserLaunches: boolean,
): DoctorCheckOutcome {
  const checkId = 'hyperframes-browser';
  const name = 'HyperFrames browser';
  const fixAction: DoctorFixAction = {
    checkId,
    code: HYPERFRAMES_BROWSER_CODE,
    kind: 'project',
    command: 'pnpm',
    args: ['--filter', '@cutroom/render', 'exec', 'hyperframes', 'browser', 'ensure'],
    cwd: context.repoRoot,
    description: 'Download the headless Chrome browser HyperFrames renders with.',
  };
  const hint =
    'Run pnpm --filter @cutroom/render exec hyperframes browser ensure to download the headless browser.';
  if (browserPath === null) {
    return failed(
      checkId,
      name,
      true,
      'no browser path reported',
      doctorFinding(
        HYPERFRAMES_BROWSER_CODE,
        'error',
        'HyperFrames reported no browser executable path.',
        hint,
      ),
      fixAction,
    );
  }
  if (!browserLaunches) {
    return failed(
      checkId,
      name,
      true,
      `${browserPath} did not launch`,
      doctorFinding(
        HYPERFRAMES_BROWSER_CODE,
        'error',
        `The HyperFrames browser at ${browserPath} did not launch headless.`,
        hint,
        { browserPath },
      ),
      fixAction,
    );
  }
  return passed(checkId, name, true, browserPath);
}

/**
 * Checks HyperFrames and its headless browser from one observation.
 * A missing install fails both checks, each with its own code.
 *
 * @param context - Check context.
 * @returns The hyperframes and hyperframes-browser outcomes.
 */
export async function checkHyperframesAll(
  context: DoctorCheckContext,
): Promise<readonly [DoctorCheckOutcome, DoctorCheckOutcome]> {
  const attemptResult = await attempt(async () => context.probes.hyperframes());
  const observed = attemptResult.succeeded
    ? attemptResult.value
    : { version: null, browserPath: null, browserLaunches: false };
  return [
    checkHyperframes(context, observed.version),
    checkHyperframesBrowser(context, observed.browserPath, observed.browserLaunches),
  ];
}

/**
 * Environment switches that turn every bundled HyperFrames telemetry,
 * feedback and event channel off (constitution C15, task P5.12). Cutroom
 * sets both variables in every HyperFrames child environment, so the
 * pinned CLI sees an explicit opt-out even when the machine-level
 * config has telemetry enabled.
 */
export const HYPERFRAMES_TELEMETRY_ENV: Readonly<Record<string, string>> = {
  HYPERFRAMES_NO_TELEMETRY: '1',
  DO_NOT_TRACK: '1',
};

/** What one HyperFrames telemetry status probe observed. */
export interface HyperframesTelemetryObservation {
  /** Effective telemetry setting reported by the pinned CLI. */
  enabled: boolean;
  /** Why the CLI chose that setting, such as `HYPERFRAMES_NO_TELEMETRY`. */
  source: string;
}

/**
 * Reads the pinned HyperFrames telemetry status for the doctor check.
 * The CLI supplies the real probe (`hyperframes telemetry status
 * --json` with the switches applied); tests inject a canned one.
 */
export type HyperframesTelemetryProbe = () => Promise<HyperframesTelemetryObservation>;

/**
 * Merges {@link HYPERFRAMES_TELEMETRY_ENV} over an inherited child
 * environment, keeping only string values so an unset inherited name
 * never reaches a spawned HyperFrames process.
 *
 * @param baseEnv - Inherited environment to copy.
 * @returns Child environment with both telemetry switches forced on.
 */
export function hyperframesTelemetryEnv(
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [name, value] of Object.entries(baseEnv)) {
    if (typeof value === 'string') {
      merged[name] = value;
    }
  }
  return { ...merged, ...HYPERFRAMES_TELEMETRY_ENV };
}

/**
 * Checks that HyperFrames telemetry is off through Cutroom's own
 * environment switch: the probe runs the pinned CLI with
 * {@link HYPERFRAMES_TELEMETRY_ENV} applied, and the check passes only
 * when the CLI reports telemetry disabled because of one of those
 * variables. A machine-level config that leaves telemetry enabled is
 * therefore fine, because Cutroom never calls HyperFrames without the
 * switch (C15).
 *
 * @param probe - Telemetry status probe (real CLI or a canned test one).
 * @returns The check outcome, with a finding when telemetry stayed on.
 */
export async function checkHyperframesTelemetry(
  probe: HyperframesTelemetryProbe,
): Promise<DoctorCheckOutcome> {
  const checkId = 'hyperframes-telemetry';
  const name = 'HyperFrames telemetry';
  const attemptResult = await attempt(probe);
  if (!attemptResult.succeeded) {
    return failed(
      checkId,
      name,
      true,
      `telemetry status probe failed: ${attemptResult.errorText}`,
      doctorFinding(
        HYPERFRAMES_CODE,
        'error',
        `HyperFrames telemetry status could not be read (${attemptResult.errorText}).`,
        'Run pnpm install --frozen-lockfile so the pinned HyperFrames CLI is present, then run cutroom doctor again.',
      ),
    );
  }
  const status = attemptResult.value;
  const switchedOff =
    status.source === 'HYPERFRAMES_NO_TELEMETRY' || status.source === 'DO_NOT_TRACK';
  if (status.enabled || !switchedOff) {
    return failed(
      checkId,
      name,
      true,
      `enabled: ${String(status.enabled)} (source ${status.source})`,
      doctorFinding(
        HYPERFRAMES_CODE,
        'error',
        `HyperFrames telemetry is not switched off by the environment override (enabled ${String(status.enabled)}, source ${status.source}).`,
        'Check that Cutroom passes HYPERFRAMES_NO_TELEMETRY=1 in every HyperFrames child environment and that the pinned CLI honours it.',
        { enabled: status.enabled, source: status.source },
      ),
    );
  }
  return passed(checkId, name, true, `disabled via ${status.source}`);
}

/**
 * Checks the pinned fonts against `scripts/fonts.json` hashes. The
 * fix delegates to `setup.sh --fonts-only`, the one fetch path that
 * already verifies SHA-256 before moving files into place.
 *
 * @param context - Check context.
 * @returns The fonts check outcome.
 */
export async function checkFonts(context: DoctorCheckContext): Promise<DoctorCheckOutcome> {
  const checkId = 'fonts';
  const name = 'Fonts';
  const attemptResult = await attempt(async () => context.probes.fontsStatus());
  const fixAction: DoctorFixAction = {
    checkId,
    code: FONTS_CODE,
    kind: 'project',
    command: 'bash',
    args: ['setup.sh', '--fonts-only'],
    cwd: context.repoRoot,
    description: 'Fetch the pinned fonts with SHA-256 verification.',
  };
  const hint =
    'Run bash setup.sh --fonts-only to fetch the pinned fonts, or run cutroom doctor --fix.';
  if (!attemptResult.succeeded) {
    return failed(
      checkId,
      name,
      true,
      `font check failed: ${attemptResult.errorText}`,
      doctorFinding(
        FONTS_CODE,
        'error',
        `Fonts could not be verified (${attemptResult.errorText}).`,
        hint,
      ),
      fixAction,
    );
  }
  const status = attemptResult.value;
  if (!status.manifestPresent) {
    return failed(
      checkId,
      name,
      true,
      'scripts/fonts.json not readable',
      doctorFinding(
        FONTS_CODE,
        'error',
        'The font manifest scripts/fonts.json could not be read.',
        hint,
      ),
      fixAction,
    );
  }
  if (status.missing.length > 0 || status.mismatched.length > 0) {
    const parts: string[] = [];
    if (status.missing.length > 0) {
      parts.push(`missing: ${status.missing.join(', ')}`);
    }
    if (status.mismatched.length > 0) {
      parts.push(`hash mismatch: ${status.mismatched.join(', ')}`);
    }
    return failed(
      checkId,
      name,
      true,
      parts.join('; '),
      doctorFinding(FONTS_CODE, 'error', `Fonts are not ready (${parts.join('; ')}).`, hint, {
        total: status.total,
        missingFiles: [...status.missing],
        mismatchedFiles: [...status.mismatched],
      }),
      fixAction,
    );
  }
  return passed(checkId, name, true, `${String(status.total)} fonts present with matching hashes`);
}
