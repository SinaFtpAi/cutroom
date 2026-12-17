import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildAgentCommand } from '../harness/adapters.mjs';
import { gradeTask } from '../harness/graders.mjs';
import {
  aggregateBaseline,
  compareBaseline,
  countCommands,
  countFindings,
} from '../harness/metrics.mjs';
import { applyReferenceSolution, REFERENCE_SOLUTIONS } from '../harness/reference.mjs';
import { loadTasks, materializeBaseWorkspace } from '../harness/run.mjs';
import { prepareTaskWorkspace } from '../harness/setup.mjs';

/**
 * Tests for task P14.11: the four last Cutroom skills, the skill eval
 * harness, twelve demo tasks, result-only graders, metrics and baseline
 * comparison. The suite proves every grader fails without its solution
 * and passes after it, and pins the skill graph and command tester.
 */

/** Repository root derived from this test file's location. */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/** Absolute path of the eval harness entry point. */
const runScript = join(repoRoot, 'evals', 'skills', 'harness', 'run.mjs');

/** The four skills this task owns. */
const NEW_SKILLS = [
  'cutroom-edit-youtube',
  'cutroom-clips',
  'cutroom-self-host',
  'cutroom-extensions',
];

/** Every required coverage tag the twelve tasks must include. */
const REQUIRED_TAGS = [
  'edit-reel',
  'captions',
  'block',
  'story',
  'clips',
  'format',
  'extension',
  'debug',
  'station',
  'self-host',
  'youtube',
];

/**
 * Recursively counts non-directory files under a folder.
 *
 * @param {string} directory - Folder to walk.
 * @returns {number} File count.
 */
function countFiles(directory) {
  let total = 0;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const entryPath = join(directory, entry.name);
    if (entry.isDirectory()) total += countFiles(entryPath);
    else if (entry.isFile()) total += 1;
  }
  return total;
}

test('catalogue has twelve unique demo tasks covering the skill pack', () => {
  const tasks = loadTasks();
  assert.equal(tasks.length, 12);
  const ids = tasks.map((task) => task.id);
  assert.equal(new Set(ids).size, 12);
  const tags = new Set(tasks.flatMap((task) => task.tags));
  for (const tag of REQUIRED_TAGS) {
    assert.ok(tags.has(tag), `missing cover tag ${tag}`);
  }
  const skills = new Set(tasks.map((task) => task.skill));
  for (const skill of NEW_SKILLS) {
    assert.ok(skills.has(skill), `no demo task uses ${skill}`);
  }
  for (const task of tasks) {
    assert.ok(task.prompt.length > 60, `${task.id} prompt too short`);
    assert.ok(!task.prompt.includes('plan/'), `${task.id} prompt names plan`);
    assert.ok(!task.prompt.includes('packages/'), `${task.id} prompt names source`);
    assert.ok(
      typeof REFERENCE_SOLUTIONS[task.id] === 'function',
      `${task.id} needs reference solution`,
    );
  }
});

test('the four skills are short, connected, generic and taught by live commands', () => {
  for (const skill of NEW_SKILLS) {
    const file = join(repoRoot, 'skills', skill, 'SKILL.md');
    assert.ok(existsSync(file), `${skill} missing`);
    const text = readFileSync(file, 'utf8');
    const lines = text.split(/\r?\n/u);
    assert.ok(lines.length < 150, `${skill} must stay under 150 lines, got ${lines.length}`);
    assert.match(text, new RegExp(`^name: ${skill}$`, 'mu'));
    assert.match(text, /^description: Use when /mu);
    assert.match(text, /^cutroom-version: '>=0\.1\.0'$/mu);
    assert.match(text, /^## Next$/mu);
    assert.match(text, /^## Related$/mu);
    assert.match(text, /\.\.\/cutroom\/SKILL\.md/u);
    assert.ok(!/[—–]/u.test(text), `${skill} has an em or en dash`);
    assert.ok(!/Sina|Siavash|\/home\//i.test(text), `${skill} must stay generic`);
  }
  const graph = spawnSync(process.execPath, [join(repoRoot, 'scripts/skills/graph.mjs')], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.equal(graph.status, 0, graph.stderr);
  const index = readFileSync(join(repoRoot, 'skills/INDEX.md'), 'utf8');
  for (const skill of NEW_SKILLS) {
    assert.ok(index.includes(`[${skill}](${skill}/SKILL.md)`), `${skill} missing from INDEX.md`);
  }
  const drift = spawnSync(process.execPath, [join(repoRoot, 'scripts/skills/drift.mjs')], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 120_000,
  });
  assert.equal(drift.status, 0, drift.stderr);
});

test('every fenced command in the four new skills works from examples', () => {
  const bin = join(repoRoot, 'packages', 'cli', 'bin', 'cutroom');
  for (const skill of NEW_SKILLS) {
    const markdown = readFileSync(join(repoRoot, 'skills', skill, 'SKILL.md'), 'utf8');
    const fenced = [...markdown.matchAll(/```bash\n([\s\S]*?)```/gu)].flatMap((block) =>
      (block[1] ?? '')
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter((line) => line.startsWith('cutroom ')),
    );
    for (const command of fenced) {
      assert.ok(
        !command.includes('check reel-min'),
        `${skill} should not depend on a built runtime`,
      );
      const result = spawnSync('bash', ['-c', command.replace(/^cutroom/u, `"${bin}" --json`)], {
        cwd: join(repoRoot, 'examples'),
        encoding: 'utf8',
        timeout: 120_000,
      });
      assert.equal(result.status, 0, `${skill}: ${command}\n${result.stderr}`);
    }
  }
});

test('metrics count commands, distinct findings and compare baselines', () => {
  const transcript = [
    '{"type":"tool","command":"cutroom lint foo"}',
    '{"type":"tool","command":"cutroom plan foo","output":"CR-E1101 CR-E1101"}',
    '{"type":"result","text":"Fixed CR-E5202"}',
  ].join('\n');
  assert.equal(countCommands(transcript), 2);
  assert.deepEqual(countFindings(transcript), {
    count: 2,
    codes: ['CR-E1101', 'CR-E5202'],
  });
  const baseline = aggregateBaseline(
    [
      {
        cli: 'codex',
        taskId: '01-edit-reel',
        success: true,
        commands: 3,
        findingsHit: 1,
        minutes: 2.5,
      },
      {
        cli: 'codex',
        taskId: '02-fix-caption-range',
        success: false,
        commands: 4,
        findingsHit: 2,
        minutes: 1.5,
      },
    ],
    '2026-12-17T00:00:00Z',
  );
  assert.equal(baseline.status, 'measured');
  assert.equal(baseline.clis.codex.successRate, 0.5);
  const same = compareBaseline(baseline, [
    { cli: 'codex', taskId: '01-edit-reel', success: true },
    { cli: 'codex', taskId: '02-fix-caption-range', success: false },
  ]);
  assert.equal(same.ok, true);
  const regressed = compareBaseline(baseline, [
    { cli: 'codex', taskId: '01-edit-reel', success: false },
    { cli: 'codex', taskId: '02-fix-caption-range', success: false },
  ]);
  assert.equal(regressed.ok, false);
  assert.ok(regressed.failures.some((line) => line.includes('01-edit-reel')));
  const pending = compareBaseline({ status: 'pending-fresh-agent-runs' }, []);
  assert.equal(pending.ok, false);
  assert.ok(pending.failures[0].includes('not measured'));
});

test('fresh agent adapters build one command per supported CLI', () => {
  const workspace = '/tmp/workspace';
  const opencode = buildAgentCommand('opencode', 'Do it', { binary: 'opencode', workspace });
  assert.deepEqual(opencode.args.slice(0, 2), ['run', '--standalone']);
  assert.ok(opencode.args.includes('Do it'));
  const codex = buildAgentCommand('codex', 'Do it', { binary: 'codex', workspace });
  assert.equal(codex.args[0], 'exec');
  assert.equal(codex.input, 'Do it');
  const claude = buildAgentCommand('claude', 'Do it', { binary: 'claude', workspace, model: 'm' });
  assert.equal(claude.args[0], '-p');
  assert.ok(claude.args.some((arg) => arg.includes('Bash')));
  assert.equal(claude.input, 'Do it');
  const agy = buildAgentCommand('agy', 'Do it', { binary: 'agy', workspace });
  assert.equal(agy.args[0], '-p');
});

test('every grader fails on its seeded workspace and passes after the reference solution', () => {
  const result = spawnSync(process.execPath, [runScript, '--reference', '--json'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 300_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.mode, 'reference');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.rows.length, 12);
  for (const row of parsed.rows) {
    assert.equal(
      row.beforeOk,
      false,
      `${row.taskId} grader passed without the solution: ${row.beforeFailed.join(', ')}`,
    );
    assert.equal(
      row.afterOk,
      true,
      `${row.taskId} grader failed after the solution: ${JSON.stringify(row.afterFailed)}`,
    );
  }
});

test('a grader fails an empty workspace instead of passing by absence', () => {
  const empty = mkdtempSync(join(tmpdir(), 'cutroom-eval-empty-'));
  try {
    const grade = gradeTask('edit-reel', empty);
    assert.equal(grade.ok, false);
    assert.ok(grade.checks.some((row) => !row.ok));
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test('the committed baseline names the fresh-agent gap until runs are recorded', () => {
  const baselinePath = join(repoRoot, 'evals/skills/baseline.json');
  assert.ok(existsSync(baselinePath));
  assert.ok(statSync(baselinePath).isFile());
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  assert.equal(baseline.status, 'pending-fresh-agent-runs');
  assert.match(baseline.ruling, /P14\.11/u);
  assert.ok(countFiles(join(repoRoot, 'evals/skills')) >= 10);
});

test('materializing a base workspace and applying a setup is isolated', () => {
  const root = join(process.env.TMPDIR ?? '/tmp', `cutroom-eval-test-${String(process.pid)}`);
  const base = materializeBaseWorkspace(root);
  const workspace = join(root, 'task-workspace');
  prepareTaskWorkspace(base, workspace, 'caption-range');
  assert.ok(existsSync(join(workspace, 'creators/demo-en/reels/01-language-basics/edit.yaml')));
  const prepared = readFileSync(
    join(workspace, 'creators/demo-en/reels/01-language-basics/edit.yaml'),
    'utf8',
  );
  assert.ok(prepared.includes('Three ways — on camera'));
  applyReferenceSolution('02-fix-caption-range', workspace);
  const solved = readFileSync(
    join(workspace, 'creators/demo-en/reels/01-language-basics/edit.yaml'),
    'utf8',
  );
  assert.ok(solved.includes('Three ways to sound natural on camera'));
  assert.ok(!solved.includes('—'));
});
