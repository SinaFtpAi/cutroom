import { join } from 'node:path';

import {
  benchHostKey,
  envelope,
  finding,
  listEngineChoices,
  loadBenchReportFromDir,
} from '@cutwright/core';
import type { BenchReport, EngineChoice, EngineSpec, Envelope } from '@cutwright/core';
import type {
  AppliedDoctorFix,
  DoctorFixRunner,
  DoctorOptions,
  DoctorProbes,
  DoctorReport,
} from '@cutwright/media';
import { applyDoctorFixes, renderFixCommand, runDoctorChecks } from '@cutwright/media';

import { EXIT_CODES } from '../commands.js';
import type { ExitCode } from '../commands.js';
import type { CommandContext, CommandOutcome } from '../render.js';

/** Finding code for a doctor run that was interrupted before it could check. */
const CHECK_INTERRUPTED_CODE = 'CR-E9002';

/**
 * The `cutwright doctor` command (task P2.11, architecture section 7):
 * runs the media doctor checks, optionally applies the project-local
 * fixes with `--fix` and re-checks, then returns the frozen JSON
 * envelope, the human text, the applied-fix outcomes and the system
 * commands for the user to run. System commands are printed, never
 * executed; the checks themselves live in `@cutwright/media`.
 */

/** Options for {@link runDoctorCommand}; every field has a default. */
export interface DoctorCommandOptions {
  /** Run project-local fixes, then re-check. Default false. */
  fix?: boolean | undefined;
  /** Repo root to check; defaults to the current directory. */
  repoRoot?: string | undefined;
  /** Environment handed to the probes (key names only are read). */
  env?: NodeJS.ProcessEnv | undefined;
  /** Probe overrides, used by tests; real probes by default. */
  probes?: Partial<DoctorProbes> | undefined;
  /** Project fix runner, used by tests; real spawns by default. */
  runner?: DoctorFixRunner | undefined;
  /** Milliseconds stamped on the envelope; measured when unset. */
  durationMs?: number | undefined;
  /**
   * Engine registry overrides for the engine lines (task P8.01); the
   * built-in registry by default. Tests pass a fake registry.
   */
  engineRegistry?: readonly EngineSpec[] | undefined;
  /** Bench report consulted for `device: auto` engine lines, when measured. */
  benchReport?: BenchReport | null | undefined;
  /**
   * Host key the bench report must match to be consulted. Defaults to
   * {@link benchHostKey} of this machine, so a report measured on
   * another host never drives the engine lines.
   */
  benchHost?: string | undefined;
}

/** The full result of one `cutwright doctor` invocation. */
export interface DoctorCommandResult {
  /** Final report (after fixes and the re-check, when `--fix` ran). */
  report: DoctorReport;
  /** Report before fixes, present only when `--fix` ran. */
  initialReport?: DoctorReport | undefined;
  /** One outcome per planned fix action (empty without `--fix`). */
  appliedFixes: readonly AppliedDoctorFix[];
  /** System commands left for the user to run, one per line. */
  printedSystemCommands: readonly string[];
  /** Findings of the final report, mirrored onto the envelope. */
  findings: DoctorReport['findings'];
  /** Frozen exit code: 0, or 1 when an error finding fired. */
  exitCode: ExitCode;
  /**
   * One resolved engine choice per registry node (task P8.01): node,
   * engine, device, runtime and why it was chosen. Carried beside the
   * media report so `--json` lists every node without changing the
   * report shape the media checks own.
   */
  engines: readonly EngineChoice[];
  /** The `--json` envelope for this command. */
  envelope: Envelope<DoctorReport & { engines: readonly EngineChoice[] }>;
  /** Human-readable rendering of the same result. */
  text: string;
}

/**
 * Formats the text handed to the CLI renderer for one doctor result:
 * a line per check, the findings with hints, one line per node engine
 * choice (task P8.01: node, engine, device, runtime and why it was
 * chosen), the fixes that ran, the system commands left to run, and
 * the final verdict. Pure, so the renderer and tests share exactly
 * one rendering.
 *
 * @param result - Doctor command result to render.
 * @returns Human-readable doctor text without a trailing newline.
 */
export function formatDoctorText(result: DoctorCommandResult): string {
  const lines: string[] = ['cutwright doctor'];
  for (const check of result.report.checks) {
    const marker = check.ok ? 'ok' : 'FAILED';
    lines.push(`- ${marker} ${check.name}: ${check.detail}`);
  }
  for (const found of result.report.findings) {
    lines.push(`${found.code} (${found.severity}): ${found.message}`);
    lines.push(`  Hint: ${found.hint}`);
  }
  // Engine lines (task P8.01 bullet 5): every registry node with the
  // engine, device and runtime that would run today, and why.
  if (result.engines.length > 0) {
    lines.push('Engines:');
    for (const choice of result.engines) {
      lines.push(
        `- ${choice.node}: ${choice.engine} (${choice.runtime}, ${choice.device}) - ${choice.reason}`,
      );
    }
  }
  const ranFixes = result.appliedFixes.filter((candidate) => !candidate.skipped);
  if (ranFixes.length > 0) {
    lines.push('Fixes run:');
    for (const applied of ranFixes) {
      const verdict = applied.ok ? 'ok' : 'failed';
      lines.push(`- ${renderFixCommand(applied.action)}: ${verdict}`);
    }
  }
  if (result.printedSystemCommands.length > 0) {
    lines.push('Run these system commands yourself:');
    for (const command of result.printedSystemCommands) {
      lines.push(`- ${command}`);
    }
  }
  const errorCount = result.report.findings.filter(
    (candidate) => candidate.severity === 'error',
  ).length;
  lines.push(
    result.report.ok
      ? 'Doctor: ok (warnings above are optional fallbacks).'
      : `Doctor: ${String(errorCount)} error finding(s) above.`,
  );
  return lines.join('\n');
}

/**
 * Runs `cutwright doctor`: checks the local setup through
 * `@cutwright/media`, applies project-local fixes when `fix` is set and
 * re-checks so the returned report shows the post-fix state. System
 * repairs are returned as printed commands, never executed. The exit
 * code follows the frozen table: 1 exactly when an error finding
 * fired in the final report.
 *
 * @param options - Fix flag, repo root, environment and test seams.
 * @returns The report, envelope, text, fix outcomes and exit code.
 */
export async function runDoctorCommand(
  options: DoctorCommandOptions = {},
): Promise<DoctorCommandResult> {
  const startedAt = performance.now();
  const doctorOptions: DoctorOptions = {
    ...(options.repoRoot !== undefined ? { repoRoot: options.repoRoot } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.probes !== undefined ? { probes: options.probes } : {}),
  };
  const initialReport = await runDoctorChecks(doctorOptions);
  let report = initialReport;
  let appliedFixes: readonly AppliedDoctorFix[] = [];
  if (options.fix === true) {
    appliedFixes =
      options.runner === undefined
        ? await applyDoctorFixes(initialReport)
        : await applyDoctorFixes(initialReport, options.runner);
    report = await runDoctorChecks(doctorOptions);
  }
  const printedSystemCommands = report.fixActions
    .filter((action) => action.kind === 'system')
    .map((action) => renderFixCommand(action));
  const findings = report.findings;
  const exitCode: ExitCode = findings.some((candidate) => candidate.severity === 'error')
    ? EXIT_CODES.findingsError
    : EXIT_CODES.success;
  const durationMs = options.durationMs ?? Math.round(performance.now() - startedAt);
  // Engine choices ride beside the media report (task P8.01): a bench
  // report for this host may move a choice, otherwise the registry
  // defaults stand and each line says so. The host defaults to this
  // machine's bench host key, and with no bench passed in the loader
  // is filtered by it, so another host's `bench/<host>.json` on disk
  // is ignored instead of driving the choices.
  const benchHost = options.benchHost ?? benchHostKey();
  const bench =
    options.benchReport === undefined
      ? loadBenchReportFromDir(join(report.repoRoot, 'bench'), benchHost)
      : options.benchReport;
  const engines = listEngineChoices({
    ...(options.engineRegistry === undefined ? {} : { registry: options.engineRegistry }),
    bench,
    host: benchHost,
  });
  const resultEnvelope = envelope('doctor', { ...report, engines }, findings, durationMs);
  const result: DoctorCommandResult = {
    report,
    ...(options.fix === true ? { initialReport } : {}),
    appliedFixes,
    printedSystemCommands,
    findings,
    exitCode,
    engines,
    envelope: resultEnvelope,
    text: '',
  };
  return { ...result, text: formatDoctorText(result) };
}

/**
 * Adapts {@link runDoctorCommand} to the command handler contract that
 * `main.ts` dispatches through: `doctorCommand({ fix }, context)` returns
 * a {@link CommandOutcome} whose result is the final doctor report plus
 * its engine choices, whose
 * findings drive the frozen exit code and envelope `ok`, and whose human
 * lines are the doctor text. `--json` rendering and exit-code mapping stay
 * with the shared renderer in `render.ts` and `exit.ts`, so the envelope
 * shape is identical to every other command.
 *
 * @param args - Doctor switches (`--fix` as parsed by commander).
 * @param context - Run context (repo root, environment, signal, tests).
 * @returns The outcome: the doctor report, its findings and human lines.
 */
export async function doctorCommand(
  args: { fix?: boolean },
  context: CommandContext,
): Promise<CommandOutcome> {
  if (context.signal?.aborted === true) {
    return {
      command: 'doctor',
      findings: [
        finding(CHECK_INTERRUPTED_CODE, {
          message: 'The doctor check was interrupted before it could run.',
          hint: 'Run cutwright doctor again.',
        }),
      ],
    };
  }
  const result = await runDoctorCommand({
    fix: args.fix === true,
    repoRoot: context.repoRoot,
    env: { ...context.env },
    // The CLI entry names this machine's host explicitly, so engine
    // choices only ever read a bench measured here (task P8.01).
    benchHost: benchHostKey(),
    ...(context.doctorProbes !== undefined ? { probes: context.doctorProbes } : {}),
    ...(context.doctorFixRunner !== undefined ? { runner: context.doctorFixRunner } : {}),
  });
  return {
    command: 'doctor',
    // The envelope result carries the engine choices beside the media
    // report checks, so `doctor --json` lists every node (task P8.01).
    result: { ...result.report, engines: result.engines },
    findings: result.findings,
    humanLines: result.text.split('\n'),
  };
}
