import { packageName } from '@cutwright/core';

/**
 * Fixture value re-exported from `@cutwright/core` for the direction test.
 *
 * This file is never imported by production code. The direction test copies
 * it to `packages/schema/src/` and lints the copy, where importing
 * `@cutwright/core` must trigger `no-restricted-imports`.
 */
export const fixturePackageName: string = packageName;
