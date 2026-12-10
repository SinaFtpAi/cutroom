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
): CutroomError {
  const built = matchFinding(MATCH_INPUT_CODE, {
    message,
    ...(data !== undefined ? { data } : {}),
  });
  return cause === undefined ? new CutroomError(built) : new CutroomError(built, { cause });
}
