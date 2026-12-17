import { CutwrightError } from '@cutwright/core';

/**
 * Finding code for every invalid filtergraph argument in this package
 * (task P2.03, media `E3xxx` range). The code is constructed directly
 * here instead of through the registry helper because the registry is
 * owned by Lane A (task P1.03) and does not register media codes yet:
 * the lead note for P2.03 reserves `CR-E3003` for this builder until
 * Lane A adds the registry entry and docs page.
 */
export const INVALID_FILTER_ARGUMENT_CODE = 'CR-E3003' as const;

/**
 * Builds the `CR-E3003` error every validation failure in the filter
 * builders throws, with a plain-words message and a one-sentence fix
 * (constitution C4).
 *
 * @param message - What is wrong, naming the offending value.
 * @param hint - The exact fix.
 * @returns The error to throw.
 */
export function invalidFilterArgumentError(message: string, hint: string): CutwrightError {
  return new CutwrightError({
    code: INVALID_FILTER_ARGUMENT_CODE,
    severity: 'error',
    message,
    hint,
  });
}
