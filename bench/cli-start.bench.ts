import { describe, expect, it } from 'vitest';

import {
  cliStartArgs,
  measureMedianDurationMs,
  repoRoot,
  runCutwrightBin,
} from '../packages/cli/test/support.js';

/**
 * CLI start performance budget from `plan/quality.md` section 2.9: the
 * spawned `cutwright` binary must finish `--help` with a median under
 * 300 ms. Timing `--help` runs the same process startup every normal
 * command pays: the shebang, TypeScript loader registration, `main.ts`
 * import and commander program construction, while lazy command loading
 * keeps command modules out of startup.
 */
describe('performance budget: CLI start', () => {
  it('spawns the cutwright binary for --help with a median under 300 ms', async () => {
    const runHelp = async (): Promise<void> => {
      const result = await runCutwrightBin(cliStartArgs, repoRoot);
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe('');
      // Program help comes from commander construction in main.ts, so
      // this also proves the timed path did not take an early bin exit.
      expect(result.stdout).toContain('Usage: cutwright');
    };

    await runHelp();
    const { durationsMs, medianMs } = await measureMedianDurationMs(runHelp, 5);
    expect(
      medianMs,
      `startup durations ${durationsMs.map((value) => Math.round(value)).join(', ')} ms`,
    ).toBeLessThan(300);
  });
});
