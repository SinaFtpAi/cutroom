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
 * Plan performance budget from `plan/quality.md` section 2.9: `plan` must
 * finish under 2 s, measured on the same 2-minute reel spec as the lint
 * budget with the median of five in-process `runCli` runs after warm-up.
 */
describe('performance budget: plan', () => {
  it('plans a 2-minute reel spec with a median under 2000 ms', async () => {
    const fixtureDir = makeTempDir('cutwright-bench-plan-');
    try {
      writeTwoMinuteFixture(fixtureDir);
      const runPlan = async (): Promise<void> => {
        const captured = captureCli({ cwd: fixtureDir });
        expect(await runCli(['plan', fixtureDir, '--quiet'], captured.io)).toBe(0);
      };

      // One warm-up run so module loading is not timed as plan work.
      await runPlan();
      const { durationsMs, medianMs } = await measureMedianDurationMs(runPlan, 5);
      expect(
        medianMs,
        `plan durations ${durationsMs.map((value) => Math.round(value)).join(', ')} ms`,
      ).toBeLessThan(2000);
    } finally {
      removeTempDir(fixtureDir);
    }
  });
});
