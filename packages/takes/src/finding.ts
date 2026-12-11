import { CutroomError, finding } from '@cutroom/core';
import type { Finding } from '@cutroom/core';

/**
 * Finding codes and construction for take matching (task P4.01). Both
 * codes are registered in `@cutroom/core` (`CR-E3701` and `CR-W3701`),
 * so every finding built here goes through the registry: message,
 * hint, severity and docs page all come from that one table.
 */

/**
 * Finding code for invalid matching inputs (script, words, options or a
 * score row that disagrees).
 */
export const MATCH_INPUT_CODE = 'CR-E3701' as const;

/**
 * Finding code for a script line with no candidate take at all.
 */
export const MATCH_NO_CANDIDATE_CODE = 'CR-W3701' as const;

/**
 * Finding code for a failed external program (ffmpeg or ffprobe): the
 * registered process code, reused so a runner failure surfaces once, in
 * one shape, instead of a plain Error the CLI renders as generic input.
 */
export const PICKS_PROCESS_CODE = 'CR-E2001' as const;

/**
 * Finding code for a proxy whose duration cannot be read: the registered
 * media code every probe site (takes, nodes, cli) shares.
 */
export const PROXY_UNREADABLE_CODE = 'CR-E3002' as const;

/** Hint for a failed ffmpeg or ffprobe run (the doctor install line). */
export const FFMPEG_INSTALL_HINT = 'Install ffmpeg with: sudo apt install ffmpeg';

/** A finding code this package raises. */
export type MatchFindingCode = typeof MATCH_INPUT_CODE | typeof MATCH_NO_CANDIDATE_CODE;

/**
 * Builds a finding from the core registry. Per-occurrence overrides win
 * over the registry defaults, and the docs page follows the usual
 * convention.
 *
 * @param code - One of the P4.01 matching finding codes.
 * @param overrides - Per-occurrence message, hint, location and data.
 * @returns The finding for this occurrence.
 */
export function matchFinding(
  code: MatchFindingCode,
  overrides: Partial<Omit<Finding, 'code'>> = {},
): Finding {
  return finding(code, overrides);
}

/**
 * Builds the thrown error for an invalid matching input.
 *
 * @param message - One sentence naming what is wrong.
 * @param data - Machine-readable details attached to the finding.
 * @param cause - Underlying error, when this failure wraps another one.
 * @returns A `CR-E3701` CutroomError carrying the finding.
 */
export function inputError(
  message: string,
  data?: Record<string, unknown>,
  cause?: unknown,
  hint?: string,
): CutroomError {
  const built = matchFinding(MATCH_INPUT_CODE, {
    message,
    ...(data !== undefined ? { data } : {}),
    ...(hint !== undefined ? { hint } : {}),
  });
  return cause === undefined ? new CutroomError(built) : new CutroomError(built, { cause });
}

/**
 * Builds the thrown error for a proxy with no readable duration
 * (`CR-E3002`, the code the cli and nodes probe sites already use).
 *
 * @param message - One sentence naming what is wrong.
 * @param data - Machine-readable details attached to the finding.
 * @param cause - Underlying error, when this failure wraps another one.
 * @returns A `CR-E3002` CutroomError carrying the finding.
 */
export function mediaUnreadableError(
  message: string,
  data?: Record<string, unknown>,
  cause?: unknown,
): CutroomError {
  const built = finding(PROXY_UNREADABLE_CODE, {
    message,
    hint: 'Rebuild the proxy video, then run cutroom picks --open again.',
    ...(data !== undefined ? { data } : {}),
  });
  return cause === undefined ? new CutroomError(built) : new CutroomError(built, { cause });
}

/**
 * Wraps one external-program failure once (`CR-E2001`) with a sanitized
 * stderr tail in the finding data and the ffmpeg install hint, so a
 * missing or failing ffmpeg never surfaces as a bare Error.
 *
 * @param program - Program that failed (ffmpeg or ffprobe).
 * @param detail - Sanitized stderr tail, when the runner kept any.
 * @param cause - Underlying error from the runner.
 * @returns A `CR-E2001` CutroomError carrying the finding.
 */
export function runnerFailureError(program: string, detail: string, cause?: unknown): CutroomError {
  const built = finding(PICKS_PROCESS_CODE, {
    message:
      detail.length > 0
        ? `The ${program} program failed while rendering picks clips. ${detail}`
        : `The ${program} program failed while rendering picks clips.`,
    hint: `${FFMPEG_INSTALL_HINT}, then run cutroom picks --open again.`,
    data: { program, ...(detail.length > 0 ? { detail } : {}) },
  });
  return cause === undefined ? new CutroomError(built) : new CutroomError(built, { cause });
}
