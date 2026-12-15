import { describe, expect, it } from 'vitest';

import { runCli } from '../packages/cli/src/index.js';
import { captureCli, measureMedianDurationMs } from '../packages/cli/test/support.js';

/**
 * CLI start performance budget from `plan/quality.md` section 2.9: the
 * CLI entry path must take under 300 ms. The measurement times `runCli`
 * on `--version` after one warm-up: every invocation rebuilds the full
 * commander program from the command table, parses arguments and
 * dispatches the command, which is the startup work this repository
 * controls. Node's TypeScript loader cost for the source checkout is
 * development tooling outside the command path.
 */
describe('performance budget: CLI start', () => {
  it('parses and dispatches --version with a median under 300 ms', async () => {
    const runVersion = async (): Promise<void> => {
      const captured = captureCli();
      expect(await runCli(['--version'], captured.io)).toBe(0);
      expect(captured.stdoutText().trim()).toMatch(/^\d+\.\d+\.\d+/);
    };

    await runVersion();
    const { durationsMs, medianMs } = await measureMedianDurationMs(runVersion, 5);
    expect(
      medianMs,
      `startup durations ${durationsMs.map((value) => Math.round(value)).join(', ')} ms`,
    ).toBeLessThan(300);
  });
});
