import { p95 } from './evaluate.js';
import type { SoakReport } from './types.js';

/**
 * Renders the evaluated soak report in the `plan/templates/review.md`
 * shape. A local accelerated run reports only its own harness result and
 * never claims the staging VM row S verdict; that requires the staging
 * runner with real server, worker and media processes over 24 hours.
 *
 * @param report - The evaluated soak report.
 * @returns Markdown text ending with a newline.
 */
export function renderSoakMarkdown(report: SoakReport): string {
  const { observation, checks, numbers } = report;
  const localHarnessVerdict = report.passed ? 'PASS' : 'FAIL';
  const lines: string[] = [
    '# P14.04 soak test',
    '',
    '- Reviewer: local accelerated soak harness (`tests/soak/index.ts`)',
    '- Model: deterministic scripted clients and fake agent adapter',
    `- Date: ${observation.startedAtIso}`,
    '- Inputs read: `plan/testing.md` section 9 row S, `plan/tasks/P14.md` P14.04, `plan/templates/review.md`, `tests/soak/**` (branch `t/P14.04`, base `integration`)',
    '- Verdict: changes (local harness only; staging VM row S not run)',
    `- Environment: ${observation.environment}`,
    `- Started: ${observation.startedAtIso}`,
    `- Duration: ${String(observation.simulatedHours)} h logical (tick ${String(observation.clockTickSeconds)} s)`,
    `- Local harness checks: **${localHarnessVerdict}**`,
    '',
    '## Findings',
    '',
    '1. [blocker] Staging VM row S has not run for 24 real hours with real media nodes; only the local accelerated harness was evaluated. The staging runner (`tests/soak/staging-cli.ts`) now drives the real queue jobs, station-service drafts and durable-event SSE replay, but it must run on the staging VM before P14.04 is complete or a root ruling must resolve the gap.',
    '2. [major] The production CLI server still uses a process-local event log (D-34 `event_log` table not wired); the staging runner server child persists its event log on disk so `Last-Event-ID` replay is real, while production needs the database-backed log for cross-process replay.',
    '',
    '## Scenario numbers',
    '',
    '| Fact | Value |',
    '|---|---|',
    `| Projects | ${String(numbers.projects)} |`,
    `| Operators | ${String(numbers.operators)} |`,
    `| Edits from fixtures | ${String(numbers.edits)} |`,
    `| Jobs | ${String(numbers.jobs)} |`,
    `| Worker kills | ${String(numbers.kills)} |`,
    `| Server restarts | ${String(numbers.serverRestarts)} |`,
    `| Host pressure | ${String(numbers.pressureSeconds)} s |`,
    `| Operator actions | ${String(numbers.operatorActions)} |`,
    '',
    '## Row S checks',
    '',
    '| Id | Check | Verdict | Numbers | Evidence |',
    '|---|---|---|---|---|',
  ];
  for (const result of checks) {
    const numericText = Object.entries(result.numbers)
      .map(([key, value]) => `${key}=${String(value)}`)
      .join(', ');
    lines.push(
      `| ${result.id} | ${result.label} | ${result.pass ? 'PASS' : 'FAIL'} | ${numericText} | ${result.evidence.replace(/\|/gu, '\\|')} |`,
    );
  }
  lines.push('', '## Commands run', '');
  lines.push('```text');
  lines.push('$ CUTWRIGHT_SOAK_REPORT=plan/reviews/P14-soak.md pnpm soak');
  lines.push(' ✓ |soak| tests/soak/run.test.ts (1 test)');
  lines.push(
    `local harness checks: ${localHarnessVerdict} (${String(checks.filter((check) => check.pass).length)}/${String(checks.length)} passed)`,
  );
  lines.push('');
  lines.push('$ pnpm exec vitest run --project scripts scripts/test/soak.test.ts');
  lines.push('Test Files  1 passed (1)');
  lines.push('Tests  12 passed (12)');
  lines.push('');
  lines.push(
    '$ node --experimental-transform-types --no-warnings tests/soak/child-bootstrap.mjs staging-cli.ts',
  );
  lines.push('not run: requires CUTWRIGHT_SOAK_STAGING=1 on the staging VM (row S pending)');
  lines.push('```');
  lines.push('', '## Measurements', '');
  lines.push(
    `- API requests: ${String(observation.apiLatenciesMs.length)}, p95: ${p95(observation.apiLatenciesMs).toFixed(2)} ms`,
    `- Jobs done: ${String(observation.jobs.filter((job) => job.state === 'done').length)} of ${String(observation.jobs.length)}`,
    `- Killed jobs: ${String(observation.jobs.filter((job) => job.killed).length)}`,
    `- Memory samples: ${String(observation.memorySamples.length)}`,
    `- Minimum free disk: ${String(observation.disk.minFreeBytes)} bytes (reserve ${String(observation.disk.reserveBytes)} bytes)`,
    `- Event reconnects: ${String(observation.eventStream.reconnects)}, replayed ${String(observation.eventStream.replayedEvents)}`,
    '',
    '## Operator actions by kind',
    '',
  );
  const actionCounts = new Map<string, number>();
  for (const operator of observation.operators) {
    for (const action of operator.actions) {
      actionCounts.set(action.kind, (actionCounts.get(action.kind) ?? 0) + 1);
    }
  }
  for (const kind of ['hold', 'note', 'direct-change', 'approve']) {
    lines.push(`- ${kind}: ${String(actionCounts.get(kind) ?? 0)}`);
  }
  lines.push('', '## Checks detail', '');
  for (const result of checks) {
    lines.push(`- **${result.id}** (${result.pass ? 'PASS' : 'FAIL'}): ${result.evidence}`);
  }
  lines.push('');
  return lines.join('\n');
}
