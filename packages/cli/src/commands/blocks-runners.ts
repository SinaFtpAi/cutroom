import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import type {
  BlockDevOutcome,
  BlockDevRunner,
  CatalogItem,
  CatalogOutcome,
  CatalogRunner,
  HyperframesCheckFinding,
  HyperframesCheckOutcome,
  HyperframesCheckRunner,
  HyperframesLintFinding,
  HyperframesLintOutcome,
  HyperframesLintRunner,
  RegistryAdder,
  RegistryAddOutcome,
} from '@cutwright/graphics';

import type { MemoryCapProbes } from '@cutwright/media';

import type { CommandContext } from '../render.js';
import {
  HYPERFRAMES_ADD_TIMEOUT_MS,
  HYPERFRAMES_CATALOG_TIMEOUT_MS,
  HYPERFRAMES_CHECK_TIMEOUT_MS,
  HYPERFRAMES_KEYFRAMES_TIMEOUT_MS,
  HYPERFRAMES_LINT_TIMEOUT_MS,
  HYPERFRAMES_MEMORY_MB,
  HYPERFRAMES_PREVIEW_TIMEOUT_MS,
  HYPERFRAMES_SNAPSHOT_TIMEOUT_MS,
  hyperframesChildEnv,
  runChildCapture,
} from './blocks-capture.js';
import type { CapturedChild, HyperframesRunnerOptions } from './blocks-capture.js';

/**
 * Narrows one parsed HyperFrames finding entry to the fields the
 * block lint maps, dropping malformed entries instead of trusting
 * the JSON shape.
 *
 * @param value - One entry of the findings array.
 * @returns The narrowed finding, or undefined when malformed.
 */
function toHyperframesLintFinding(value: unknown): HyperframesLintFinding | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const entry = value as Record<string, unknown>;
  const message = entry.message;
  if (typeof message !== 'string' || message === '') {
    return undefined;
  }
  const severity = typeof entry.severity === 'string' ? entry.severity : 'error';
  return {
    severity,
    message,
    ...(typeof entry.code === 'string' ? { code: entry.code } : {}),
    ...(typeof entry.fixHint === 'string' ? { fixHint: entry.fixHint } : {}),
    ...(typeof entry.file === 'string' ? { file: entry.file } : {}),
    ...(typeof entry.line === 'number' ? { line: entry.line } : {}),
    ...(typeof entry.column === 'number' ? { column: entry.column } : {}),
  };
}

/**
 * Builds the real `hyperframes lint` runner: the pinned CLI from the
 * render package, run from the checkout root with `--json`, parsed
 * from stdout even when findings make it exit non-zero. A child that
 * cannot run or answers non-JSON reads as a failed outcome, which
 * the block lint reports as a process finding.
 *
 * Size reason (quality section 1): this stays one function because
 * spawning, JSON slicing, runtime-error detection, and finding
 * mapping are one ordered parse of a single child outcome; splitting
 * them would thread the captured child through several helpers.
 *
 * @param context - Run context (checkout root, environment, signal).
 * @param options - Optional timeout override, for tests with a hanging fake.
 * @returns The lint runner for one composition file.
 */
export function createHyperframesLintRunner(
  context: CommandContext,
  options: HyperframesRunnerOptions = {},
): HyperframesLintRunner {
  return async (compositionFile: string): Promise<HyperframesLintOutcome> => {
    const captured = await runChildCapture(
      'pnpm',
      ['--filter', '@cutwright/render', 'exec', 'hyperframes', 'lint', '--json', compositionFile],
      {
        cwd: context.repoRoot,
        env: hyperframesChildEnv(context),
        timeoutMs: options.timeoutMs ?? HYPERFRAMES_LINT_TIMEOUT_MS,
        memoryMb: options.memoryMb ?? HYPERFRAMES_MEMORY_MB,
        ...(options.memoryCapProbes !== undefined
          ? { memoryCapProbes: options.memoryCapProbes }
          : {}),
        ...(context.signal !== undefined ? { signal: context.signal } : {}),
      },
    );
    if (captured.failureDetail !== undefined) {
      return {
        status: 'failed',
        detail: captured.failureDetail,
        ...(captured.timedOut ? { timedOut: true } : {}),
        ...(captured.memoryExceeded ? { memoryExceeded: true } : {}),
      };
    }
    const jsonStart = captured.stdout.indexOf('{');
    const jsonEnd = captured.stdout.lastIndexOf('}');
    if (jsonStart === -1 || jsonEnd <= jsonStart) {
      const tail = captured.stderrTail.at(-1) ?? '';
      return {
        status: 'failed',
        detail:
          tail === ''
            ? `hyperframes lint produced no JSON output (exit ${String(captured.exitCode)})`
            : `hyperframes lint produced no JSON output: ${tail}`,
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(captured.stdout.slice(jsonStart, jsonEnd + 1)) as unknown;
    } catch {
      return { status: 'failed', detail: 'hyperframes lint produced invalid JSON output' };
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { status: 'failed', detail: 'hyperframes lint produced invalid JSON output' };
    }
    const report = parsed as Record<string, unknown>;
    // Runtime failures emit an error object on stdout, such as
    // `{"ok":false,"error":{"code":"runtime_error","message":...}}`,
    // with empty findings; surface its message as the failure detail
    // instead of synthesising a vague no-finding failure downstream.
    if (report.error !== undefined && report.error !== null) {
      return {
        status: 'failed',
        detail:
          hyperframesErrorMessage(captured.stdout) ?? 'hyperframes lint reported a runtime error',
      };
    }
    const rawFindings = Array.isArray(report.findings) ? report.findings : [];
    const findings = rawFindings
      .map((entry) => toHyperframesLintFinding(entry))
      .filter((entry): entry is HyperframesLintFinding => entry !== undefined);
    const ok =
      captured.exitCode === 0 &&
      findings.length === 0 &&
      (typeof report.ok !== 'boolean' || report.ok);
    return { status: 'ran', ok, findings };
  };
}

/**
 * Reads the `error.message` out of a HyperFrames `--json` report on
 * stdout, when the output carries one. Anything else (no JSON, no
 * error object) yields undefined so callers fall back to stderr.
 *
 * @param stdout - Captured HyperFrames stdout.
 * @returns The error message, or undefined.
 */
function hyperframesErrorMessage(stdout: string): string | undefined {
  const report = parseHyperframesJsonReport(stdout);
  if (report === undefined) {
    return undefined;
  }
  return hyperframesReportErrorMessage(report);
}

/**
 * Parses the JSON report HyperFrames prints on stdout, tolerating the
 * wrapper lines `pnpm exec` may add around it.
 *
 * @param stdout - Captured HyperFrames stdout.
 * @returns The report object, or undefined when stdout carries none.
 */
function parseHyperframesJsonReport(stdout: string): Record<string, unknown> | undefined {
  const jsonStart = stdout.indexOf('{');
  const jsonEnd = stdout.lastIndexOf('}');
  if (jsonStart === -1 || jsonEnd <= jsonStart) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.slice(jsonStart, jsonEnd + 1)) as unknown;
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  return parsed as Record<string, unknown>;
}

/**
 * Reads the `error.message` out of one parsed HyperFrames report. The
 * error is an object (`{code, message}`); an array form is tolerated by
 * reading its first entry, so older shapes never degrade to a vague
 * fallback when a message was reported.
 *
 * @param report - Parsed HyperFrames JSON report.
 * @returns The error message, or undefined when the report has none.
 */
function hyperframesReportErrorMessage(report: Record<string, unknown>): string | undefined {
  const errorValue: unknown = report.error;
  const errorRecord: unknown = Array.isArray(errorValue) ? errorValue[0] : errorValue;
  if (typeof errorRecord !== 'object' || errorRecord === null || Array.isArray(errorRecord)) {
    return undefined;
  }
  const message: unknown = (errorRecord as Record<string, unknown>).message;
  return typeof message === 'string' && message !== '' ? message : undefined;
}

/**
 * Reads the installed item names out of a successful
 * `hyperframes add --json` report on stdout. A tag install carries a
 * `tag` field beside its `installed` list; a single install carries
 * the requested item as `name` (its `installed` list also names any
 * dependencies, which are not separate requested blocks), so the
 * single-name form wins there.
 *
 * @param stdout - Captured HyperFrames stdout.
 * @returns The requested installed names, or undefined when unreadable.
 */
function hyperframesInstalledNames(stdout: string): string[] | undefined {
  const report = parseHyperframesJsonReport(stdout);
  if (report === undefined) {
    return undefined;
  }
  const installedValues = report.installed;
  const installedNames = Array.isArray(installedValues)
    ? installedValues.filter((entry): entry is string => typeof entry === 'string')
    : undefined;
  if (typeof report.tag === 'string') {
    return installedNames;
  }
  if (typeof report.name === 'string') {
    return [report.name];
  }
  return installedNames;
}

/**
 * Builds the real registry adder: `hyperframes add <name>` through
 * the pinned CLI in the render package, targeted at the block folder
 * with `--dir` and `--json`, clipboard skipped for headless runs.
 * Any non-zero exit or unrunnable child reads as a failed outcome
 * carrying the stderr tail for the finding.
 *
 * Size reason (quality section 1): this stays one function because
 * target-folder creation, the spawn, error-message selection, and
 * installed-name parsing are one ordered sequence over the single
 * registry name and its captured outcome.
 *
 * @param context - Run context (checkout root, environment, signal).
 * @param options - Optional timeout override, for tests with a hanging fake.
 * @returns The adder for one registry item.
 */
export function createRegistryAdder(
  context: CommandContext,
  options: HyperframesRunnerOptions = {},
): RegistryAdder {
  return async (registryName: string, targetDir: string): Promise<RegistryAddOutcome> => {
    // `hyperframes add --dir` is the project root and must already
    // exist (verified against hyperframes 0.10.27: a missing folder
    // fails with `Project folder not found`), so create it here; the
    // graphics add flow removes it again when the install fails.
    try {
      mkdirSync(targetDir, { recursive: true });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { status: 'failed', detail: `cannot create ${targetDir}: ${detail}` };
    }
    const captured = await runChildCapture(
      'pnpm',
      [
        '--filter',
        '@cutwright/render',
        'exec',
        'hyperframes',
        'add',
        registryName,
        '--dir',
        targetDir,
        '--no-clipboard',
        '--json',
      ],
      {
        cwd: context.repoRoot,
        env: hyperframesChildEnv(context),
        timeoutMs: options.timeoutMs ?? HYPERFRAMES_ADD_TIMEOUT_MS,
        memoryMb: options.memoryMb ?? HYPERFRAMES_MEMORY_MB,
        ...(options.memoryCapProbes !== undefined
          ? { memoryCapProbes: options.memoryCapProbes }
          : {}),
        ...(context.signal !== undefined ? { signal: context.signal } : {}),
      },
    );
    if (captured.failureDetail !== undefined) {
      return {
        status: 'failed',
        detail: captured.failureDetail,
        ...(captured.timedOut ? { timedOut: true } : {}),
        ...(captured.memoryExceeded ? { memoryExceeded: true } : {}),
      };
    }
    if (captured.exitCode !== 0) {
      // With `--json`, HyperFrames reports its real error as a JSON
      // object on stdout (`{"ok":false,"error":{"message":...}}`)
      // while pnpm adds its own wrapper lines on stderr, so the JSON
      // message wins when it is there.
      const jsonMessage = hyperframesErrorMessage(captured.stdout);
      const tail = [...captured.stderrTail].reverse().find((line) => line.trim() !== '') ?? '';
      return {
        status: 'failed',
        detail:
          jsonMessage ??
          (tail === ''
            ? `hyperframes add exited with code ${String(captured.exitCode)}`
            : tail.trim()),
      };
    }
    // Carry the requested installed names from the `--json` report so a
    // tag install (several items) is refused by the graphics add flow
    // instead of being mistaken for the one requested block.
    const installedNames = hyperframesInstalledNames(captured.stdout);
    return {
      status: 'added',
      ...(installedNames !== undefined ? { installedNames } : {}),
    };
  };
}

/**
 * Shared capture options for the P5.14 wrappers: one place where the
 * telemetry-off environment, the memory cap, and the run signal are
 * assembled, so catalog, check, and dev children all run capped and
 * quiet.
 *
 * @param context - Run context (checkout root, environment, signal).
 * @param options - Optional per-child timeout and cap overrides.
 * @param defaultTimeoutMs - Timeout for this wrapper when no override is given.
 * @returns Capture options for {@link runChildCapture}.
 */
function hyperframesCaptureOptions(
  context: CommandContext,
  options: HyperframesRunnerOptions,
  defaultTimeoutMs: number,
): {
  cwd: string;
  env: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs: number;
  memoryMb: number;
  memoryCapProbes?: MemoryCapProbes;
} {
  return {
    cwd: context.repoRoot,
    env: hyperframesChildEnv(context),
    timeoutMs: options.timeoutMs ?? defaultTimeoutMs,
    memoryMb: options.memoryMb ?? HYPERFRAMES_MEMORY_MB,
    ...(options.memoryCapProbes !== undefined ? { memoryCapProbes: options.memoryCapProbes } : {}),
    ...(context.signal !== undefined ? { signal: context.signal } : {}),
  };
}

/**
 * Maps a failed capture onto the shared failure outcome shape the
 * graphics flows consume: timeouts and memory-cap kills keep their
 * flags so the finding codes stay precise.
 *
 * @param captured - Captured child outcome.
 * @returns The failed outcome fields, without the status word.
 */
function failedCaptureOutcome(captured: CapturedChild): {
  detail: string;
  timedOut?: boolean;
  memoryExceeded?: boolean;
} {
  return {
    detail: captured.failureDetail ?? 'hyperframes child failed',
    ...(captured.timedOut ? { timedOut: true } : {}),
    ...(captured.memoryExceeded ? { memoryExceeded: true } : {}),
  };
}

/**
 * Narrows one catalog result entry to a {@link CatalogItem}, dropping
 * entries without a usable name instead of trusting the JSON shape.
 *
 * @param value - One entry of the catalog results array.
 * @returns The narrowed item, or undefined when malformed.
 */
function toCatalogItem(value: unknown): CatalogItem | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const entry = value as Record<string, unknown>;
  if (typeof entry.name !== 'string' || entry.name === '') {
    return undefined;
  }
  const tags = Array.isArray(entry.tags)
    ? entry.tags.filter((tag): tag is string => typeof tag === 'string')
    : undefined;
  return {
    name: entry.name,
    ...(typeof entry.type === 'string' ? { type: entry.type } : {}),
    ...(typeof entry.title === 'string' ? { title: entry.title } : {}),
    ...(typeof entry.description === 'string' ? { description: entry.description } : {}),
    ...(tags !== undefined && tags.length > 0 ? { tags } : {}),
  };
}

/**
 * Builds the real catalog runner: `hyperframes catalog --query <q>
 * --json` through the pinned CLI, with `--on-device` only when the
 * caller opted in (the words tier is the default and works offline
 * from the cached manifest). The JSON envelope names the tier that
 * answered and carries `results` with each item's name, type, title,
 * description, and tags (verified against hyperframes 0.10.42).
 *
 * @param context - Run context (checkout root, environment, signal).
 * @param options - Optional timeout override, for tests with a hanging fake.
 * @returns The catalog runner for `blocks search`.
 */
export function createHyperframesCatalogRunner(
  context: CommandContext,
  options: HyperframesRunnerOptions = {},
): CatalogRunner {
  return async (query, searchOptions): Promise<CatalogOutcome> => {
    const captured = await runChildCapture(
      'pnpm',
      [
        '--filter',
        '@cutwright/render',
        'exec',
        'hyperframes',
        'catalog',
        '--query',
        query,
        '--json',
        ...(searchOptions.onDevice ? ['--on-device'] : []),
      ],
      hyperframesCaptureOptions(context, options, HYPERFRAMES_CATALOG_TIMEOUT_MS),
    );
    if (captured.failureDetail !== undefined) {
      return { status: 'failed', ...failedCaptureOutcome(captured) };
    }
    const report = parseHyperframesJsonReport(captured.stdout);
    if (report === undefined) {
      const tail = captured.stderrTail.at(-1) ?? '';
      return {
        status: 'failed',
        detail:
          hyperframesErrorMessage(captured.stdout) ??
          (tail === ''
            ? `hyperframes catalog produced no JSON output (exit ${String(captured.exitCode)})`
            : `hyperframes catalog produced no JSON output: ${tail}`),
      };
    }
    if (report.error !== undefined && report.error !== null) {
      return {
        status: 'failed',
        detail: hyperframesReportErrorMessage(report) ?? 'hyperframes catalog reported an error',
      };
    }
    const rawItems = Array.isArray(report.results)
      ? report.results
      : Array.isArray(report.items)
        ? report.items
        : [];
    const items = rawItems
      .map((entry) => toCatalogItem(entry))
      .filter((entry): entry is CatalogItem => entry !== undefined);
    return {
      status: 'ran',
      tier:
        typeof report.tier === 'string'
          ? report.tier
          : searchOptions.onDevice
            ? 'on-device'
            : 'words',
      ...(typeof report.total === 'number' ? { total: report.total } : {}),
      items,
    };
  };
}

/**
 * Narrows one `hyperframes check` finding entry (from any pass
 * section) to the fields the block check maps, dropping malformed
 * entries. Layout entries carry `sourceFile` where lint entries
 * carry `file`; both spellings are accepted, as are `fixHint` and
 * the `fix` alias.
 *
 * @param value - One finding entry.
 * @param section - Check pass that reported it, when known.
 * @returns The narrowed finding, or undefined when malformed.
 */
function toHyperframesCheckFinding(
  value: unknown,
  section?: string,
): HyperframesCheckFinding | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const entry = value as Record<string, unknown>;
  const message = entry.message;
  if (typeof message !== 'string' || message === '') {
    return undefined;
  }
  const fixHint = entry.fixHint ?? entry.fix;
  const file = entry.file ?? entry.sourceFile;
  return {
    severity: typeof entry.severity === 'string' ? entry.severity : 'error',
    message,
    ...(typeof entry.code === 'string' ? { code: entry.code } : {}),
    ...(typeof fixHint === 'string' ? { fixHint } : {}),
    ...(section !== undefined ? { section } : {}),
    ...(typeof file === 'string' ? { file } : {}),
    ...(typeof entry.line === 'number' ? { line: entry.line } : {}),
    ...(typeof entry.column === 'number' ? { column: entry.column } : {}),
  };
}

/**
 * Collects every finding from one `hyperframes check --json` report:
 * each pass section (`lint`, `runtime`, `layout`, `motion`,
 * `contrast`, `craft`, or any future section object carrying a
 * `findings` list) contributes its entries tagged with the section
 * name, and a top-level `findings` list contributes untagged ones.
 * Verified against hyperframes 0.10.42 output on a starter block.
 *
 * @param report - Parsed check report.
 * @returns Every narrowed finding, in report order.
 */
function collectHyperframesCheckFindings(
  report: Record<string, unknown>,
): HyperframesCheckFinding[] {
  const findings: HyperframesCheckFinding[] = [];
  const collectFrom = (entries: readonly unknown[], section?: string): void => {
    for (const entry of entries) {
      const narrowed = toHyperframesCheckFinding(entry, section);
      if (narrowed !== undefined) {
        findings.push(narrowed);
      }
    }
  };
  if (Array.isArray(report.findings)) {
    collectFrom(report.findings);
  }
  for (const [sectionName, sectionValue] of Object.entries(report)) {
    if (
      typeof sectionValue === 'object' &&
      sectionValue !== null &&
      !Array.isArray(sectionValue) &&
      Array.isArray((sectionValue as Record<string, unknown>).findings)
    ) {
      collectFrom(
        (sectionValue as Record<string, unknown>).findings as readonly unknown[],
        sectionName,
      );
    }
  }
  return findings;
}

/**
 * Builds the real check runner: `hyperframes check <stagedDir>
 * --json` through the pinned CLI, findings flattened from the
 * per-pass sections even when findings make it exit non-zero. A
 * child that cannot run or answers non-JSON reads as a failed
 * outcome, which the block check reports as a process finding.
 *
 * @param context - Run context (checkout root, environment, signal).
 * @param options - Optional timeout override, for tests with a hanging fake.
 * @returns The check runner for one staged block project.
 */
export function createHyperframesCheckRunner(
  context: CommandContext,
  options: HyperframesRunnerOptions = {},
): HyperframesCheckRunner {
  return async (stagedDir): Promise<HyperframesCheckOutcome> => {
    const captured = await runChildCapture(
      'pnpm',
      ['--filter', '@cutwright/render', 'exec', 'hyperframes', 'check', stagedDir, '--json'],
      hyperframesCaptureOptions(context, options, HYPERFRAMES_CHECK_TIMEOUT_MS),
    );
    if (captured.failureDetail !== undefined) {
      return { status: 'failed', ...failedCaptureOutcome(captured) };
    }
    const report = parseHyperframesJsonReport(captured.stdout);
    if (report === undefined) {
      const tail = captured.stderrTail.at(-1) ?? '';
      return {
        status: 'failed',
        detail:
          hyperframesErrorMessage(captured.stdout) ??
          (tail === ''
            ? `hyperframes check produced no JSON output (exit ${String(captured.exitCode)})`
            : `hyperframes check produced no JSON output: ${tail}`),
      };
    }
    if (report.error !== undefined && report.error !== null) {
      return {
        status: 'failed',
        detail:
          hyperframesReportErrorMessage(report) ?? 'hyperframes check reported a runtime error',
      };
    }
    const findings = collectHyperframesCheckFindings(report);
    const ok =
      captured.exitCode === 0 &&
      (typeof report.ok !== 'boolean' || report.ok) &&
      findings.every((item) => item.severity !== 'error');
    return { status: 'ran', ok, findings };
  };
}

/**
 * Reads the printed preview URL out of one background preview start:
 * the `--json` lifecycle report carries `result.studioUrl` (verified
 * live against hyperframes 0.10.42), and the plain-text form prints a
 * labelled URL line, which is the fallback for output without JSON.
 *
 * @param stdout - Captured HyperFrames stdout.
 * @returns The preview URL, or undefined when the output carries none.
 */
function previewUrlFromStdout(stdout: string): string | undefined {
  const report = parseHyperframesJsonReport(stdout);
  const resultValue: unknown = report?.result;
  if (typeof resultValue === 'object' && resultValue !== null && !Array.isArray(resultValue)) {
    const result = resultValue as Record<string, unknown>;
    if (typeof result.studioUrl === 'string' && result.studioUrl !== '') {
      return result.studioUrl;
    }
    if (typeof result.serverUrl === 'string' && result.serverUrl !== '') {
      return result.serverUrl;
    }
  }
  const labelledLine = /^[A-Za-z]+\s+(https?:\/\/\S+)/m.exec(stdout);
  if (labelledLine?.[1] !== undefined) {
    return labelledLine[1];
  }
  const anyUrl = /(https?:\/\/\S+)/.exec(stdout);
  return anyUrl?.[1]?.replace(/[.,)]$/, '');
}

/**
 * Summarises one parsed keyframes payload into human lines: one line
 * per composition with its tween, trace, CSS-keyframe, and anime
 * counts, exactly the lists HyperFrames reports per composition
 * (verified live against hyperframes 0.10.42). An unrecognized
 * payload shape still gets one line naming the composition count it
 * carries, and the full payload rides in the command result.
 *
 * @param payload - Parsed keyframes payload from the dev runner.
 * @returns Human-readable lines listing the keyframes.
 */
export function keyframesSummaryLines(payload: unknown): string[] {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return ['Keyframes: the runner returned no readable keyframes payload.'];
  }
  const compositions: unknown = (payload as Record<string, unknown>).compositions;
  if (!Array.isArray(compositions)) {
    return ['Keyframes listed.'];
  }
  const countOf = (entry: Record<string, unknown>, key: string): number =>
    Array.isArray(entry[key]) ? entry[key].length : 0;
  return compositions.map((entry) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      return '- (unnamed composition)';
    }
    const composition = entry as Record<string, unknown>;
    const name =
      typeof composition.composition === 'string'
        ? composition.composition
        : typeof composition.source === 'string'
          ? composition.source
          : '(unnamed composition)';
    return (
      `- ${name}: ${String(countOf(composition, 'tweens'))} tweens, ` +
      `${String(countOf(composition, 'traces'))} traces, ` +
      `${String(countOf(composition, 'cssKeyframes'))} CSS keyframes, ` +
      `${String(countOf(composition, 'anime'))} anime`
    );
  });
}

/**
 * Builds the real dev runner: `hyperframes preview --background
 * --no-open --json`, `snapshot`, or `keyframes` against the staged
 * project through the pinned CLI. The preview flags are the pinned
 * 0.10.42 CLI's own documented form (its `--help` lists
 * `--background`, `--no-open`, and the lifecycle `--json`, and a
 * live background start with them returns the JSON report carrying
 * the preview URL, which this runner surfaces as `previewUrl`):
 * preview starts detached so the command returns while the server
 * keeps serving the staging folder; snapshot stills land in the
 * staging folder's usual `.hyperframes/artifacts/snapshots` output,
 * which the caller reports; keyframes runs answer with the parsed
 * JSON payload carried on the outcome. Non-zero exits surface the
 * JSON error message or the stderr tail as the failure detail.
 *
 * @param context - Run context (checkout root, environment, signal).
 * @param options - Optional timeout override, for tests with a hanging fake.
 * @returns The dev runner for one staged block project.
 */
export function createBlockDevRunner(
  context: CommandContext,
  options: HyperframesRunnerOptions = {},
): BlockDevRunner {
  return async (mode, stagedDir): Promise<BlockDevOutcome> => {
    const [hyperframesCommand, extraArgs, defaultTimeoutMs]: [string, readonly string[], number] =
      mode === 'snapshot'
        ? ['snapshot', ['--json'], HYPERFRAMES_SNAPSHOT_TIMEOUT_MS]
        : mode === 'keyframes'
          ? ['keyframes', ['--json'], HYPERFRAMES_KEYFRAMES_TIMEOUT_MS]
          : ['preview', ['--background', '--no-open', '--json'], HYPERFRAMES_PREVIEW_TIMEOUT_MS];
    const captured = await runChildCapture(
      'pnpm',
      [
        '--filter',
        '@cutwright/render',
        'exec',
        'hyperframes',
        hyperframesCommand,
        stagedDir,
        ...extraArgs,
      ],
      hyperframesCaptureOptions(context, options, defaultTimeoutMs),
    );
    if (captured.failureDetail !== undefined) {
      return { status: 'failed', ...failedCaptureOutcome(captured) };
    }
    if (captured.exitCode !== 0) {
      const jsonMessage = hyperframesErrorMessage(captured.stdout);
      const tail = [...captured.stderrTail].reverse().find((line) => line.trim() !== '') ?? '';
      return {
        status: 'failed',
        detail:
          jsonMessage ??
          (tail === ''
            ? `hyperframes ${hyperframesCommand} exited with code ${String(captured.exitCode)}`
            : tail.trim()),
      };
    }
    if (mode === 'preview') {
      // The background start answers with the lifecycle JSON report
      // carrying the preview URL; surface that URL instead of
      // discarding the child output that printed it. A report with
      // `ok: false` is a failed start even on a zero exit.
      const report = parseHyperframesJsonReport(captured.stdout);
      const reportError: unknown = report?.error;
      if (report !== undefined && reportError !== undefined && reportError !== null) {
        return {
          status: 'failed',
          detail: hyperframesReportErrorMessage(report) ?? 'hyperframes preview reported an error',
        };
      }
      const previewUrl = previewUrlFromStdout(captured.stdout);
      return {
        status: 'ran',
        detail:
          previewUrl !== undefined
            ? `HyperFrames preview started at ${previewUrl} for the staging folder at ${stagedDir}.`
            : `HyperFrames preview started for the staging folder at ${stagedDir}.`,
        ...(previewUrl !== undefined ? { previewUrl } : {}),
      };
    }
    if (mode === 'keyframes') {
      // The keyframes JSON is the payload the user asked for; carry
      // it through instead of reducing the run to a bare count line.
      const payload = parseHyperframesJsonReport(captured.stdout);
      if (payload === undefined) {
        const tail = captured.stderrTail.at(-1) ?? '';
        return {
          status: 'failed',
          detail:
            hyperframesErrorMessage(captured.stdout) ??
            (tail === ''
              ? 'hyperframes keyframes produced no JSON output'
              : `hyperframes keyframes produced no JSON output: ${tail}`),
        };
      }
      return {
        status: 'ran',
        detail: `Keyframes listed for the staged folder at ${stagedDir}.`,
        keyframes: payload,
      };
    }
    return {
      status: 'ran',
      detail: `Snapshot stills written under ${join(stagedDir, '.hyperframes', 'artifacts', 'snapshots')}.`,
    };
  };
}
