import { packageName } from '../../../../core/src/index.js';

/**
 * Fixture value re-exported from `@cutwright/core` for the direction test.
 *
 * This file is never imported by production code. The direction test copies
 * it to `packages/schema/src/a/b/probe.ts`, where the four-level relative
 * specifier `../../../../core/src/index.js` resolves to
 * `packages/core/src/index.js`; the copy must trigger
 * `no-restricted-imports`, so a deep relative escape cannot bypass the
 * direction rule.
 */
export const fixturePackageName: string = packageName;
