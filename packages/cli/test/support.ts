import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { EnvelopeSchema } from '@cutwright/core';
import type { z } from 'zod';

import type { CliIO } from '../src/index.js';

/**
 * Repository root, two levels above this test file's package folder chain:
 * `packages/cli/test` up to the checkout root, used as the default working
 * directory and to find the committed examples.
 */
export const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

/**
 * One validated `--json` envelope as the core boundary schema reads it: the
 * shape every command's stdout must have before a consumer trusts it.
 */
export type ParsedEnvelope = z.output<typeof EnvelopeSchema>;

/**
 * Options for {@link captureCli}: where the fake terminal runs, what it
 * pretends the environment is, and which doctor probes it should see.
 */
export interface CaptureOptions {
  /** Working directory the command runs from. Defaults to the repo root. */
  cwd?: string;
  /** Environment seen by the command. Defaults to an empty environment. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Whether output pretends to be a terminal (colour-capable). */
  isTTY?: boolean;
  /** Fake doctor probes, when a test injects a canned machine. */
  doctorProbes?: CliIO['doctorProbes'];
  /** Fake doctor project-fix runner, when a test injects one. */
  doctorFixRunner?: CliIO['doctorFixRunner'];
  /** Fake fetch for `cutwright sync`, when a test injects one. */
  syncFetch?: CliIO['syncFetch'];
  /** Repository root override for locating base presets and doctor files. */
  repoRoot?: string;
  /** Fake Openverse bridge runner, when a test injects canned sound results. */
  soundRunner?: CliIO['soundRunner'];
  /** Fake bridge runner for the reference and broll tools (task P7.12). */
  toolRunner?: CliIO['toolRunner'];
  /** Fake action server transport, when a test runs an action offline. */
  actionExecutor?: CliIO['actionExecutor'];
}

/**
 * One captured CLI run: the `CliIO` to hand to `runCli` plus readers for
 * everything it wrote, so a test can assert on stdout and stderr apart.
 */
export interface CliCapture {
  /** IO object passed to `runCli`. */
  io: CliIO;
  /** Everything written to stdout so far. */
  stdoutText: () => string;
  /** Everything written to stderr so far. */
  stderrText: () => string;
}

/**
 * Builds a capturing `CliIO` whose writes accumulate in memory instead of
 * touching the real terminal, keeping every test hermetic and fast.
 *
 * @param options - Working directory, environment and doctor injections.
 * @returns The capture handle.
 */
export function captureCli(options: CaptureOptions = {}): CliCapture {
  let stdout = '';
  let stderr = '';
  const io: CliIO = {
    writeOut: (text: string): void => {
      stdout += text;
    },
    writeErr: (text: string): void => {
      stderr += text;
    },
    cwd: options.cwd ?? repoRoot,
    env: options.env ?? {},
    isTTY: options.isTTY ?? true,
    ...(options.doctorProbes !== undefined ? { doctorProbes: options.doctorProbes } : {}),
    ...(options.doctorFixRunner !== undefined ? { doctorFixRunner: options.doctorFixRunner } : {}),
    ...(options.syncFetch !== undefined ? { syncFetch: options.syncFetch } : {}),
    ...(options.repoRoot !== undefined ? { repoRoot: options.repoRoot } : {}),
    ...(options.soundRunner !== undefined ? { soundRunner: options.soundRunner } : {}),
    ...(options.toolRunner !== undefined ? { toolRunner: options.toolRunner } : {}),
    ...(options.actionExecutor !== undefined ? { actionExecutor: options.actionExecutor } : {}),
  };
  return {
    io,
    stdoutText: (): string => stdout,
    stderrText: (): string => stderr,
  };
}

/**
 * Parses one `--json` stdout capture as an envelope, failing the test when
 * the text is not exactly one envelope (contract test, testing section 2).
 *
 * @param text - Captured stdout, expected to hold one JSON object.
 * @returns The validated envelope with an untyped result.
 */
export function parseEnvelopeJson(text: string): ParsedEnvelope {
  const parsed: unknown = JSON.parse(text);
  const validation = EnvelopeSchema.safeParse(parsed);
  if (!validation.success) {
    throw new Error(`stdout is not a valid envelope: ${validation.error.message}`);
  }
  return validation.data;
}

/**
 * Narrows an unknown value to a string-keyed record for assertions.
 *
 * @param value - Value to narrow.
 * @param label - What the value is called in failure messages.
 * @returns The value as a record.
 */
export function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`expected ${label} to be an object, got ${typeof value}`);
  }
  return value as Record<string, unknown>;
}

/**
 * Narrows an unknown value to an array for assertions.
 *
 * @param value - Value to narrow.
 * @param label - What the value is called in failure messages.
 * @returns The value as an array.
 */
export function asArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`expected ${label} to be an array`);
  }
  return value;
}

/**
 * Reads the `result` of an envelope as a record, failing when absent.
 *
 * @param capturedEnvelope - The parsed envelope.
 * @returns The result object.
 */
export function resultRecord(capturedEnvelope: ParsedEnvelope): Record<string, unknown> {
  return asRecord(capturedEnvelope.result, 'envelope result');
}

/**
 * Creates a fresh temporary directory for one test fixture.
 *
 * @param prefix - Directory name prefix.
 * @returns The absolute temporary directory path.
 */
export function makeTempDir(prefix = 'cutwright-cli-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/**
 * Removes a temporary directory created by {@link makeTempDir}.
 *
 * @param directory - Directory to remove recursively.
 */
export function removeTempDir(directory: string): void {
  rmSync(directory, { recursive: true, force: true });
}

/**
 * Writes one text file, creating parent folders first.
 *
 * @param path - Absolute file path.
 * @param text - File content.
 */
export function writeTextFile(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, 'utf8');
}

/**
 * Reads one text file as UTF-8.
 *
 * @param path - Absolute file path.
 * @returns The file content.
 */
export function readTextFile(path: string): string {
  return readFileSync(path, 'utf8');
}

/**
 * Whether a path exists on disk.
 *
 * @param path - Path to test.
 * @returns True when something exists there.
 */
export function pathExists(path: string): boolean {
  return existsSync(path);
}

/**
 * Text overrides for {@link writeWorkspaceFixture}; each field replaces the
 * matching default file so a test breaks exactly one thing at a time.
 */
export interface WorkspaceFixtureOptions {
  /** `cutwright.workspace.yaml` content. */
  workspaceYaml?: string;
  /** `presets/demo/reel.yaml` content. */
  presetYaml?: string;
  /** `edit.yaml` content. */
  editYaml?: string;
  /** `script.yaml` content, omitted entirely when empty string. */
  scriptYaml?: string;
  /** Extra files keyed by path relative to the fixture root. */
  extraFiles?: Readonly<Record<string, string>>;
}

/** Default valid workspace file for fixture tests. */
const DEFAULT_WORKSPACE_YAML = [
  'version: 1',
  'name: cli-fixture',
  'creators:',
  '  - demo',
  'paths:',
  '  presets: presets',
  '  blocks: blocks',
  '',
].join('\n');

/** Default valid creator preset extending the built-in base reel preset. */
const DEFAULT_PRESET_YAML = [
  'version: 1',
  'extends: base/reel',
  'creator:',
  '  id: demo',
  'language:',
  '  ui: fa',
  '  digits: persian',
  '  latin_terms: latin',
  '',
].join('\n');

/** Default valid reel edit with two inline segments under source A. */
const DEFAULT_EDIT_YAML = [
  'version: 1',
  'kind: reel',
  'preset: demo/reel',
  'title: CLI fixture reel',
  'sources:',
  '  - id: A',
  '    path: footage/fixture.mov',
  'script: script.yaml',
  'takes:',
  '  from: auto',
  'segments:',
  '  - id: L01',
  '    source: A',
  '    in: 0.0',
  '    out: 4.2',
  '  - id: L02',
  '    source: A',
  '    in: 5.0',
  '    out: 9.5',
  'export:',
  '  - reel',
  '',
].join('\n');

/** Default valid script: one spoken line per segment. */
const DEFAULT_SCRIPT_YAML =
  '- This is the first line of the fixture script.\n- This is the second line of the fixture script.\n';

/**
 * Writes a minimal but valid workspace (workspace file, one creator preset,
 * one edit, one script) into a directory, applying any text overrides.
 *
 * @param directory - Fixture root to create.
 * @param options - Per-file content overrides.
 */
export function writeWorkspaceFixture(
  directory: string,
  options: WorkspaceFixtureOptions = {},
): void {
  writeTextFile(
    join(directory, 'cutwright.workspace.yaml'),
    options.workspaceYaml ?? DEFAULT_WORKSPACE_YAML,
  );
  writeTextFile(
    join(directory, 'presets/demo/reel.yaml'),
    options.presetYaml ?? DEFAULT_PRESET_YAML,
  );
  writeTextFile(join(directory, 'edit.yaml'), options.editYaml ?? DEFAULT_EDIT_YAML);
  const scriptYaml = options.scriptYaml ?? DEFAULT_SCRIPT_YAML;
  if (scriptYaml !== '') {
    writeTextFile(join(directory, 'script.yaml'), scriptYaml);
  }
  for (const [relativePath, text] of Object.entries(options.extraFiles ?? {})) {
    writeTextFile(join(directory, relativePath), text);
  }
}

/**
 * Builds a two-minute-plus reel workspace in a directory: thirty segments
 * of five seconds each (150 seconds of timeline), the budget fixture the
 * performance tests in `bench/*.bench.ts` measure.
 *
 * @param directory - Fixture root to create.
 */
export function writeTwoMinuteFixture(directory: string): void {
  const segmentLines: string[] = [];
  const scriptLines: string[] = [];
  for (let index = 0; index < 30; index += 1) {
    const startSeconds = index * 6;
    segmentLines.push(
      `  - id: L${String(index + 1).padStart(2, '0')}`,
      '    source: A',
      `    in: ${startSeconds.toFixed(1)}`,
      `    out: ${(startSeconds + 5).toFixed(1)}`,
    );
    scriptLines.push(`- Spoken line number ${String(index + 1)} of the budget fixture script.`);
  }
  writeWorkspaceFixture(directory, {
    editYaml: [
      'version: 1',
      'kind: reel',
      'preset: demo/reel',
      'title: Two minute budget reel',
      'sources:',
      '  - id: A',
      '    path: footage/fixture.mov',
      'script: script.yaml',
      'segments:',
      ...segmentLines,
      'export:',
      '  - reel',
      '',
    ].join('\n'),
    scriptYaml: `${scriptLines.join('\n')}\n`,
  });
}

/**
 * Durations and median of one repeated timing run, in milliseconds.
 */
export interface MedianDuration {
  /** Every run's wall time, in run order. */
  durationsMs: number[];
  /** Median wall time across the runs. */
  medianMs: number;
}

/**
 * Times one repeated action and returns its raw durations plus the
 * median, so a performance budget ignores a single slow outlier. Callers
 * run one warm-up outside this helper when module loading should not
 * count against the budget.
 *
 * @param runOnce - The action to time; it must throw or fail when wrong.
 * @param runs - Number of timed runs, at least one.
 * @returns The raw durations and their median in milliseconds.
 */
export async function measureMedianDurationMs(
  runOnce: () => Promise<void>,
  runs = 5,
): Promise<MedianDuration> {
  const durationsMs: number[] = [];
  for (let runIndex = 0; runIndex < runs; runIndex += 1) {
    const startedAt = performance.now();
    await runOnce();
    durationsMs.push(performance.now() - startedAt);
  }
  const sortedDurations = [...durationsMs].sort((left, right) => left - right);
  const middleIndex = Math.floor(sortedDurations.length / 2);
  const lower = sortedDurations[middleIndex - 1] ?? sortedDurations[middleIndex] ?? 0;
  const upper = sortedDurations[middleIndex] ?? lower;
  const medianMs = sortedDurations.length % 2 === 1 ? upper : (lower + upper) / 2;
  return { durationsMs, medianMs };
}

/**
 * Arguments the CLI-start performance budget measures (task P7.08,
 * `plan/quality.md` section 2.9). `--help` runs the full startup path:
 * the bin shebang, TypeScript loader registration, `main.ts` import and
 * commander program construction, while lazy command modules keep the
 * command graph out of startup.
 */
export const cliStartArgs: readonly string[] = ['--help'];

/**
 * One finished run of the real `cutwright` binary, as spawned by a test.
 */
export interface BinRun {
  /** Process exit code, or -1 when it died by signal. */
  exitCode: number;
  /** Everything written to stdout. */
  stdout: string;
  /** Everything written to stderr. */
  stderr: string;
}

/**
 * Runs the committed `packages/cli/bin/cutwright` executable as a child
 * process, proving the installed entry point (not just the in-process API)
 * works end to end.
 *
 * @param args - Command-line arguments after `cutwright`.
 * @param cwd - Working directory for the child.
 * @returns The exit code and both output streams.
 */
export async function runCutwrightBin(args: readonly string[], cwd: string): Promise<BinRun> {
  const binPath = join(repoRoot, 'packages/cli/bin/cutwright');
  return new Promise<BinRun>((resolvePromise, rejectPromise) => {
    const child = spawn(binPath, [...args], { cwd, env: process.env });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', rejectPromise);
    child.on('close', (code: number | null) => {
      resolvePromise({ exitCode: code ?? -1, stdout, stderr });
    });
  });
}
