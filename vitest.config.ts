import { defineConfig, defineProject } from 'vitest/config';

/**
 * Root Vitest config: one project per package, one for repository tooling
 * tests (`scripts/test/`), and the `real` project for real-world tests
 * tagged `@real` (`pnpm test:real`; fixtures live outside the repo, see
 * `plan/testing.md` section 5). The `test:real` script passes
 * `--passWithNoTests`, so it stays green on a bare skeleton until
 * real-world fixtures exist.
 *
 * This uses Vitest's `test.projects` field (the modern replacement for a
 * `vitest.workspace.ts` file, whose `defineWorkspace` helper is deprecated
 * in Vitest 3 and flagged by `@typescript-eslint/no-deprecated`).
 *
 * Coverage floors live in each package's own `vitest.config.ts`. Vitest
 * treats coverage as a global option in projects mode, so per-package
 * thresholds are enforced by the standalone per-package runs that
 * `scripts/ci.sh` performs when `COVERAGE_ENFORCE=1` (from P1), not by
 * this root run.
 */
export default defineConfig({
  test: {
    projects: [
      'packages/*/vitest.config.ts',
      'scripts/vitest.config.ts',
      // The HyperFrames parity suite is part of every phase gate from
      // P5 on (plan/testing.md section 7), so the root test run includes
      // its standalone serial project too.
      'tests/parity/hyperframes/vitest.config.ts',
      defineProject({
        test: {
          name: 'real',
          include: ['packages/*/test/**/*.real.test.ts', 'tests/**/*.real.test.ts'],
        },
      }),
    ],
  },
});
