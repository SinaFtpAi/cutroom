/**
 * Shared capped media command runners and tool failure builder for
 * sound QA.
 */
import { CutwrightError } from '@cutwright/core';

import {
  createCappedMediaRunner,
  mediaToolFailure,
  runCheckedMediaCommand,
} from '../media-runner.js';
import type { MediaCommandOptions } from '../media-runner.js';

import { SOUND_QA_RUNNER_PROFILE } from './types.js';
import type { SoundQaCommandRunner } from './types.js';

/**
 * Builds one registered `CR-E2001` tool failure for sound QA.
 *
 * @param message - What stopped the QA run.
 * @param data - Machine-readable detail.
 * @param cause - Underlying error, when there is one.
 * @returns The `CR-E2001` error.
 */
export function soundQaFailure(
  message: string,
  data: Record<string, unknown> = {},
  cause?: unknown,
): CutwrightError {
  return mediaToolFailure(SOUND_QA_RUNNER_PROFILE, message, data, cause);
}

/** Default capped runner for sound QA media commands. */
export const runMediaCommand = createCappedMediaRunner(SOUND_QA_RUNNER_PROFILE);

/**
 * Runs one command through the runner and wraps failures as `CR-E2001`.
 *
 * @param runner - Command runner.
 * @param command - Executable and arguments.
 * @param options - Signal and memory cap.
 * @returns Captured stdout and stderr text.
 */
export function runCommand(
  runner: SoundQaCommandRunner,
  command: readonly string[],
  options: MediaCommandOptions,
): Promise<{ stdout: string; stderr: string }> {
  return runCheckedMediaCommand(runner, SOUND_QA_RUNNER_PROFILE, command, options);
}
