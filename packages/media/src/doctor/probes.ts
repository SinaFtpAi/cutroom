import { randomUUID, createHash } from 'node:crypto';
import { mkdir, readFile, readdir, stat, statfs, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { CutwrightError, resolveFontsDir, resolveGpuLockPath } from '@cutwright/core';
import { z } from 'zod';

import { detectMemoryCapKind, run } from '../spawn.js';
import { hyperframesTelemetryEnv } from './checks.js';
import {
  parseDottedVersion,
  parseEncoderList,
  parseHyperframesVersion,
  parseTorchCudaOutput,
} from './parsers.js';
import type { DoctorProbes, FontsProbe } from './types.js';

/**
 * Real doctor probes (task P2.11): subprocess captures through the
 * capped spawn helper of P2.02, filesystem measurements, pinned-font
 * hashing and the name-only OpenRouter key check. Probes never
 * install, sync or download anything (`--no-sync`, `browser path`
 * rather than `browser ensure`); only `--fix` actions mutate.
 */

/** Milliseconds a version-style probe may take before it counts absent. */
const TOOL_PROBE_TIMEOUT_MS = 15_000;
/** Milliseconds the `pnpm exec hyperframes` probe may take. */
const HYPERFRAMES_PROBE_TIMEOUT_MS = 60_000;
/** Milliseconds the uv and torch probes may take (cold starts are slow). */
const PYTHON_PROBE_TIMEOUT_MS = 120_000;

/** Boundary schema for `hyperframes telemetry status --json`. */
const TelemetryStatusSchema = z.looseObject({
  enabled: z.boolean(),
  source: z.string(),
});

/** Boundary schema for `scripts/fonts.json` as read from disk. */
const FontsManifestSchema = z.looseObject({
  targetDir: z.string().min(1),
  files: z.array(
    z.looseObject({
      file: z.string().min(1),
      url: z.string().min(1),
      sha256: z.string().min(1),
    }),
  ),
});

/** One captured command outcome; `null` overall means spawn failed. */
interface CapturedCommand {
  exitCode: number;
  stdout: string;
  stderrTail: readonly string[];
}

/** Options for {@link captureCommand}. */
interface CaptureOptions {
  cwd?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  timeoutMs: number;
}

/**
 * Reads a number or string array out of a finding's `data` record
 * without trusting its shape (the record crossed the spawn boundary).
 *
 * @param data - Finding data from a failed spawn.
 * @param key - Data key to read.
 * @returns The value when it has the expected primitive shape.
 */
function dataNumber(data: Record<string, unknown> | undefined, key: string): number | null {
  const value = data?.[key];
  return typeof value === 'number' ? value : null;
}

/**
 * Runs one probe command through {@link run} and captures its outcome
 * as data: success gives stdout, a `CutwrightError` gives the exit code
 * and stderr tail from its finding data, and anything else is a spawn
 * failure (null). The timeout aborts through the spawn signal, so a
 * hung probe counts as absent instead of hanging doctor.
 *
 * @param command - Executable name or path.
 * @param args - Arguments without the executable.
 * @param options - Working directory, environment and timeout.
 * @returns The captured outcome, or null when the command never ran.
 */
async function captureCommand(
  command: string,
  args: readonly string[],
  options: CaptureOptions,
): Promise<CapturedCommand | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`${command} probe timed out`));
  }, options.timeoutMs);
  try {
    const result = await run(command, args, {
      signal: controller.signal,
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.env !== undefined ? { env: options.env } : {}),
    });
    return { exitCode: result.exitCode ?? 1, stdout: result.stdout, stderrTail: result.stderrTail };
  } catch (error) {
    if (!(error instanceof CutwrightError)) {
      return null;
    }
    const stderrTail = error.finding.data?.stderrTail;
    return {
      exitCode: dataNumber(error.finding.data, 'exitCode') ?? 1,
      stdout: '',
      stderrTail: Array.isArray(stderrTail)
        ? stderrTail.filter((line): line is string => typeof line === 'string')
        : [],
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Captures a `<tool> --version` style probe and parses the dotted
 * version from stdout. A missing binary, a non-zero exit or a timeout
 * all read as absent (null).
 *
 * @param command - Tool executable, for example `node`.
 * @param args - Version arguments, usually `--version`.
 * @param env - Environment merged over `process.env` for the child.
 * @returns The dotted version, or null when the tool did not answer.
 */
async function captureToolVersion(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  const captured = await captureCommand(command, args, {
    env,
    timeoutMs: TOOL_PROBE_TIMEOUT_MS,
  });
  if (captured?.exitCode !== 0) {
    return null;
  }
  return parseDottedVersion(captured.stdout);
}

/**
 * Sums the byte sizes of every regular file under a directory tree
 * (symlinks to files count at their target size). An absent directory
 * and unreadable entries contribute 0, which is the cache probe's
 * contract: a cache that cannot be walked yet is an empty cache.
 *
 * @param directoryPath - Directory tree to sum.
 * @returns Total file bytes under the tree.
 */
export async function computeDirectorySize(directoryPath: string): Promise<number> {
  let entries;
  try {
    entries = await readdir(directoryPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  // Entries walk in parallel: the shared cache holds tens of
  // thousands of blobs, and a serial stat-per-file sum outruns the
  // doctor probe budget on the reference machine. The sum and the
  // skip-unreadable contract are unchanged.
  const entrySizes = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = join(directoryPath, entry.name);
      if (entry.isDirectory()) {
        return computeDirectorySize(entryPath);
      }
      try {
        return (await stat(entryPath)).size;
      } catch {
        // A vanishing or unreadable entry is skipped; the cache sum is
        // a warning gauge, not an inventory.
        return 0;
      }
    }),
  );
  return entrySizes.reduce((totalBytes, entrySize) => totalBytes + entrySize, 0);
}

/**
 * Tests whether a directory can be created and written: creates it
 * recursively, writes one probe file, then removes it. Creating the
 * directory is intentional (not a read-only probe): ensuring the lock
 * directory exists is part of the check, so a passing probe leaves the
 * (now existing) directory in place and removes only its probe file.
 * Any failure (a file in the way, missing permission) reads as not
 * writable.
 *
 * @param directoryPath - Directory the lock files live in.
 * @returns True when a write probe file round-tripped inside it.
 */
export async function probeLockDirWritable(directoryPath: string): Promise<boolean> {
  const probePath = join(
    directoryPath,
    `.doctor-write-check-${String(process.pid)}-${randomUUID()}`,
  );
  try {
    await mkdir(directoryPath, { recursive: true });
    await writeFile(probePath, 'doctor write check\n', { flag: 'wx', encoding: 'utf8' });
    return true;
  } catch {
    return false;
  } finally {
    await unlink(probePath).catch(() => undefined);
  }
}

/**
 * Tests whether `OPENROUTER_API_KEY` is set by name in the given
 * environment or in `<repoRoot>/.env`. The value is only ever tested
 * for non-emptiness and never returned, logged or included in any
 * finding (constitution C7).
 *
 * @param env - Environment to check first.
 * @param repoRoot - Repo root whose `.env` is checked second.
 * @returns True when a non-empty value is present under that name.
 */
export async function probeOpenRouterKeyPresent(
  env: NodeJS.ProcessEnv,
  repoRoot: string,
): Promise<boolean> {
  const fromEnv = env.OPENROUTER_API_KEY;
  if (fromEnv !== undefined && fromEnv.trim().length > 0) {
    return true;
  }
  let envFileText: string;
  try {
    envFileText = await readFile(join(repoRoot, '.env'), 'utf8');
  } catch {
    return false;
  }
  for (const rawLine of envFileText.split('\n')) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) {
      continue;
    }
    const equalsIndex = line.indexOf('=');
    if (equalsIndex === -1) {
      continue;
    }
    const keyName = line.slice(0, equalsIndex).trim();
    const keyValue = line.slice(equalsIndex + 1).trim();
    if (keyName === 'OPENROUTER_API_KEY' && keyValue.length > 0) {
      return true;
    }
  }
  return false;
}

/**
 * Verifies every pinned font in `<repoRoot>/scripts/fonts.json`
 * against the files under its target directory (or the configured
 * fonts folder when `fontsDir` is given, task P14.08): absent files
 * are `missing`, files whose SHA-256 differs are `mismatched`. An
 * unreadable manifest, or a target directory escaping the repo,
 * reports `manifestPresent: false` so the check fails kindly.
 *
 * @param repoRoot - Repo root holding `scripts/fonts.json`.
 * @param fontsDir - Resolved fonts folder override (`CUTWRIGHT_FONTS_DIR`
 *   or the install `assets/fonts`); defaults to the manifest target.
 * @returns Font presence and hash state by file name.
 */
export async function probeFontsStatus(repoRoot: string, fontsDir?: string): Promise<FontsProbe> {
  let manifestText: string;
  try {
    manifestText = await readFile(join(repoRoot, 'scripts', 'fonts.json'), 'utf8');
  } catch {
    return { manifestPresent: false, total: 0, missing: [], mismatched: [] };
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(manifestText) as unknown;
  } catch {
    return { manifestPresent: false, total: 0, missing: [], mismatched: [] };
  }
  const manifest = FontsManifestSchema.safeParse(parsedJson);
  if (!manifest.success) {
    return { manifestPresent: false, total: 0, missing: [], mismatched: [] };
  }
  const { targetDir, files } = manifest.data;
  const targetParts = targetDir.split(/[\\/]/);
  if (targetDir.startsWith('/') || targetParts.includes('..')) {
    return { manifestPresent: false, total: 0, missing: [], mismatched: [] };
  }
  const resolvedFontsDir = fontsDir ?? join(repoRoot, targetDir);
  const missing: string[] = [];
  const mismatched: string[] = [];
  for (const entry of files) {
    const filePath = join(resolvedFontsDir, entry.file);
    let content: Buffer;
    try {
      content = await readFile(filePath);
    } catch {
      missing.push(entry.file);
      continue;
    }
    const actualSha256 = createHash('sha256').update(content).digest('hex');
    if (actualSha256 !== entry.sha256) {
      mismatched.push(entry.file);
    }
  }
  return { manifestPresent: true, total: files.length, missing, mismatched };
}

/**
 * Python one-liner printing the torch probe JSON. `--no-sync` on the
 * uv side guarantees doctor never creates or downloads an environment
 * while merely checking.
 */
const TORCH_PROBE_SCRIPT =
  'import json, torch; ' +
  'print(json.dumps({"torchVersion": torch.__version__, ' +
  '"cudaAvailable": bool(torch.cuda.is_available()), ' +
  '"cudaVersion": torch.version.cuda}))';

/**
 * Builds the real probe set for one repo root and environment. Every
 * probe is a narrow capture: version lines, encoder lists, directory
 * sums and hashes, so a missing tool reads as an observation of
 * absence rather than an exception.
 *
 * @param options - Repo root and base environment for the children.
 * @returns The real {@link DoctorProbes} implementation.
 */
export function createRealDoctorProbes(options: {
  repoRoot: string;
  env: NodeJS.ProcessEnv;
}): DoctorProbes {
  const { repoRoot } = options;
  const env: NodeJS.ProcessEnv = { ...process.env, ...options.env };
  // Every HyperFrames child carries the telemetry switches (C15), so
  // the doctor's telemetry probe checks the same environment Cutwright
  // uses everywhere else.
  const hyperframesEnv = hyperframesTelemetryEnv(env);
  const hyperframesArgs = (extra: readonly string[]): readonly string[] => [
    '--filter',
    '@cutwright/render',
    'exec',
    'hyperframes',
    ...extra,
  ];
  return {
    nodeVersion: async () => captureToolVersion('node', ['--version'], env),
    pnpmVersion: async () => captureToolVersion('pnpm', ['--version'], env),
    uvVersion: async () => captureToolVersion('uv', ['--version'], env),
    uvSyncCheck: async () => {
      const captured = await captureCommand('uv', ['sync', '--check', '--all-packages'], {
        cwd: join(repoRoot, 'py'),
        env,
        timeoutMs: PYTHON_PROBE_TIMEOUT_MS,
      });
      return captured !== null && captured.exitCode === 0;
    },
    ffmpeg: async () => {
      const versionCaptured = await captureCommand('ffmpeg', ['-version'], {
        env,
        timeoutMs: TOOL_PROBE_TIMEOUT_MS,
      });
      if (versionCaptured?.exitCode !== 0) {
        return { versionToken: null, encoders: null };
      }
      const firstLine = versionCaptured.stdout.split('\n')[0] ?? '';
      const versionToken = firstLine.trim().split(/\s+/)[2] ?? null;
      const encodersCaptured = await captureCommand('ffmpeg', ['-hide_banner', '-encoders'], {
        env,
        timeoutMs: TOOL_PROBE_TIMEOUT_MS,
      });
      return {
        versionToken,
        encoders:
          encodersCaptured?.exitCode !== 0 ? null : parseEncoderList(encodersCaptured.stdout),
      };
    },
    hyperframes: async () => {
      const versionCaptured = await captureCommand('pnpm', hyperframesArgs(['--version']), {
        cwd: repoRoot,
        env: hyperframesEnv,
        timeoutMs: HYPERFRAMES_PROBE_TIMEOUT_MS,
      });
      if (versionCaptured?.exitCode !== 0) {
        return { version: null, browserPath: null, browserLaunches: false };
      }
      const version = parseHyperframesVersion(versionCaptured.stdout);
      const pathCaptured = await captureCommand('pnpm', hyperframesArgs(['browser', 'path']), {
        cwd: repoRoot,
        env: hyperframesEnv,
        timeoutMs: HYPERFRAMES_PROBE_TIMEOUT_MS,
      });
      const browserPath =
        pathCaptured !== null && pathCaptured.exitCode === 0
          ? (pathCaptured.stdout
              .split('\n')
              .map((line) => line.trim())
              .find((line) => line.length > 0) ?? null)
          : null;
      if (browserPath === null) {
        return { version, browserPath: null, browserLaunches: false };
      }
      const launchCaptured = await captureCommand(browserPath, ['--version'], {
        env: hyperframesEnv,
        timeoutMs: TOOL_PROBE_TIMEOUT_MS,
      });
      return {
        version,
        browserPath,
        browserLaunches: launchCaptured !== null && launchCaptured.exitCode === 0,
      };
    },
    hyperframesTelemetry: async () => {
      const captured = await captureCommand(
        'pnpm',
        hyperframesArgs(['telemetry', 'status', '--json']),
        { cwd: repoRoot, env: hyperframesEnv, timeoutMs: HYPERFRAMES_PROBE_TIMEOUT_MS },
      );
      if (captured === null) {
        throw new Error('the HyperFrames telemetry status probe could not start pnpm');
      }
      if (captured.exitCode !== 0) {
        const lastLine = [...captured.stderrTail].reverse().find((line) => line.trim() !== '');
        throw new Error(
          `hyperframes telemetry status exited with code ${String(captured.exitCode)}` +
            (lastLine === undefined ? '' : `: ${lastLine.trim()}`),
        );
      }
      const jsonStart = captured.stdout.indexOf('{');
      const jsonEnd = captured.stdout.lastIndexOf('}');
      let document: unknown;
      try {
        document =
          jsonStart === -1 || jsonEnd <= jsonStart
            ? null
            : (JSON.parse(captured.stdout.slice(jsonStart, jsonEnd + 1)) as unknown);
      } catch {
        document = null;
      }
      const parsed = TelemetryStatusSchema.safeParse(document);
      if (!parsed.success) {
        throw new Error('hyperframes telemetry status returned unexpected JSON');
      }
      return { enabled: parsed.data.enabled, source: parsed.data.source };
    },
    nvidiaDriverVersion: async () =>
      captureToolVersion(
        'nvidia-smi',
        ['--query-gpu=driver_version', '--format=csv,noheader,nounits'],
        env,
      ),
    torchCuda: async () => {
      const captured = await captureCommand(
        'uv',
        [
          'run',
          '--project',
          join(repoRoot, 'py', 'tools', 'mattehq'),
          '--extra',
          'ml',
          '--no-sync',
          'python',
          '-c',
          TORCH_PROBE_SCRIPT,
        ],
        { cwd: repoRoot, env, timeoutMs: PYTHON_PROBE_TIMEOUT_MS },
      );
      if (captured === null) {
        return { status: 'probe-failed', detail: 'the torch probe could not start uv' };
      }
      if (captured.exitCode !== 0) {
        const stderrText = captured.stderrTail.join('\n');
        if (/(ModuleNotFoundError|No module named '\s*torch\s*')/.test(stderrText)) {
          return { status: 'torch-missing' };
        }
        const lastLine = [...captured.stderrTail].reverse().find((line) => line.trim().length > 0);
        return {
          status: 'probe-failed',
          ...(lastLine === undefined ? {} : { detail: lastLine.trim() }),
        };
      }
      return parseTorchCudaOutput(captured.stdout);
    },
    memoryCapKind: async () => detectMemoryCapKind(),
    diskFreeBytes: async () => {
      try {
        const stats = await statfs(repoRoot);
        return stats.bavail * stats.bsize;
      } catch {
        return null;
      }
    },
    cacheSizeBytes: async () => {
      try {
        return await computeDirectorySize(join(homedir(), '.cache', 'cutwright'));
      } catch {
        return null;
      }
    },
    // Ensures both lock directories exist (see probeLockDirWritable)
    // and probes writability; creating them here is intentional.
    lockDirWritable: async () => {
      const heavyDirectory = join(homedir(), '.cache', 'cutwright');
      // The GPU lock directory follows the same CUTWRIGHT_GPU_LOCK_PATH
      // config as the locks themselves (task P14.08), so doctor probes
      // the folder the runs will actually contend on.
      const gpuDirectory = dirname(resolveGpuLockPath(env));
      const heavyWritable = await probeLockDirWritable(heavyDirectory);
      const gpuWritable = await probeLockDirWritable(gpuDirectory);
      return heavyWritable && gpuWritable;
    },
    openRouterKeyPresent: async () => probeOpenRouterKeyPresent(options.env, repoRoot),
    fontsStatus: async () => probeFontsStatus(repoRoot, resolveFontsDir(repoRoot, env)),
  };
}
