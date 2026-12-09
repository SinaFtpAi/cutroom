import { configDefaults, defineProject } from 'vitest/config';

/**
 * Vitest project for repository tooling tests under `scripts/test/`.
 *
 * The `fixtures/` directory is excluded: those files deliberately break
 * the package direction rule and are linted only as copies placed under a
 * real package path by `scripts/test/direction.test.ts`.
 */
export default defineProject({
  test: {
    name: 'scripts',
    include: ['test/**/*.test.ts'],
    exclude: [...configDefaults.exclude, 'test/fixtures/**', '**/*.real.test.ts'],
  },
});
