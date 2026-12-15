import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

/**
 * Vitest project for the performance-budget bench files under `bench/`
 * (task P7.08, `plan/quality.md` section 2.9). It stays out of the root
 * `vitest.config.ts` projects so ordinary package test runs stay fast;
 * `scripts/ci.sh` runs it with `vitest run --config bench/vitest.config.ts`.
 * Coverage is off because each bench exercises a whole CLI command.
 */
export default defineConfig({
  root: fileURLToPath(new URL('..', import.meta.url)),
  test: {
    name: 'bench',
    include: ['bench/*.bench.ts'],
    exclude: ['**/*.real.test.ts'],
    testTimeout: 120_000,
    hookTimeout: 60_000,
  },
});
