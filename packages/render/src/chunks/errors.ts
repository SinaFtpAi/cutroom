import { CutwrightError, finding } from '@cutwright/core';

/**
 * Finding codes the chunk pipeline raises for bad caller input. Every
 * public chunk API validates through this module so it throws a
 * registered {@link CutwrightError} instead of a bare `RangeError`
 * (quality section 1).
 */

/** Malformed timeline value: frame rate, frame count, range or duration. */
const MALFORMED_TIMELINE_CODE = 'CR-E4102';

/** Invalid cache key or hash: profiles and chunk keys live in the cache. */
const INVALID_CACHE_KEY_CODE = 'CR-E4504';

/**
 * Builds the CR-E4102 error for a malformed timeline value.
 *
 * @param message - One sentence naming the value and what is wrong.
 * @param data - Structured detail for the finding.
 * @returns The error to throw.
 */
export function malformedTimelineError(
  message: string,
  data: Record<string, unknown> = {},
): CutwrightError {
  return new CutwrightError(finding(MALFORMED_TIMELINE_CODE, { message, data }));
}

/**
 * Builds the CR-E4504 error for a malformed chunk cache key, hash or
 * profile name.
 *
 * @param message - One sentence naming the value and what is wrong.
 * @param data - Structured detail for the finding.
 * @returns The error to throw.
 */
export function invalidCacheKeyError(
  message: string,
  data: Record<string, unknown> = {},
): CutwrightError {
  return new CutwrightError(finding(INVALID_CACHE_KEY_CODE, { message, data }));
}
