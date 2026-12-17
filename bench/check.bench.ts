import { describe, expect, it } from 'vitest';

import { runCli } from '../packages/cli/src/index.js';
import {
  captureCli,
  parseEnvelopeJson,
  repoRoot,
  resultRecord,
} from '../packages/cli/test/support.js';

/**
 * Check performance budget from `plan/quality.md` section 2.9: `check`
 * without renders stays under 20 s on `examples/reel-min`, both wall
 * time and the envelope's own `durationMs`.
 *
 * The `check` command lands with task P7.01; when a branch (such as
 * P7.08's own base) does not wire it yet, the probe below skips this
 * budget with a note so the merge into integration measures it.
 */
describe('performance budget: check', () => {
  it('checks examples/reel-min without renders under 20 s', async (context) => {
    const probeCapture = captureCli({ cwd: repoRoot });
    await runCli(['check', '--json', '--help'], probeCapture.io);
    const probeEnvelope = parseEnvelopeJson(probeCapture.stdoutText());
    const probeResult = resultRecord(probeEnvelope);
    const helpText = typeof probeResult.help === 'string' ? probeResult.help : '';
    if (!helpText.includes('Usage: cutwright check')) {
      context.skip('cutwright check is added by task P7.01; not wired on this base.');
      return;
    }

    const captured = captureCli({ cwd: repoRoot });
    const startedAt = performance.now();
    const exitCode = await runCli(['check', 'examples/reel-min', '--json'], captured.io);
    const elapsedMs = performance.now() - startedAt;
    const envelope = parseEnvelopeJson(captured.stdoutText());
    expect(exitCode, JSON.stringify(envelope.findings)).toBe(0);
    expect(envelope.durationMs).toBeLessThan(20_000);
    expect(elapsedMs).toBeLessThan(20_000);
  });
});
