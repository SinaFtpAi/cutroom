import { describe, expect, it } from 'vitest';

import { parseEnvelope, prepareWorkspaceBlocks, runCutroomCli, withTempDir } from './support.js';

/**
 * Parity rows for `lint`, `check` and the layout allow attributes:
 * Cutroom's block commands wrap the pinned HyperFrames passes,
 * refusing nondeterministic code, accepting intentional overflow
 * markers, and mapping a real check failure to a finding carrying the
 * HyperFrames `Fix:` line.
 */

interface RawFinding {
  code: string;
  severity: string;
  message: string;
  hint: string;
  data?: Record<string, unknown>;
}

/**
 * Reads the findings array from a parsed CLI envelope.
 *
 * @param envelope - Parsed `--json` envelope.
 * @returns The findings as narrowed records.
 */
function findingsOf(envelope: Record<string, unknown>): RawFinding[] {
  const findings = envelope.findings;
  if (!Array.isArray(findings)) {
    throw new Error('expected a findings array in the envelope');
  }
  return findings as RawFinding[];
}

describe('hyperframes parity: lint and check', () => {
  it('maps cutroom blocks lint findings for nondeterministic code', async () => {
    await withTempDir(async (workspaceDir) => {
      prepareWorkspaceBlocks(workspaceDir, ['parity/lint-bad']);
      const outcome = await runCutroomCli(['blocks', 'lint', '--json'], workspaceDir);
      expect(outcome.exitCode).toBe(1);
      const findings = findingsOf(parseEnvelope(outcome.stdout));
      const nondeterministic = findings.find((finding) => finding.message.includes('Math.random'));
      expect(nondeterministic).toBeDefined();
      expect(nondeterministic?.code).toBe('CR-E6102');
      expect(nondeterministic?.hint).toContain('seeded');
    });
  }, 300_000);

  it('passes cuts room blocks check for intentional overflow and overlap markers', async () => {
    await withTempDir(async (workspaceDir) => {
      prepareWorkspaceBlocks(workspaceDir, ['parity/layout-allowed']);
      const outcome = await runCutroomCli(
        ['blocks', 'check', 'parity/layout-allowed', '--json'],
        workspaceDir,
      );
      expect(outcome.exitCode, outcome.stdout + outcome.stderr).toBe(0);
      const findings = findingsOf(parseEnvelope(outcome.stdout));
      expect(findings.filter((finding) => finding.severity === 'error')).toEqual([]);
    });
  }, 300_000);

  it('maps a check failure to a finding with the Fix line', async () => {
    await withTempDir(async (workspaceDir) => {
      prepareWorkspaceBlocks(workspaceDir, ['parity/lint-bad']);
      const outcome = await runCutroomCli(
        ['blocks', 'check', 'parity/lint-bad', '--json'],
        workspaceDir,
      );
      expect(outcome.exitCode).toBe(1);
      const findings = findingsOf(parseEnvelope(outcome.stdout));
      const checkFinding = findings.find(
        (finding) =>
          finding.code === 'CR-E1104' &&
          finding.hint.startsWith('Fix: ') &&
          finding.data?.hyperframesCode !== undefined,
      );
      expect(checkFinding).toBeDefined();
      expect(checkFinding?.severity).toBe('error');
      expect(checkFinding?.data?.section).toBe('lint');
      expect(checkFinding?.data?.hyperframesCode).toBe('non_deterministic_code');
    });
  }, 300_000);
});
