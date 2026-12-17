import { configDefaults, defineConfig } from 'vitest/config';

/**
 * Vitest config for `@cutwright/server`.
 *
 * Coverage floors from `plan/testing.md` section 1 are enforced only
 * when `COVERAGE_ENFORCE=1` (from P1; `scripts/ci.sh` reads and passes
 * through that variable): 85% lines for this package. Real-world
 * `@real` tests run under
 * the separate `real` project in the root `vitest.config.ts`, never here.
 */
const enforceCoverage = process.env.COVERAGE_ENFORCE === '1';

export default defineConfig({
  // Sample extensions under `extensions/samples/` are separate packages
  // that import `@cutwright/extension-api` by specifier, like a published
  // extension would; alias it here so the contract tests can load them
  // without installing the samples as workspace members (P14.09d).
  resolve: {
    alias: {
      '@cutwright/extension-api': new URL('../extension-api/src/index.ts', import.meta.url)
        .pathname,
    },
  },
  test: {
    name: '@cutwright/server',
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
