import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * Contract test for task P0.04 (`setup.sh` v1).
 *
 * Runs `bash setup.sh --check-only --json` in a temporary HOME and asserts
 * that stdout is a single clean JSON object listing every system tool with
 * `ok`, `version`, `minimum` and `installHint`, that required tools meet
 * their minimums on the reference machine, and that a second run is
 * identical (idempotent, creates nothing in HOME).
 */

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const setupScript = join(repoRoot, 'setup.sh');
const versionsFile = join(repoRoot, 'scripts', 'versions.json');

/** Every tool `setup.sh --check-only --json` must list, in summary order. */
const expectedTools = [
  'node',
  'pnpm',
  'uv',
  'python3.12',
  'ffmpeg',
  'libx264',
  'libvpx-vp9',
  'aac',
  'prores_ks',
  'nvidia-smi',
  'cuda',
] as const;

/** Tools whose absence must make the summary (and exit code) fail. */
const requiredTools = [
  'node',
  'pnpm',
  'uv',
  'python3.12',
  'ffmpeg',
  'libx264',
  'libvpx-vp9',
  'aac',
  'prores_ks',
] as const;

interface ToolEntry {
  ok: boolean;
  version: string | null;
  minimum: string | null;
  installHint: string;
  required: boolean;
}

interface SetupSummary {
  ok: boolean;
  tools: Record<string, ToolEntry>;
}

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Narrow an unknown JSON value to a plain record, throwing a readable
 * assertion error otherwise.
 *
 * @param value - The value to check.
 * @param label - Human-readable name used in the failure message.
 * @returns The value as a record.
 */
function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object, got: ${JSON.stringify(value)}`);
  }
  return value as Record<string, unknown>;
}

/**
 * Parse and structurally validate one tool entry from the JSON summary.
 *
 * @param value - The raw entry value.
 * @param toolName - Tool name used in failure messages.
 * @returns The entry with checked field types.
 */
function parseToolEntry(value: unknown, toolName: string): ToolEntry {
  const entry = asRecord(value, `tools.${toolName}`);
  const { ok, version, minimum, installHint, required } = entry;
  if (typeof ok !== 'boolean') {
    throw new Error(`tools.${toolName}.ok must be a boolean, got: ${JSON.stringify(ok)}`);
  }
  if (version !== null && typeof version !== 'string') {
    throw new Error(`tools.${toolName}.version must be a string or null`);
  }
  if (minimum !== null && typeof minimum !== 'string') {
    throw new Error(`tools.${toolName}.minimum must be a string or null`);
  }
  if (typeof installHint !== 'string' || installHint.length === 0) {
    throw new Error(`tools.${toolName}.installHint must be a non-empty string`);
  }
  if (typeof required !== 'boolean') {
    throw new Error(`tools.${toolName}.required must be a boolean`);
  }
  const parsed: ToolEntry = { ok, version, minimum, installHint, required };
  return parsed;
}

/**
 * Parse the full `--check-only --json` stdout. Stdout must be exactly one
 * JSON object: any extra log line on stdout makes JSON.parse fail here.
 *
 * @param stdout - Raw stdout of the setup script.
 * @returns The validated summary.
 */
function parseSummary(stdout: string): SetupSummary {
  const parsed: unknown = JSON.parse(stdout);
  const summary = asRecord(parsed, 'summary');
  const { ok, tools } = summary;
  if (typeof ok !== 'boolean') {
    throw new Error(`summary.ok must be a boolean, got: ${JSON.stringify(ok)}`);
  }
  const toolsRecord = asRecord(tools, 'summary.tools');
  const entries: Record<string, ToolEntry> = {};
  for (const [toolName, toolValue] of Object.entries(toolsRecord)) {
    entries[toolName] = parseToolEntry(toolValue, toolName);
  }
  return { ok, tools: entries };
}

/**
 * Run `bash setup.sh --check-only --json` with HOME pointed at a temp dir.
 * PATH is inherited unchanged so the real toolchain is measured, unless
 * `pathEnv` overrides it (used by the restricted-PATH test below).
 *
 * @param homeDir - Temporary HOME directory.
 * @param pathEnv - Optional PATH override for the child process.
 * @returns Exit status and captured stdout/stderr.
 */
function runCheckOnly(homeDir: string, pathEnv?: string): RunResult {
  const result = spawnSync('bash', [setupScript, '--check-only', '--json'], {
    cwd: repoRoot,
    env: {
      ...process.env,
      HOME: homeDir,
      ...(pathEnv === undefined ? {} : { PATH: pathEnv }),
    },
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/**
 * Create a temporary HOME directory and remove it when `run` returns.
 *
 * @param run - Callback receiving the temp HOME path.
 */
function withTempHome(run: (homeDir: string) => void): void {
  const homeDir = mkdtempSync(join(tmpdir(), 'cutwright-setup-home-'));
  try {
    run(homeDir);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
}

describe('setup.sh --check-only --json', () => {
  it('lists every tool and exits 0 when required tools meet their minimums', () => {
    withTempHome((homeDir) => {
      const run = runCheckOnly(homeDir);
      expect(run.status, `stderr: ${run.stderr}`).toBe(0);

      const summary = parseSummary(run.stdout);
      expect(Object.keys(summary.tools).sort()).toEqual([...expectedTools].sort());

      for (const toolName of expectedTools) {
        const entry = summary.tools[toolName];
        expect(entry, `missing tool entry: ${toolName}`).toBeDefined();
        if (entry === undefined) {
          throw new Error(`missing tool entry: ${toolName}`);
        }
        expect(entry.version, `${toolName} should report a version when present`).not.toBeNull();
        expect(entry.minimum, `${toolName} should declare a minimum`).not.toBeNull();
      }

      expect(summary.ok).toBe(true);
      for (const toolName of requiredTools) {
        const entry = summary.tools[toolName];
        if (entry === undefined) {
          throw new Error(`missing tool entry: ${toolName}`);
        }
        expect(entry.required, `${toolName} must be required`).toBe(true);
        expect(
          entry.ok,
          `${toolName} (${String(entry.version)}) must meet minimum ${String(entry.minimum)}`,
        ).toBe(true);
      }
      // GPU tools are optional with a CPU fallback (constitution C9).
      expect(summary.tools['nvidia-smi']?.required).toBe(false);
      expect(summary.tools.cuda?.required).toBe(false);
    });
  });

  it('is idempotent: a second run emits identical JSON and creates nothing', () => {
    withTempHome((homeDir) => {
      const firstRun = runCheckOnly(homeDir);
      const homeAfterFirst = readdirSync(homeDir).sort();
      const secondRun = runCheckOnly(homeDir);
      const homeAfterSecond = readdirSync(homeDir).sort();

      expect(firstRun.status).toBe(0);
      expect(secondRun.status).toBe(0);
      expect(secondRun.stdout).toBe(firstRun.stdout);
      expect(homeAfterFirst).toEqual([]);
      expect(homeAfterSecond).toEqual(homeAfterFirst);
    });
  });

  it('reports the minimums and install hints recorded in scripts/versions.json', () => {
    const versionsRaw: unknown = JSON.parse(readFileSync(versionsFile, 'utf8'));
    const versions = asRecord(versionsRaw, 'versions.json');
    const recordedTools = asRecord(versions.tools, 'versions.json tools');

    withTempHome((homeDir) => {
      const summary = parseSummary(runCheckOnly(homeDir).stdout);
      for (const toolName of expectedTools) {
        const recorded = asRecord(recordedTools[toolName], `versions.json tools.${toolName}`);
        const entry = summary.tools[toolName];
        if (entry === undefined) {
          throw new Error(`missing tool entry: ${toolName}`);
        }
        expect(entry.minimum, `${toolName} minimum must come from versions.json`).toBe(
          recorded.minimum,
        );
        expect(entry.installHint, `${toolName} installHint must come from versions.json`).toBe(
          recorded.installHint,
        );
        expect(entry.required, `${toolName} required must come from versions.json`).toBe(
          recorded.required,
        );
      }

      // ffmpeg floor from the P0 plan: never below 6.1.
      const ffmpegRecorded = asRecord(recordedTools.ffmpeg, 'versions.json tools.ffmpeg');
      const ffmpegMinimum = ffmpegRecorded.minimum;
      if (typeof ffmpegMinimum !== 'string') {
        throw new Error('versions.json tools.ffmpeg.minimum must be a string');
      }
      const [majorText, minorText] = ffmpegMinimum.split('.');
      const major = Number(majorText);
      const minor = Number(minorText);
      expect(major > 6 || (major === 6 && minor >= 1)).toBe(true);
    });
  });

  it('reports missing required tools under a restricted PATH', () => {
    withTempHome((homeDir) => {
      const run = runCheckOnly(homeDir, '/usr/bin:/bin');
      expect(run.status, `stderr: ${run.stderr}`).toBe(1);

      const summary = parseSummary(run.stdout);
      expect(summary.ok).toBe(false);

      // node, pnpm, uv and python3.12 are user-local installs on the
      // reference machine, so none of them is found under /usr/bin:/bin.
      // ffmpeg from the apt package may still be found there, so it is not
      // asserted missing.
      const missingRequired = ['node', 'pnpm', 'uv', 'python3.12'] as const;
      for (const toolName of missingRequired) {
        const entry = summary.tools[toolName];
        if (entry === undefined) {
          throw new Error(`missing tool entry: ${toolName}`);
        }
        expect(entry.required, `${toolName} must be required`).toBe(true);
        expect(entry.ok, `${toolName} must not be ok when absent`).toBe(false);
        expect(entry.version, `${toolName} must report version: null when absent`).toBeNull();
        expect(
          entry.installHint.trim().length,
          `${toolName} must report an install hint`,
        ).toBeGreaterThan(0);
      }
    });
  });
});
