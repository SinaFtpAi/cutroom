import { packageName } from '@cutroom/core';

/**
 * Fixture value re-exported from `@cutroom/core` for the direction test.
 *
 * This file is never imported by production code. The direction test copies
 * it to `packages/schema/src/` and lints the copy, where importing
 * `@cutroom/core` must trigger `no-restricted-imports`.
 */
export const fixturePackageName: string = packageName;
