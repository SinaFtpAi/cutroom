import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  HYPERFRAMES_TELEMETRY_ENV,
  checkHyperframesTelemetry,
  hyperframesTelemetryEnv,
} from '../../../packages/media/src/doctor/checks.js';

import {
  REPO_ROOT,
  hyperframesOfflineEnv,
  runHyperframes,
  withHeavyProcessGuards,
} from './support.js';

/**
 * Parity row for the off-by-default HyperFrames telemetry, feedback
 * and event channels (constitution C15): Cutroom's doctor check
 * verifies the pinned CLI reports telemetry disabled because of the
 * environment switches, and the P5.00 command-table check is wired in
 * repository CI through the scripts test project.
 */

describe('hyperframes parity: telemetry and command table', () => {
  it('switches telemetry off in the pinned CLI and passes the doctor check', async () => {
    expect(HYPERFRAMES_TELEMETRY_ENV.HYPERFRAMES_NO_TELEMETRY).toBe('1');
    expect(HYPERFRAMES_TELEMETRY_ENV.DO_NOT_TRACK).toBe('1');
    const merged = hyperframesTelemetryEnv({ HYPERFRAMES_NO_TELEMETRY: '0', PATH: '/bin' });
    expect(merged.HYPERFRAMES_NO_TELEMETRY).toBe('1');
    expect(merged.DO_NOT_TRACK).toBe('1');
    expect(merged.PATH).toBe('/bin');

    await withHeavyProcessGuards(async (runGuarded) => {
      const run = await runHyperframes(runGuarded, ['telemetry', 'status', '--json'], 60_000);
      expect(run.status, run.stderr).toBe(0);
      const status = JSON.parse(run.stdout) as { enabled: boolean; source: string };
      expect(status.enabled).toBe(false);
      expect(status.source).toBe('HYPERFRAMES_NO_TELEMETRY');

      const outcome = await checkHyperframesTelemetry(() => Promise.resolve(status));
      expect(outcome.result.ok).toBe(true);
      expect(outcome.result.id).toBe('hyperframes-telemetry');
      expect(outcome.result.detail).toContain('HYPERFRAMES_NO_TELEMETRY');
      expect(outcome.finding).toBeUndefined();
    });

    const failing = await checkHyperframesTelemetry(() =>
      Promise.resolve({ enabled: true, source: 'config' }),
    );
    expect(failing.result.ok).toBe(false);
    expect(failing.finding?.severity).toBe('error');
  });

  it('passes the P5.00 command-table check against the pinned CLI and parity ledger', async () => {
    await withHeavyProcessGuards(async (runGuarded) => {
      const script = join(REPO_ROOT, 'scripts/parity/hyperframes-commands.mjs');
      const result = await runGuarded(process.execPath, [script], {
        cwd: REPO_ROOT,
        env: hyperframesOfflineEnv(),
        timeoutMs: 120_000,
        memoryMb: 2048,
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toMatch(/all \d+ pinned HyperFrames commands have a parity row/);
    });
  });
});
