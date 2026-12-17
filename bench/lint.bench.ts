import { describe, expect, it } from 'vitest';

import { runCli } from '../packages/cli/src/index.js';
import {
  captureCli,
  makeTempDir,
  measureMedianDurationMs,
  removeTempDir,
  writeTwoMinuteFixture,
} from '../packages/cli/test/support.js';

/**
 * Lint performance budget from `plan/quality.md` section 2.9: `lint` must
 * finish under 1 s for a 2-minute reel spec, measured as the median of
 * five in-process `runCli` runs after one warm-up (matching the P1.12
 * budget test this harness takes over from the CLI package suite).
 */
describe('performance budget: lint', () => {
  it('lints a 2-minute reel spec with a median under 1000 ms', async () => {
    const fixtureDir = makeTempDir('cutwright-bench-lint-');
    try {
      writeTwoMinuteFixture(fixtureDir);
      const runLint = async (): Promise<void> => {
        const captured = captureCli({ cwd: fixtureDir });
        expect(await runCli(['lint', fixtureDir, '--quiet'], captured.io)).toBe(0);
      };

      // One warm-up run so module loading is not timed as lint work.
      await runLint();
      const { durationsMs, medianMs } = await measureMedianDurationMs(runLint, 5);
      expect(
        medianMs,
        `lint durations ${durationsMs.map((value) => Math.round(value)).join(', ')} ms`,
      ).toBeLessThan(1000);
    } finally {
      removeTempDir(fixtureDir);
    }
  });
});
