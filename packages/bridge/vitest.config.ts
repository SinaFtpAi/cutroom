import { configDefaults, defineConfig } from 'vitest/config';

/**
 * Vitest config for `@cutwright/bridge`.
 *
 * Coverage collection follows `COVERAGE_ENFORCE=1` (`scripts/ci.sh` reads
 * and passes through that variable). The coverage floor from
 * `plan/testing.md` section 1 (95% lines and 90% branches for this package)
 * is deferred: per R-03 it activates only in P2.06, so the thresholds are
 * gated on both `COVERAGE_ENFORCE=1` and `BRIDGE_COVERAGE_ENFORCE=1`.
 * Real-world `@real` tests run under
 * the separate `real` project in the root `vitest.config.ts`, never here.
 */
const enforceCoverage = process.env.COVERAGE_ENFORCE === '1';
const enforceBridgeThresholds =
  process.env.COVERAGE_ENFORCE === '1' && process.env.BRIDGE_COVERAGE_ENFORCE === '1';

export default defineConfig({
  test: {
    name: '@cutwright/bridge',
    include: ['test/**/*.test.ts'],
    exclude: [...configDefaults.exclude, '**/*.real.test.ts'],
    coverage: {
      enabled: enforceCoverage,
      provider: 'v8',
      reporter: ['text'],
      include: ['src/**/*.ts'],
      exclude: ['**/*.d.ts'],
      ...(enforceBridgeThresholds ? { thresholds: { lines: 95, branches: 90 } } : {}),
    },
  },
});
