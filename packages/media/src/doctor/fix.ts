import { CutwrightError } from '@cutwright/core';

import { run } from '../spawn.js';
import { hyperframesTelemetryEnv } from './checks.js';
import type { DoctorFixAction, DoctorReport } from './types.js';

/**
 * Applying doctor fix actions (task P2.11): `--fix` runs only the
 * project-local actions of a report (pnpm install, uv sync, font
 * fetch, browser download) through an injectable runner; system
 * actions are recorded as skipped and returned for the CLI to print.
 * Nothing here ever executes a system command.
 */

/**
 * Runs one project fix action and resolves with its exit code. The
 * default runner uses the capped spawn helper without a memory cap;
 * tests inject fakes that record the exact argv.
 *
 * @param command - Executable name or path.
 * @param args - Arguments without the executable.
 * @param cwd - Working directory, when the action sets one.
 * @returns The child exit code (non-zero when the child failed).
 */
export type DoctorFixRunner = (
  command: string,
  args: readonly string[],
  cwd: string | undefined,
) => Promise<number>;

/** The outcome of one fix action under {@link applyDoctorFixes}. */
export interface AppliedDoctorFix {
  /** The action this outcome belongs to. */
  action: DoctorFixAction;
  /** True when a project action ran and exited 0. */
  ok: boolean;
  /** True when the action was printed instead of run (system kind). */
  skipped: boolean;
  /** Exit code of a run action, or null when skipped or unstartable. */
  exitCode: number | null;
  /** Runner failure text, when the action could not be attempted. */
  error?: string | undefined;
}

/**
 * Renders one fix action as the single command line a user would run:
 * the shell string for system actions, `command args...` joined for
 * project actions.
 *
 * @param action - Fix action to render.
 * @returns The one-line command text.
 */
export function renderFixCommand(action: DoctorFixAction): string {
  return action.args.length > 0 ? [action.command, ...action.args].join(' ') : action.command;
}

/**
 * Default fix runner: spawns through the media {@link run} helper and
 * maps its `CutwrightError` failures back to a non-zero exit code, so
 * {@link applyDoctorFixes} keeps one outcome shape for real and fake
 * runners alike.
 *
 * @param command - Executable name or path.
 * @param args - Arguments without the executable.
 * @param cwd - Working directory, when the action sets one.
 * @returns The child exit code, or 1 when the child could not run.
 */
async function defaultFixRunner(
  command: string,
  args: readonly string[],
  cwd: string | undefined,
): Promise<number> {
  try {
    // The browser-download fix spawns the pinned HyperFrames CLI, so it
    // carries the telemetry switches like every other HyperFrames child
    // Cutwright makes (constitution C15).
    const env = args.includes('hyperframes') ? hyperframesTelemetryEnv(process.env) : undefined;
    const result = await run(command, args, {
      ...(cwd === undefined ? {} : { cwd }),
      ...(env === undefined ? {} : { env }),
    });
    return result.exitCode ?? 1;
  } catch (error) {
    if (error instanceof CutwrightError) {
      const exitCode = error.finding.data?.exitCode;
      return typeof exitCode === 'number' ? exitCode : 1;
    }
    throw error;
  }
}

/**
 * Applies a report's fix actions in order. Project actions run
 * through `runner` (default: real spawns); a non-zero exit or a
 * throwing runner is recorded as a failed fix and the remaining
 * actions still run. System actions are never executed: they are
 * recorded as skipped for the caller to print.
 *
 * @param report - Doctor report whose fix actions to apply.
 * @param runner - Project action runner; defaults to real spawns.
 * @returns One outcome per fix action, in plan order.
 */
export async function applyDoctorFixes(
  report: DoctorReport,
  runner: DoctorFixRunner = defaultFixRunner,
): Promise<readonly AppliedDoctorFix[]> {
  const applied: AppliedDoctorFix[] = [];
  for (const action of report.fixActions) {
    if (action.kind === 'system') {
      applied.push({ action, ok: false, skipped: true, exitCode: null });
      continue;
    }
    try {
      const exitCode = await runner(action.command, action.args, action.cwd);
      applied.push({ action, ok: exitCode === 0, skipped: false, exitCode });
    } catch (error) {
      applied.push({
        action,
        ok: false,
        skipped: false,
        exitCode: null,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return applied;
}
