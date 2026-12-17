import { configDefaults, defineConfig } from 'vitest/config';

/**
 * Vitest config for `@cutwright/extension-api`.
 *
 * Coverage floors from `plan/testing.md` section 1 are enforced only
 * when `COVERAGE_ENFORCE=1` (from P1; `scripts/ci.sh` reads and passes
 * through that variable): 85% lines for this package. Real-world
 * `@real` tests run under
 * the separate `real` project in the root `vitest.config.ts`, never here.
 */
const enforceCoverage = process.env.COVERAGE_ENFORCE === '1';

export default defineConfig({
  test: {
    name: '@cutwright/extension-api',
    include: ['test/**/*.test.ts'],
    exclude: [...configDefaults.exclude, '**/*.real.test.ts'],
    coverage: {
      enabled: enforceCoverage,
      provider: 'v8',
      reporter: ['text'],
      include: ['src/**/*.ts'],
      exclude: ['**/*.d.ts'],
      ...(enforceCoverage ? { thresholds: { lines: 85 } } : {}),
    },
  },
});
