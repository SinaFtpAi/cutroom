/**
 * Metric extraction and baseline comparison for the Cutwright skill evals
 * (P14.11). The numbers a release must not fall below are success rate,
 * command count, findings hit and minutes per task and CLI.
 */

/** Regex matching a registered Cutwright finding code in agent output. */
const FINDING_CODE_PATTERN = /CR-[EWI]\d{4}/gu;

/** Regex matching one tool command invocation in JSON event lines. */
const COMMAND_EVENT_PATTERNS = [
  /"command"\s*:\s*"[^"]+"/gu,
  /"type"\s*:\s*"exec_command"/gu,
  /"tool"\s*:\s*"(?:Bash|bash|run_command|shell)"/gu,
];

/**
 * Counts distinct finding codes mentioned in one agent transcript.
 *
 * @param {string} transcript - Captured JSON event stream or text output.
 * @returns {{count: number, codes: string[]}} Distinct findings hit.
 */
export function countFindings(transcript) {
  const codes = new Set(transcript.match(FINDING_CODE_PATTERN) ?? []);
  return { count: codes.size, codes: [...codes].sort() };
}

/**
 * Counts command or shell tool events in one agent transcript. JSON event
 * records expose a command field per tool call; when a CLI emits plain
 * text, each JSON event line that names a command counts once.
 *
 * @param {string} transcript - Captured JSON event stream or text output.
 * @returns {number} Command event count.
 */
export function countCommands(transcript) {
  let total = 0;
  for (const line of transcript.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) continue;
    for (const pattern of COMMAND_EVENT_PATTERNS) {
      pattern.lastIndex = 0;
      const matches = trimmed.match(pattern);
      if (matches !== null) total += matches.length;
    }
  }
  return total;
}

/**
 * Rounds elapsed milliseconds to minutes with two decimals for stable
 * baseline records.
 *
 * @param {number} elapsedMs - Wall time in milliseconds.
 * @returns {number} Minutes rounded to 0.01.
 */
export function elapsedMinutes(elapsedMs) {
  return Math.round((elapsedMs / 60_000) * 100) / 100;
}

/**
 * Aggregates per-task run results into one baseline record.
 *
 * @param {{cli: string, taskId: string, success: boolean, commands: number, findingsHit: number, minutes: number}[]} rows - Run rows.
 * @param {string} generatedAt - ISO timestamp.
 * @returns {Record<string, unknown>} Baseline JSON object.
 */
export function aggregateBaseline(rows, generatedAt) {
  const perCli = {};
  for (const row of rows) {
    if (perCli[row.cli] === undefined) {
      perCli[row.cli] = { tasks: {}, successRate: 0, commands: 0, findingsHit: 0, minutes: 0 };
    }
    const entry = perCli[row.cli];
    entry.tasks[row.taskId] = {
      success: row.success,
      commands: row.commands,
      findingsHit: row.findingsHit,
      minutes: row.minutes,
    };
    entry.commands += row.commands;
    entry.findingsHit += row.findingsHit;
    entry.minutes = Math.round((entry.minutes + row.minutes) * 100) / 100;
  }
  for (const entry of Object.values(perCli)) {
    const taskResults = Object.values(entry.tasks);
    const passed = taskResults.filter((task) => task.success).length;
    entry.successRate =
      taskResults.length === 0 ? 0 : Math.round((passed / taskResults.length) * 100) / 100;
  }
  return { version: 1, status: 'measured', generatedAt, clis: perCli };
}

/**
 * Per-task metrics where a larger value is worse, with their report labels.
 * Success has the opposite direction: falling from pass to fail is a
 * regression.
 */
const LOWER_IS_BETTER_METRICS = [
  { key: 'commands', label: 'commands' },
  { key: 'findingsHit', label: 'findings hit' },
  { key: 'minutes', label: 'minutes' },
];

/**
 * Checks a measured run against a stored baseline. A baseline whose status
 * is not `measured` names a gap ruling and is not enforced; a measured
 * baseline fails when a task passed before and failed now, when an overall
 * CLI success rate falls, or when a recorded per-task command count,
 * findings-hit count or minutes rise above the baseline.
 *
 * @param {Record<string, unknown>} baseline - Stored baseline JSON.
 * @param {{cli: string, taskId: string, success: boolean, commands?: number, findingsHit?: number, minutes?: number}[]} rows - Current run rows.
 * @returns {{ok: boolean, failures: string[]}} Comparison result.
 */
export function compareBaseline(baseline, rows) {
  if (baseline.status !== 'measured') {
    return {
      ok: false,
      failures: [`Baseline is not measured: status=${String(baseline.status)}.`],
    };
  }
  const failures = [];
  const clis = baseline.clis ?? {};
  for (const [cli, stored] of Object.entries(clis)) {
    const currentRows = rows.filter((row) => row.cli === cli);
    if (currentRows.length === 0) {
      failures.push(`CLI ${cli} is in the baseline but did not run.`);
      continue;
    }
    const storedTasks = stored.tasks ?? {};
    for (const [taskId, storedResult] of Object.entries(storedTasks)) {
      const current = currentRows.find((row) => row.taskId === taskId);
      if (current === undefined) {
        failures.push(`Task ${taskId} ran on ${cli} before and did not run now.`);
      } else {
        if (storedResult.success === true && current.success === false) {
          failures.push(`Task ${taskId} regressed from pass to fail on ${cli}.`);
        }
        for (const metric of LOWER_IS_BETTER_METRICS) {
          const storedValue = storedResult[metric.key];
          if (typeof storedValue !== 'number' || !Number.isFinite(storedValue)) {
            failures.push(`Baseline task ${taskId} on ${cli} has no recorded ${metric.label}.`);
            continue;
          }
          const currentValue = current[metric.key];
          if (typeof currentValue !== 'number' || !Number.isFinite(currentValue)) {
            failures.push(`Task ${taskId} on ${cli} is missing current ${metric.label}.`);
          } else if (currentValue > storedValue) {
            failures.push(
              `Task ${taskId} on ${cli} ${metric.label} regressed from ${String(storedValue)} to ${String(currentValue)}.`,
            );
          }
        }
      }
    }
    const passed = currentRows.filter((row) => row.success).length;
    const rate = passed / currentRows.length;
    if (rate < Number(stored.successRate ?? 0)) {
      failures.push(
        `CLI ${cli} success rate ${rate.toFixed(2)} fell below baseline ${String(stored.successRate)}.`,
      );
    }
  }
  return { ok: failures.length === 0, failures };
}
