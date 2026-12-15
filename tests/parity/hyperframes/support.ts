import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CutroomError, FileLocks } from '../../../packages/core/src/index.js';
import {
  hyperframesTelemetryEnv,
  run as runCappedProcess,
} from '../../../packages/media/src/index.js';
import type { SpawnResult } from '../../../packages/media/src/index.js';

/**
 * Shared support for the P5.12 HyperFrames parity suite: guarded
 * process launches (heavy lock plus memory cap), Cutroom CLI and
 * generated-page helpers, workspace fixtures, still measurement and
 * golden comparison. Every browser or media launch flows through
 * {@link withHeavyProcessGuards} so parity tests obey constitution C9
 * like every other heavy test.
 */

/** Repository root, three folders above this test folder. */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/** This suite's folder under `tests/parity/hyperframes`. */
export const PARITY_DIR = dirname(fileURLToPath(import.meta.url));

/** Committed small fixture blocks and projects. */
export const FIXTURES_DIR = join(PARITY_DIR, 'fixtures');

/** Committed golden stills for parity rows that compare a golden. */
export const GOLDEN_DIR = join(PARITY_DIR, 'golden');

/** Pinned HyperFrames CLI entry point inside the workspace install. */
export const HYPERFRAMES_BIN = join(
  REPO_ROOT,
  'packages',
  'render',
  'node_modules',
  'hyperframes',
  'bin',
  'hyperframes.mjs',
);

/** Browser path golden PSNR floor from plan/testing.md section 3. */
export const MIN_GOLDEN_PSNR_DB = 45;

/** Maximum committed golden still size from plan/testing.md section 3. */
export const MAX_GOLDEN_BYTES = 200_000;

/** Options for one guarded child process launch. */
export interface GuardedRunRequest {
  /** Working directory for the child; defaults to the repository root. */
  cwd?: string | undefined;
  /** Memory cap in megabytes for the capped runner (default 4096). */
  memoryMb?: number | undefined;
  /** Milliseconds before the child is aborted (default: none). */
  timeoutMs?: number | undefined;
  /** Environment for the child (replaces the inherited one when given). */
  env?: NodeJS.ProcessEnv | undefined;
}

/** Runs one child process under the heavy lock through the capped runner. */
export type GuardedRun = (
  command: string,
  args: readonly string[],
  request?: GuardedRunRequest,
) => Promise<SpawnResult>;

/**
 * Runs one test body while holding the machine-wide heavy lock, with
 * every child launched through the media package's memory-capped
 * runner. Mirrors the graphics test guard so the parity suite can
 * never bypass the machine limits in constitution C9.
 *
 * @param body - Test body receiving the guarded runner.
 * @returns Whatever the body returns.
 */
export async function withHeavyProcessGuards<T>(
  body: (runGuarded: GuardedRun) => Promise<T>,
): Promise<T> {
  const locks = new FileLocks();
  const handle = await locks.acquireHeavy(new AbortController().signal);
  const runGuarded: GuardedRun = async (command, args, request = {}) => {
    const controller = new AbortController();
    const timer =
      request.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            controller.abort();
          }, request.timeoutMs);
    try {
      return await runCappedProcess(command, args, {
        memoryMb: request.memoryMb ?? 4096,
        signal: controller.signal,
        ...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
        ...(request.env !== undefined ? { env: request.env } : {}),
      });
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  };
  try {
    return await body(runGuarded);
  } finally {
    await handle.release();
  }
}

/** Runs one test body in a fresh temporary folder and removes it afterwards. */
export async function withTempDir(
  body: (directory: string) => Promise<void> | void,
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'cutroom-parity-'));
  try {
    await body(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Child environment that keeps every HyperFrames call offline and telemetry-free. */
export function hyperframesOfflineEnv(
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [name, value] of Object.entries(baseEnv)) {
    if (typeof value === 'string') {
      merged[name] = value;
    }
  }
  merged.PRODUCER_DISABLE_GPU = '1';
  merged.HYPERFRAMES_NO_UPDATE_CHECK = '1';
  // Reuse Cutroom's own telemetry helper so the suite exercises the
  // same switches every product spawn uses (constitution C15).
  return hyperframesTelemetryEnv(merged);
}

/** Outcome of one raw HyperFrames CLI invocation, including failures. */
export interface HyperframesRun {
  /** Exit status (non-zero on failure). */
  status: number;
  /** Captured stdout text. */
  stdout: string;
  /** Captured stderr text, tail-bounded. */
  stderr: string;
}

/**
 * Runs the pinned HyperFrames CLI through the guarded capped runner
 * and returns its outcome as data, so a test can assert on expected
 * failures (`--strict`, check findings) without throwing away output.
 *
 * @param runGuarded - Guarded runner from {@link withHeavyProcessGuards}.
 * @param args - Arguments after the HyperFrames CLI entry point.
 * @param timeoutMs - Wall-clock bound in milliseconds.
 * @returns Status and captured output.
 */
export async function runHyperframes(
  runGuarded: GuardedRun,
  args: readonly string[],
  timeoutMs = 300_000,
): Promise<HyperframesRun> {
  try {
    const result = await runGuarded(process.execPath, [HYPERFRAMES_BIN, ...args], {
      cwd: REPO_ROOT,
      env: hyperframesOfflineEnv(),
      timeoutMs,
      memoryMb: 4096,
    });
    return {
      status: result.exitCode ?? 0,
      stdout: result.stdout,
      stderr: result.stderrTail.join('\n'),
    };
  } catch (error) {
    if (error instanceof CutroomError) {
      const exitCode = error.finding.data?.exitCode;
      const stderrTail = error.finding.data?.stderrTail;
      return {
        status: typeof exitCode === 'number' ? exitCode : 1,
        stdout: '',
        stderr: Array.isArray(stderrTail)
          ? stderrTail.filter((line): line is string => typeof line === 'string').join('\n')
          : error.message,
      };
    }
    throw error;
  }
}

/** Captured result of one in-process Cutroom CLI run. */
export interface CliRun {
  /** CLI exit code. */
  exitCode: number;
  /** Captured stdout text. */
  stdout: string;
  /** Captured stderr text. */
  stderr: string;
}

/**
 * Runs the Cutroom CLI in process against a fixture workspace folder,
 * capturing stdout and stderr exactly as a terminal would.
 *
 * @param args - Arguments after `cutroom`.
 * @param cwd - Working directory (the fixture workspace).
 * @param env - Environment for the CLI command (defaults to the test process).
 * @returns Exit code and captured streams.
 */
export async function runCutroomCli(
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CliRun> {
  const { runCli } = await import('../../../packages/cli/src/index.js');
  let stdout = '';
  let stderr = '';
  const exitCode = await runCli(args, {
    writeOut: (text: string): void => {
      stdout += text;
    },
    writeErr: (text: string): void => {
      stderr += text;
    },
    cwd,
    env,
    isTTY: false,
    repoRoot: REPO_ROOT,
  });
  return { exitCode, stdout, stderr };
}

/**
 * Writes a minimal `cutroom.workspace.yaml` into a fixture workspace
 * folder, so the Cutroom CLI discovers its `blocks` folder.
 *
 * @param workspaceDir - Workspace folder to initialise.
 */
export function writeParityWorkspace(workspaceDir: string): void {
  mkdirSync(join(workspaceDir, 'blocks'), { recursive: true });
  writeFileSync(
    join(workspaceDir, 'cutroom.workspace.yaml'),
    [
      'version: 1',
      'name: parity-fixture',
      'creators: [parity]',
      'paths:',
      '  presets: presets',
      '  blocks: blocks',
      '',
    ].join('\n'),
    'utf8',
  );
}

/**
 * Copies one committed fixture block into a workspace `blocks` folder.
 *
 * @param workspaceDir - Workspace folder holding `blocks/`.
 * @param blockName - Block name such as `parity/golden-card`.
 * @returns The destination block folder.
 */
export function installFixtureBlock(workspaceDir: string, blockName: string): string {
  const source = join(FIXTURES_DIR, 'blocks', ...blockName.split('/'));
  const destination = join(workspaceDir, 'blocks', ...blockName.split('/'));
  mkdirSync(dirname(destination), { recursive: true });
  cpSync(source, destination, { recursive: true });
  return destination;
}

/**
 * Installs several fixture blocks into one fresh workspace and returns
 * its folder, for tests that run Cutroom commands over them.
 *
 * @param workspaceDir - Workspace folder to prepare.
 * @param blockNames - Fixture block names to copy in.
 * @returns The installed block folders keyed by block name.
 */
export function prepareWorkspaceBlocks(
  workspaceDir: string,
  blockNames: readonly string[],
): Map<string, string> {
  writeParityWorkspace(workspaceDir);
  const installed = new Map<string, string>();
  for (const blockName of blockNames) {
    installed.set(blockName, installFixtureBlock(workspaceDir, blockName));
  }
  return installed;
}

/**
 * Parses one JSON envelope printed by a Cutroom `--json` command,
 * failing the test when stdout is not a JSON object.
 *
 * @param stdout - Captured stdout text.
 * @returns The parsed envelope as a record.
 */
export function parseEnvelope(stdout: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(stdout);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`expected a JSON envelope, got: ${stdout.slice(0, 200)}`);
  }
  return parsed as Record<string, unknown>;
}

/**
 * Builds the graphics runtime bundle when this checkout has not built
 * it yet, because generated layer pages import `runtime.js`.
 */
export function ensureRuntimeBuilt(): void {
  const runtimeFile = join(REPO_ROOT, 'packages/graphics/runtime/dist/index.js');
  if (existsSync(runtimeFile)) {
    return;
  }
  const result = spawnSync('pnpm', ['--filter', '@cutroom/graphics', 'run', 'build:runtime'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (result.status !== 0) {
    throw new Error(`could not build the graphics runtime:\n${result.stdout}\n${result.stderr}`);
  }
}

/**
 * Runs one guarded ffmpeg command to create deterministic synthetic
 * media for parity fixtures (a colour video clip or a tone WAV).
 *
 * @param runGuarded - Guarded runner from {@link withHeavyProcessGuards}.
 * @param args - ffmpeg arguments after the executable.
 */
export async function runFfmpeg(runGuarded: GuardedRun, args: readonly string[]): Promise<void> {
  await runGuarded('ffmpeg', args, {
    cwd: REPO_ROOT,
    timeoutMs: 60_000,
    memoryMb: 1024,
  });
}

/**
 * Creates a small deterministic MP4 clip whose frames are one solid colour.
 *
 * @param runGuarded - Guarded runner.
 * @param outputPath - Destination MP4 path.
 * @param color - ffmpeg colour token such as `0x30c060`.
 * @param seconds - Clip duration in seconds.
 */
export async function createColorVideo(
  runGuarded: GuardedRun,
  outputPath: string,
  color = '0x30c060',
  seconds = 1,
): Promise<void> {
  await runFfmpeg(runGuarded, [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `color=c=${color}:size=160x90:rate=30:duration=${String(seconds)}`,
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-an',
    outputPath,
  ]);
}

/**
 * Creates a small deterministic 440 Hz WAV file used by the audio fixture.
 *
 * @param runGuarded - Guarded runner.
 * @param outputPath - Destination WAV path.
 * @param seconds - Clip duration in seconds.
 */
export async function createToneWav(
  runGuarded: GuardedRun,
  outputPath: string,
  seconds = 1,
): Promise<void> {
  await runFfmpeg(runGuarded, [
    '-nostdin',
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=440:sample_rate=48000:duration=${String(seconds)}`,
    '-c:a',
    'pcm_s16le',
    outputPath,
  ]);
}

/**
 * Copies the pinned HyperFrames-bundled GSAP file into a block folder,
 * so the GSAP runtime fixture runs offline without vendoring a
 * third-party library into this repository.
 *
 * @param blockDirectory - Fixture block folder in the temp workspace.
 * @returns The copied vendor script path.
 */
export function copyBundledGsap(blockDirectory: string): string {
  const source = join(
    REPO_ROOT,
    'packages/render/node_modules/hyperframes/dist/vendor/npm/gsap@3.15.0/dist/gsap.min.js',
  );
  const destination = join(blockDirectory, 'assets/vendor/gsap.min.js');
  mkdirSync(dirname(destination), { recursive: true });
  cpSync(source, destination);
  return destination;
}

/**
 * Copies one pinned offline runtime library from the committed vendor
 * fixture folder into a block's `assets/vendor/` folder. The files are
 * stored with a `.txt` suffix so formatting and lint gates never touch
 * minified third-party code; see `fixtures/vendor/README.md` for the
 * pinned versions, upstream URLs and licences.
 *
 * @param blockDirectory - Fixture block folder in the temp workspace.
 * @param fileName - Runtime file name, for example `lottie_light.min.js`.
 * @returns The copied vendor script path.
 */
export function copyVendoredRuntime(blockDirectory: string, fileName: string): string {
  const source = join(FIXTURES_DIR, 'vendor', `${fileName}.txt`);
  const destination = join(blockDirectory, 'assets/vendor', fileName);
  mkdirSync(dirname(destination), { recursive: true });
  cpSync(source, destination);
  return destination;
}

/**
 * Computes the SHA-256 hex digest of a file.
 *
 * @param filePath - File to hash.
 * @returns Lowercase hex digest.
 */
export function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

/**
 * Lists every PNG still below a kept `blocks dev --snapshot` staging
 * folder, sorted by path.
 *
 * @param stagingDir - Report staging folder from `blocks dev`.
 * @returns Absolute PNG file paths.
 */
export function listSnapshotStills(stagingDir: string): string[] {
  const found: string[] = [];
  const walk = (folder: string): void => {
    if (!existsSync(folder)) {
      return;
    }
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const entryPath = join(folder, entry.name);
      if (entry.isDirectory()) {
        walk(entryPath);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.png')) {
        found.push(entryPath);
      }
    }
  };
  walk(join(stagingDir, '.hyperframes', 'artifacts', 'snapshots'));
  return found.sort();
}

/**
 * Captures stills of one HyperFrames project at exact times through
 * the pinned CLI, under the guarded runner.
 *
 * @param runGuarded - Guarded runner.
 * @param projectDir - Project folder holding `index.html`.
 * @param atSeconds - Exact capture times in seconds.
 * @param outDir - Output folder for the stills.
 * @returns Rendered still paths by timestamp key (`at-<time>s.png`).
 */
export async function snapshotProject(
  runGuarded: GuardedRun,
  projectDir: string,
  atSeconds: readonly number[],
  outDir: string,
): Promise<Map<string, string>> {
  const times = atSeconds.map((value) => String(value));
  const result = await runGuarded(
    process.execPath,
    [
      HYPERFRAMES_BIN,
      'snapshot',
      projectDir,
      '--at',
      times.join(','),
      '--no-end',
      '--keep',
      '-o',
      outDir,
      '--no-browser-gpu',
      '--json',
    ],
    { cwd: REPO_ROOT, env: hyperframesOfflineEnv(), timeoutMs: 300_000, memoryMb: 4096 },
  );
  if (result.exitCode !== 0) {
    throw new Error(
      `hyperframes snapshot failed:\n${result.stdout}\n${result.stderrTail.join('\n')}`,
    );
  }
  const stills = new Map<string, string>();
  for (const [index, time] of atSeconds.entries()) {
    const key = `at-${String(time)}s.png`;
    const stillPath = join(outDir, key);
    if (!existsSync(stillPath)) {
      // `snapshot` names files at-<seconds>s.png; a time written with
      // extra zeros is normalised, so fall back to the captured list.
      const candidates = readdirSync(outDir).filter((name) => name.endsWith('.png'));
      const fallback = candidates[index];
      if (fallback === undefined) {
        throw new Error(`snapshot did not write a still for time ${String(time)} in ${outDir}`);
      }
      stills.set(key, join(outDir, fallback));
      continue;
    }
    stills.set(key, stillPath);
  }
  return stills;
}

/**
 * Measures the average RGB colour of one rendered PNG still by asking
 * ffmpeg to scale the frame to one pixel. This is a measured value
 * robust to antialiasing and screenshot noise.
 *
 * @param runGuarded - Guarded runner.
 * @param pngPath - Rendered PNG still.
 * @param scratchDir - Writable folder for the 3-byte raw read.
 * @param crop - Optional pixel region to average instead of the full frame.
 * @returns Red, green and blue averages from 0 to 255.
 */
export async function averageRgbOfStill(
  runGuarded: GuardedRun,
  pngPath: string,
  scratchDir: string,
  crop?: { x: number; y: number; width: number; height: number },
): Promise<{ red: number; green: number; blue: number }> {
  const rawPath = join(scratchDir, 'pixel.rgb');
  const cropFilter =
    crop === undefined
      ? ''
      : `crop=${String(crop.width)}:${String(crop.height)}:${String(crop.x)}:${String(crop.y)},`;
  await runGuarded(
    'ffmpeg',
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      pngPath,
      '-vf',
      `${cropFilter}scale=1:1:flags=area,format=rgb24`,
      '-f',
      'rawvideo',
      rawPath,
    ],
    { cwd: REPO_ROOT, timeoutMs: 60_000, memoryMb: 512 },
  );
  const bytes = readFileSync(rawPath);
  if (bytes.length < 3) {
    throw new Error(`expected 3 RGB bytes from ${pngPath}, got ${String(bytes.length)}`);
  }
  return { red: bytes[0] ?? 0, green: bytes[1] ?? 0, blue: bytes[2] ?? 0 };
}

/**
 * Average PSNR in dB between two stills via ffmpeg's `psnr` filter,
 * matching the browser-path golden floor in plan/testing.md section 3.
 *
 * @param runGuarded - Guarded runner.
 * @param first - First still path.
 * @param second - Second still path.
 * @returns Average PSNR in dB, or Infinity when identical.
 */
export async function psnrAverageDb(
  runGuarded: GuardedRun,
  first: string,
  second: string,
): Promise<number> {
  const result = await runGuarded(
    'ffmpeg',
    [
      '-hide_banner',
      '-i',
      first,
      '-i',
      second,
      '-filter_complex',
      '[0:v][1:v]psnr',
      '-f',
      'null',
      '-',
    ],
    { cwd: REPO_ROOT, timeoutMs: 60_000, memoryMb: 512 },
  );
  const output = `${result.stdout}\n${result.stderrTail.join('\n')}`;
  let average: string | undefined;
  for (const match of output.matchAll(/average:([0-9.]+|inf)/g)) {
    average = match[1];
  }
  if (average === undefined) {
    throw new Error(`ffmpeg psnr produced no summary for ${first} vs ${second}:\n${output}`);
  }
  return average === 'inf' ? Number.POSITIVE_INFINITY : Number.parseFloat(average);
}

/**
 * Compares one rendered still with its committed golden, regenerating
 * the golden when `CUTROOM_UPDATE_GOLDEN=1` or `--update-golden` is
 * passed. Enforces the 200 KB golden ceiling and 45 dB PSNR floor.
 *
 * @param runGuarded - Guarded runner.
 * @param name - Golden file stem, matching the parity suite row id.
 * @param rendered - Rendered PNG still path.
 */
export async function expectGoldenStill(
  runGuarded: GuardedRun,
  name: string,
  rendered: string,
): Promise<void> {
  const goldenDir = GOLDEN_DIR;
  const golden = join(goldenDir, `${name}.png`);
  mkdirSync(goldenDir, { recursive: true });
  if (process.env.CUTROOM_UPDATE_GOLDEN === '1' || process.argv.includes('--update-golden')) {
    cpSync(rendered, golden);
  }
  if (!existsSync(golden)) {
    throw new Error(`missing golden still ${golden}; run with CUTROOM_UPDATE_GOLDEN=1`);
  }
  const goldenBytes = statSync(golden).size;
  if (goldenBytes <= 0 || goldenBytes >= MAX_GOLDEN_BYTES) {
    throw new Error(`golden ${golden} is ${String(goldenBytes)} bytes; expected 1..199999`);
  }
  const psnr = await psnrAverageDb(runGuarded, rendered, golden);
  if (psnr < MIN_GOLDEN_PSNR_DB) {
    throw new Error(
      `golden ${name} PSNR ${psnr.toFixed(2)} dB is below ${String(MIN_GOLDEN_PSNR_DB)} dB`,
    );
  }
}

/**
 * Builds a strict boundary reader that asserts a record has a key.
 *
 * @param record - Parsed object.
 * @param key - Key expected to be a string.
 * @returns The string value.
 */
export function requireString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string') {
    throw new Error(`expected '${key}' to be a string, got ${JSON.stringify(value)}`);
  }
  return value;
}
