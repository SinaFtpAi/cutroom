#!/usr/bin/env node
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

import { buildAgentCommand, installSkillsForAgent, runFreshAgent } from './adapters.mjs';
import { gradeTask } from './graders.mjs';
import {
  aggregateBaseline,
  compareBaseline,
  countCommands,
  countFindings,
  elapsedMinutes,
} from './metrics.mjs';
import { applyReferenceSolution } from './reference.mjs';
import { prepareTaskWorkspace, REPO_ROOT } from './setup.mjs';

/**
 * Command-line entry point for the Cutroom skill evals (P14.11).
 *
 * Modes:
 * - `--list`: print the task catalogue.
 * - `--reference`: check every grader fails on the seeded workspace,
 *   apply the reference solution, then check every grader passes.
 * - `--cli <name>`: run fresh agents on the named CLI(s) and grade results.
 *
 * Usage:
 *   node evals/skills/harness/run.mjs --list
 *   node evals/skills/harness/run.mjs --reference [--task <id>] [--json]
 *   node evals/skills/harness/run.mjs --cli opencode --cli codex [--task <id>]
 */

/** Cutroom CLI binary used to materialize the demo workspace and install skills. */
const CUTROOM_BIN = join(REPO_ROOT, 'packages', 'cli', 'bin', 'cutroom');

/**
 * Reads and validates the task catalogue.
 *
 * @returns {{id: string, title: string, skill: string, tags: string[], setup: string, grader: string, prompt: string}[]} Tasks.
 */
export function loadTasks() {
  const path = join(REPO_ROOT, 'evals', 'skills', 'tasks', 'tasks.json');
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(parsed.tasks)) {
    throw new Error('tasks.json must hold a tasks array.');
  }
  return parsed.tasks;
}

/**
 * Builds one fresh base demo workspace for a run.
 *
 * @param {string} root - Scratch root that holds the base workspace.
 * @returns {string} Base workspace folder.
 */
export function materializeBaseWorkspace(root) {
  const base = join(root, 'base-workspace');
  rmSync(base, { recursive: true, force: true });
  const result = spawnSync(CUTROOM_BIN, ['--json', 'init', '--demo', base], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 180_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(`cutroom init --demo failed: ${result.stdout}${result.stderr}`);
  }
  return base;
}

/**
 * Parses CLI arguments without a dependency.
 *
 * @param {string[]} args - Process arguments.
 * @returns {Record<string, unknown>} Parsed options.
 */
function parseArgs(args) {
  const options = {
    tasks: [],
    clis: [],
    cliBins: {},
    json: false,
    list: false,
    reference: false,
    model: undefined,
    workspaceRoot: undefined,
    results: undefined,
    timeoutMin: 30,
    baseline: undefined,
    emitBaseline: undefined,
  };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? '';
    const value = () => {
      const next = args[index + 1];
      if (next === undefined) throw new Error(`${arg} needs a value.`);
      index += 1;
      return next;
    };
    if (arg === '--task') options.tasks.push(value());
    else if (arg === '--cli') options.clis.push(value());
    else if (arg === '--cli-bin') {
      const pair = value();
      const [name, path] = pair.split('=');
      if (name === undefined || path === undefined) throw new Error('--cli-bin takes name=path.');
      options.cliBins[name] = path;
    } else if (arg === '--model') options.model = value();
    else if (arg === '--workspace-root') options.workspaceRoot = value();
    else if (arg === '--results') options.results = value();
    else if (arg === '--timeout-min') options.timeoutMin = Number(value());
    else if (arg === '--baseline') options.baseline = value();
    else if (arg === '--emit-baseline') options.emitBaseline = value();
    else if (arg === '--json') options.json = true;
    else if (arg === '--list') options.list = true;
    else if (arg === '--reference') options.reference = true;
    else throw new Error(`Unknown argument ${arg}`);
  }
  return options;
}

/**
 * Selects tasks requested by `--task`, failing on unknown ids.
 *
 * @param {ReturnType<typeof loadTasks>} tasks - All tasks.
 * @param {string[]} selected - Requested ids.
 * @returns {ReturnType<typeof loadTasks>} Selected tasks.
 */
function selectTasks(tasks, selected) {
  if (selected.length === 0) return tasks;
  const unknown = selected.filter((id) => !tasks.some((task) => task.id === id));
  if (unknown.length > 0) throw new Error(`Unknown task id(s): ${unknown.join(', ')}`);
  return tasks.filter((task) => selected.includes(task.id));
}

/**
 * Runs the reference self-test mode: every grader must fail on its seeded
 * workspace and pass after the reference solution.
 *
 * @param {ReturnType<typeof loadTasks>} tasks - Selected tasks.
 * @param {string} root - Scratch root.
 * @returns {Promise<{rows: object[], ok: boolean}>} Rows and overall status.
 */
async function runReferenceMode(tasks, root, quiet) {
  const base = materializeBaseWorkspace(root);
  const rows = [];
  let ok = true;
  for (const task of tasks) {
    const workspace = join(root, `ref-${task.id}`);
    prepareTaskWorkspace(base, workspace, task.setup);
    const before = gradeTask(task.grader, workspace);
    applyReferenceSolution(task.id, workspace);
    const after = gradeTask(task.grader, workspace);
    const row = {
      mode: 'reference',
      taskId: task.id,
      beforeOk: before.ok,
      afterOk: after.ok,
      beforeFailed: before.checks
        .filter((rowCheck) => !rowCheck.ok)
        .map((rowCheck) => rowCheck.name),
      afterFailed: after.checks
        .filter((rowCheck) => !rowCheck.ok)
        .map((rowCheck) => ({ ...rowCheck })),
    };
    if (before.ok || !after.ok) ok = false;
    rows.push(row);
    if (!quiet) {
      const verdict = before.ok ? 'BAD-PASS-BEFORE' : after.ok ? 'PASS' : 'FAIL';
      console.log(`${task.id}: ${verdict}`);
      if (!after.ok) {
        for (const failed of row.afterFailed) {
          console.log(`  - ${failed.name}${failed.detail ? `: ${failed.detail}` : ''}`);
        }
      }
    }
  }
  return { rows, ok };
}

/**
 * Runs fresh agent CLIs against selected tasks and grades each result.
 *
 * @param {ReturnType<typeof loadTasks>} tasks - Selected tasks.
 * @param {string} root - Scratch root.
 * @param {Record<string, unknown>} options - Parsed CLI options.
 * @returns {Promise<{rows: object[], results: object[], ok: boolean}>} Rows, results, status.
 */
async function runAgentMode(tasks, root, options) {
  if (options.clis.length === 0) {
    throw new Error('Pass at least one --cli (opencode, codex, claude, agy) or use --reference.');
  }
  const base = materializeBaseWorkspace(root);
  const resultsDir = options.results === undefined ? undefined : resolve(options.results);
  if (resultsDir !== undefined) mkdirSync(resultsDir, { recursive: true });
  const rows = [];
  const results = [];
  for (const cli of options.clis) {
    for (const task of tasks) {
      const workspace = join(root, `${cli}-${task.id}`);
      prepareTaskWorkspace(base, workspace, task.setup);
      const timeoutMs = Number(options.timeoutMin) * 60_000;
      const install = installSkillsForAgent(CUTROOM_BIN, workspace, cli, timeoutMs);
      if (!install.ok) {
        rows.push({
          cli,
          taskId: task.id,
          success: false,
          commands: 0,
          findingsHit: 0,
          minutes: 0,
          exitCode: null,
          timedOut: false,
          checks: [],
          error: install.detail,
        });
        continue;
      }
      const transcriptPath =
        resultsDir === undefined ? undefined : join(resultsDir, `${cli}-${task.id}.log`);
      const run = runFreshAgent({
        cli,
        prompt: task.prompt,
        workspace,
        ...(options.cliBins[cli] === undefined ? {} : { binary: String(options.cliBins[cli]) }),
        ...(options.model === undefined ? {} : { model: String(options.model) }),
        timeoutMs,
        ...(transcriptPath === undefined ? {} : { transcriptPath }),
      });
      const transcript = `${run.stdout}\n${run.stderr}`;
      const grade = gradeTask(task.grader, workspace);
      const row = {
        cli,
        taskId: task.id,
        success: grade.ok,
        commands: countCommands(transcript),
        findingsHit: countFindings(transcript).count,
        minutes: elapsedMinutes(run.elapsedMs),
        exitCode: run.exitCode,
        timedOut: run.timedOut,
        checks: grade.checks,
        ...(run.error === '' ? {} : { error: run.error }),
      };
      rows.push(row);
      results.push(row);
      if (resultsDir !== undefined) {
        writeFileSync(
          join(resultsDir, `${cli}-${task.id}.json`),
          `${JSON.stringify(row, null, 2)}\n`,
          'utf8',
        );
      }
      if (!options.json) {
        console.log(
          `${cli} ${task.id}: ${row.success ? 'PASS' : 'FAIL'} (${row.commands} cmds, ${row.findingsHit} findings, ${row.minutes} min)`,
        );
      }
    }
  }
  let ok = rows.every((row) => row.success);
  if (options.emitBaseline !== undefined) {
    const baseline = aggregateBaseline(rows, new Date().toISOString());
    writeFileSync(
      resolve(String(options.emitBaseline)),
      `${JSON.stringify(baseline, null, 2)}\n`,
      'utf8',
    );
  }
  if (options.baseline !== undefined) {
    const baseline = JSON.parse(readFileSync(resolve(String(options.baseline)), 'utf8'));
    const comparison = compareBaseline(baseline, rows);
    if (!comparison.ok) {
      ok = false;
      for (const failure of comparison.failures) console.error(`baseline: ${failure}`);
    }
  }
  return { rows, results, ok };
}

/**
 * Main CLI entry point.
 *
 * @returns {Promise<void>} Resolves after the run and sets `process.exitCode`.
 */
async function main() {
  const options = parseArgs(process.argv.slice(2));
  const tasks = selectTasks(loadTasks(), options.tasks);
  if (options.list) {
    for (const task of tasks) {
      console.log(`${task.id}\t${task.skill}\t${task.title}`);
    }
    return;
  }
  const scratchRoot =
    options.workspaceRoot === undefined
      ? mkdtempSync(join(tmpdir(), 'cutroom-skill-evals-'))
      : resolve(String(options.workspaceRoot));
  mkdirSync(scratchRoot, { recursive: true });
  try {
    if (options.reference) {
      const { rows, ok } = await runReferenceMode(tasks, scratchRoot, Boolean(options.json));
      if (options.json) console.log(JSON.stringify({ mode: 'reference', ok, rows }, null, 2));
      process.exitCode = ok ? 0 : 1;
      return;
    }
    const { rows, ok } = await runAgentMode(tasks, scratchRoot, options);
    if (options.json) {
      console.log(
        JSON.stringify(
          {
            mode: 'agent',
            ok,
            rows: rows.map(({ checks, ...row }) => row),
          },
          null,
          2,
        ),
      );
    } else {
      const passed = rows.filter((row) => row.success).length;
      console.log(`skill evals: ${String(passed)}/${String(rows.length)} tasks passed.`);
    }
    process.exitCode = ok ? 0 : 1;
  } finally {
    if (options.workspaceRoot === undefined) {
      rmSync(scratchRoot, { recursive: true, force: true });
    }
  }
}

const invokedPath = process.argv[1];
if (
  invokedPath !== undefined &&
  resolve(invokedPath) === resolve(new URL(import.meta.url).pathname)
) {
  await main();
}

export { buildAgentCommand };
