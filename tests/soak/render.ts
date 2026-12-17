import { p95 } from './evaluate.js';
import type { SoakReport } from './types.js';

/**
 * Renders the evaluated soak report as the `plan/reviews/P14-soak.md`
 * markdown page. Every row S check appears with its verdict, evidence and
 * structured numbers so the numbers stay visible in the review file.
 *
 * @param report - The evaluated soak report.
 * @returns Markdown text ending with a newline.
 */
export function renderSoakMarkdown(report: SoakReport): string {
  const { observation, checks, numbers } = report;
  const lines: string[] = [
    '# P14.04 soak test',
    '',
    `- Environment: ${observation.environment}`,
    `- Started: ${observation.startedAtIso}`,
    `- Duration: ${String(observation.simulatedHours)} h logical (tick ${String(observation.clockTickSeconds)} s)`,
    `- Verdict: **${report.passed ? 'PASS' : 'FAIL'}**`,
    observation.environment === 'local-accelerated'
      ? '- Note: local accelerated harness validation; the wall-clock staging VM soak remains a separate run.'
      : '',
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
