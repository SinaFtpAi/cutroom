import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

/**
 * Vitest project for the P14.04 soak harness. It stays out of the default
 * root projects so ordinary test runs stay fast; `pnpm soak` runs it and
 * writes `plan/reviews/P14-soak.md` when `CUTWRIGHT_SOAK_REPORT` is set.
 */
export default defineConfig({
  root: fileURLToPath(new URL('../..', import.meta.url)),
  test: {
    name: 'soak',
    include: ['tests/soak/*.test.ts'],
    exclude: ['**/*.real.test.ts'],
    testTimeout: 120_000,
    hookTimeout: 60_000,
  },
});
