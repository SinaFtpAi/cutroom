import { CutwrightError, finding } from '@cutwright/core';

/**
 * Finding codes the demo seed raises. It reuses the registered CLI
 * file and invalid-value codes instead of adding new vocabulary, so
 * `cutwright init --demo` and the server seed report the same fixes a
 * user already sees from `cutwright lint`.
 */

/** Filesystem read/write failure while loading or materializing the demo. */
export const DEMO_IO_CODE = 'CR-E8004' as const;

/** Invalid demo source data or a broken reference between demo files. */
export const DEMO_INVALID_CODE = 'CR-E1104' as const;

/** The target folder already holds a workspace. */
export const DEMO_EXISTS_CODE = 'CR-E8003' as const;

/**
 * One of the finding codes the demo helpers raise.
 */
export type DemoErrorCode =
  typeof DEMO_IO_CODE | typeof DEMO_INVALID_CODE | typeof DEMO_EXISTS_CODE;

/**
 * Builds a typed demo error with a registered finding code and the
 * exact file that failed, so a broken demo checkout or target folder
 * reports a fix instead of a stack trace.
 *
 * @param code - Registered finding code for the failure.
 * @param message - One sentence naming what failed.
 * @param hint - One sentence saying how to fix it.
 * @param file - File path the finding points at.
 * @param cause - Underlying error, when any.
 * @returns The error to throw.
 */
export function demoError(
  code: DemoErrorCode,
  message: string,
  hint: string,
  file: string,
  cause?: unknown,
): CutwrightError {
  const built = finding(code, { message, hint, location: { file }, data: { path: file } });
  return cause === undefined ? new CutwrightError(built) : new CutwrightError(built, { cause });
}
