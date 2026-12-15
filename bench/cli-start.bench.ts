import { describe, expect, it } from 'vitest';

import { measureMedianDurationMs, repoRoot, runCutroomBin } from '../packages/cli/test/support.js';

/**
 * CLI start performance budget from `plan/quality.md` section 2.9: the
 * spawned `cutroom` binary must finish `--version` with a median under
 * 300 ms. Timing the real process covers its shebang, loader
 * registration, module startup, argument parsing and dispatch, so
 * answering `--version` without loading the command graph (lazy command
 * loading in `main.ts`, plus the bin fast path) is what keeps it inside
 * the budget.
 */
describe('performance budget: CLI start', () => {
  it('spawns the cutroom binary for --version with a median under 300 ms', async () => {
    const runVersion = async (): Promise<void> => {
      const result = await runCutroomBin(['--version'], repoRoot);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
      expect(result.stderr).toBe('');
    };

    await runVersion();
    const { durationsMs, medianMs } = await measureMedianDurationMs(runVersion, 5);
    expect(
      medianMs,
      `startup durations ${durationsMs.map((value) => Math.round(value)).join(', ')} ms`,
    ).toBeLessThan(300);
  });
});
