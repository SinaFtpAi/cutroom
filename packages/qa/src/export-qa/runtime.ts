/**
 * Shared capped media command runners, tool failure builder and target
 * resolution for export QA.
 */
import { CutwrightError } from '@cutwright/core';

import {
  createCappedMediaRunner,
  mediaToolFailure,
  runCheckedMediaCommand,
} from '../media-runner.js';

import { DEFAULT_EXPORT_QA_TARGET, EXPORT_QA_RUNNER_PROFILE } from './types.js';
import type {
  ExportQaCommandOptions,
  ExportQaCommandResult,
  ExportQaCommandRunner,
  ExportQaTarget,
} from './types.js';

/**
 * Builds one registered `CR-E2001` tool failure carrying a clear
 * message and hint, so a missing file or failed media command never
 * escapes as a bare error or stack trace (constitution C4).
 *
 * @param message - What stopped the QA run.
 * @param data - Machine-readable detail for tooling.
 * @param cause - Underlying error, when there is one.
 * @returns The CR-E2001 error.
 */
export function qaToolFailure(
  message: string,
  data: Record<string, unknown> = {},
  cause?: unknown,
): CutwrightError {
  return mediaToolFailure(EXPORT_QA_RUNNER_PROFILE, message, data, cause);
}

/** Default capped runner for export QA media commands. */
export const runMediaCommand = createCappedMediaRunner(EXPORT_QA_RUNNER_PROFILE);

/**
 * Runs one media command through the given runner and wraps every
 * failure except other Cutwright codes as one QA `CR-E2001`.
 *
 * @param runner - Command runner to invoke.
 * @param command - Executable and arguments.
 * @param options - Signal and memory cap.
 * @returns Captured stdout and stderr text.
 */
export function runCommand(
  runner: ExportQaCommandRunner,
  command: readonly string[],
  options: ExportQaCommandOptions,
): Promise<ExportQaCommandResult> {
  return runCheckedMediaCommand(runner, EXPORT_QA_RUNNER_PROFILE, command, options);
}

/**
 * Resolves a partial delivery profile over the default values.
 *
 * @param overrides - Profile values to replace.
 * @returns The complete target.
 */
export function resolveExportQaTarget(overrides: Partial<ExportQaTarget> = {}): ExportQaTarget {
  return { ...DEFAULT_EXPORT_QA_TARGET, ...overrides };
}
