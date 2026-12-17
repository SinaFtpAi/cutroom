import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { configDefaults, defineConfig } from 'vitest/config';

/**
 * Vitest project for the HyperFrames parity suite (task P5.12).
 *
 * Run standalone with:
 *   pnpm exec vitest run --config tests/parity/hyperframes/vitest.config.ts
 *
 * Browser snapshots and renders share the machine-wide heavy lock, so
 * files run one at a time under generous timeouts.
 */
export default defineConfig({
  root: dirname(fileURLToPath(import.meta.url)),
  test: {
    name: 'parity-hyperframes',
    include: ['*.test.ts'],
    exclude: [...configDefaults.exclude],
    testTimeout: 900_000,
    hookTimeout: 900_000,
    fileParallelism: false,
  },
});
