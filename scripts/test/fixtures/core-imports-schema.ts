import { packageName } from '@cutwright/schema';

/**
 * Fixture value re-exported from `@cutwright/schema` for the direction test.
 *
 * This file is never imported by production code. The direction test copies
 * it to `packages/core/src/` and lints the copy, where importing
 * `@cutwright/schema` is allowed and must not trigger `no-restricted-imports`.
 */
export const fixturePackageName: string = packageName;
