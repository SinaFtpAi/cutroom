import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildAgentCommand, runFreshAgent } from '../harness/adapters.mjs';
import { gradeTask } from '../harness/graders.mjs';
import {
  aggregateBaseline,
  compareBaseline,
  countCommands,
  countFindings,
} from '../harness/metrics.mjs';
import { applyReferenceSolution, REFERENCE_SOLUTIONS } from '../harness/reference.mjs';
import { loadTasks, materializeBaseWorkspace } from '../harness/run.mjs';
import { CUTWRIGHT_BIN, prepareTaskWorkspace, writeWorkspaceFile } from '../harness/setup.mjs';

/**
 * Tests for task P14.11: the four last Cutwright skills, the skill eval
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
  'cutwright-edit-youtube',
  'cutwright-clips',
  'cutwright-self-host',
  'cutwright-extensions',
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
    assert.match(text, /^cutwright-version: '>=0\.1\.0'$/mu);
    assert.match(text, /^## Next$/mu);
    assert.match(text, /^## Related$/mu);
    assert.match(text, /\.\.\/cutwright\/SKILL\.md/u);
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
  const bin = join(repoRoot, 'packages', 'cli', 'bin', 'cutwright');
  for (const skill of NEW_SKILLS) {
    const markdown = readFileSync(join(repoRoot, 'skills', skill, 'SKILL.md'), 'utf8');
    const fenced = [...markdown.matchAll(/```bash\n([\s\S]*?)```/gu)].flatMap((block) =>
      (block[1] ?? '')
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter((line) => line.startsWith('cutwright ')),
    );
    for (const command of fenced) {
      assert.ok(
        !command.includes('check reel-min'),
        `${skill} should not depend on a built runtime`,
      );
      const result = spawnSync('bash', ['-c', command.replace(/^cutwright/u, `"${bin}" --json`)], {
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
    '{"type":"tool","command":"cutwright lint foo"}',
    '{"type":"tool","command":"cutwright plan foo","output":"CR-E1101 CR-E1101"}',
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
  const sameRows = [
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
  ];
  const same = compareBaseline(baseline, sameRows);
  assert.equal(same.ok, true, same.failures.join('; '));
  const regressed = compareBaseline(baseline, [{ ...sameRows[0], success: false }, sameRows[1]]);
  assert.equal(regressed.ok, false);
  assert.ok(regressed.failures.some((line) => line.includes('01-edit-reel')));
  for (const [metric, value, label] of [
    ['commands', 5, 'commands'],
    ['findingsHit', 3, 'findings hit'],
    ['minutes', 2.6, 'minutes'],
  ]) {
    const worse = compareBaseline(baseline, [{ ...sameRows[0], [metric]: value }, sameRows[1]]);
    assert.equal(worse.ok, false, `${metric} regression must fail`);
    assert.ok(
      worse.failures.some((line) => line.includes(label) && line.includes('01-edit-reel')),
      worse.failures.join('; '),
    );
  }
  const improved = compareBaseline(baseline, [
    { ...sameRows[0], commands: 2, findingsHit: 0, minutes: 1.5 },
    sameRows[1],
  ]);
  assert.equal(improved.ok, true, improved.failures.join('; '));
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
  assert.equal(claude.input, 'Do it');
  const claudeAllowed = claude.args[claude.args.indexOf('--allowedTools') + 1] ?? '';
  const claudeAllowedRules = claudeAllowed.split(',');
  assert.ok(claudeAllowedRules.includes(`Edit(/${workspace}/**)`));
  assert.ok(claudeAllowedRules.includes(`Write(/${workspace}/**)`));
  assert.ok(!claudeAllowedRules.includes('Bash'));
  assert.ok(claudeAllowedRules.includes('Bash(cat:*)'));
  const claudeDisallowed = claude.args[claude.args.indexOf('--disallowedTools') + 1] ?? '';
  const claudeDisallowedRules = claudeDisallowed.split(',');
  assert.ok(claudeDisallowedRules.includes('Bash(git commit:*)'));
  assert.ok(claudeDisallowedRules.includes('Bash(sudo:*)'));
  assert.ok(claudeDisallowedRules.includes(`Bash(git -C ${workspace} push:*)`));
  const agy = buildAgentCommand('agy', 'Do it', { binary: 'agy', workspace });
  assert.equal(agy.args[0], '-p');
  const settingsIndex = agy.args.indexOf('--settings');
  assert.ok(settingsIndex >= 0);
  const agySettings = JSON.parse(agy.args[settingsIndex + 1] ?? '{}');
  assert.ok(agySettings.permissions.allow.includes(`read_file(${workspace})`));
  assert.ok(agySettings.permissions.allow.includes(`write_file(${workspace})`));
  assert.ok(!agySettings.permissions.allow.includes('command(*)'));
  assert.ok(agySettings.permissions.allow.includes('command(cat *)'));
  assert.ok(agySettings.permissions.deny.includes('command(git commit)'));
  assert.ok(agySettings.permissions.deny.includes('command(ssh)'));
  assert.ok(agySettings.permissions.deny.includes(`command(git -C ${workspace} push)`));
  assert.deepEqual(agySettings.trustedWorkspaces, [workspace]);
});

test('fresh agent child resolves cutwright from the checkout bin on PATH', () => {
  const root = mkdtempSync(join(tmpdir(), 'cutwright-eval-path-'));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const fakeBinary = join(root, 'fake-agent.mjs');
  writeFileSync(
    fakeBinary,
    [
      '#!/usr/bin/env node',
      "import { spawnSync } from 'node:child_process';",
      "const resolved = spawnSync('sh', ['-c', 'command -v cutwright'], { encoding: 'utf8' });",
      "process.stdout.write(`${process.env.PATH?.split(':')[0] ?? ''}\\n${resolved.stdout ?? ''}`);",
      '',
    ].join('\n'),
    'utf8',
  );
  chmodSync(fakeBinary, 0o755);
  try {
    const result = runFreshAgent({
      cli: 'codex',
      prompt: 'check path',
      workspace,
      binary: fakeBinary,
      timeoutMs: 30_000,
    });
    assert.equal(result.exitCode, 0, result.error === '' ? result.stderr : result.error);
    const [firstPath, resolved] = result.stdout.trim().split('\n');
    assert.equal(firstPath, dirname(CUTWRIGHT_BIN));
    assert.equal(resolved, CUTWRIGHT_BIN);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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
  const empty = mkdtempSync(join(tmpdir(), 'cutwright-eval-empty-'));
  try {
    const grade = gradeTask('edit-reel', empty);
    assert.equal(grade.ok, false);
    assert.ok(grade.checks.some((row) => !row.ok));
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test('sample theme reference matches Theme contract and grader rejects invalid fields or failing test', () => {
  const root = mkdtempSync(join(tmpdir(), 'cutwright-eval-theme-'));
  const packageRoot = join(root, 'extensions/sample-theme');
  try {
    applyReferenceSolution('07-sample-extension', root);
    const sourcePath = join(packageRoot, 'src/index.ts');
    const testPath = join(packageRoot, 'test/theme.test.ts');
    const source = readFileSync(sourcePath, 'utf8');
    const testText = readFileSync(testPath, 'utf8');
    assert.match(source, /\bmode\s*:\s*['"](?:light|dark)['"]/u);
    assert.match(source, /\bdefaultLanguage\s*:/u);
    assert.match(source, /\bfiles\s*:\s*\[/u);
    assert.doesNotMatch(source, /\bfile\s*:/u);
    assert.doesNotMatch(source, /\blanguage\s*:/u);
    assert.doesNotMatch(source, /\blayout\s*:/u);
    assert.match(testText, /from ['"]node:test['"]/u);
    assert.match(testText, /deepEqual\(validateTheme\(theme\), \[\]\)/u);
    const solved = gradeTask('sample-extension', root);
    assert.equal(solved.ok, true, JSON.stringify(solved.checks));

    const invalidThemeSource = [
      "import { validateTheme } from '@cutwright/extension-api';",
      "import type { CutwrightExtension, Theme } from '@cutwright/extension-api';",
      'const theme: Theme = {',
      "  name: 'acme-light',",
      '  tokens: {',
      "    'color.surface': '#ffffff',",
      "    'color.text': '#111111',",
      "    'color.accent': '#0055cc',",
      '  },',
      "  fonts: [{ family: 'Example Sans', licence: 'OFL-1.1', file: 'fonts/example.woff2' }],",
      "  language: 'fa',",
      "  layout: { direction: 'rtl' },",
      '};',
      'export const extension: CutwrightExtension = {',
      "  name: '@acme/cutwright-sample-theme',",
      "  points: ['theme'],",
      '  register(api) {',
      '    validateTheme(theme);',
      "    api.register('theme', theme);",
      '  },',
      '};',
      '',
    ].join('\n');
    writeFileSync(sourcePath, invalidThemeSource, 'utf8');
    const invalidTheme = gradeTask('sample-extension', root);
    assert.equal(invalidTheme.ok, false);
    const fieldCheck = invalidTheme.checks.find(
      (row) =>
        row.name === 'theme tokens, fonts, mode and default language match the Theme contract',
    );
    assert.equal(fieldCheck?.ok, false);

    applyReferenceSolution('07-sample-extension', root);
    writeFileSync(
      testPath,
      [
        "import { describe, expect, it } from 'vitest';",
        "import { validateTheme } from '@cutwright/extension-api';",
        "describe('sample theme', () => {",
        "  it('passes validateTheme', () => {",
        '    expect(validateTheme({})).toEqual({ ok: true, findings: [] });',
        '  });',
        '});',
        '',
      ].join('\n'),
      'utf8',
    );
    const failingTest = gradeTask('sample-extension', root);
    assert.equal(failingTest.ok, false);
    const contractCheck = failingTest.checks.find(
      (row) => row.name === 'contract test uses the declared runner and asserts empty findings',
    );
    assert.equal(contractCheck?.ok, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('theme grader resolves tokens and fonts referenced from consts', () => {
  const root = mkdtempSync(join(tmpdir(), 'cutwright-eval-theme-consts-'));
  const packageRoot = join(root, 'extensions/sample-theme');
  const buildSource = ({ tokensConst, fontsConst, tokensProp, fontsProp }) =>
    [
      "import { validateTheme } from '@cutwright/extension-api';",
      "import type { CutwrightExtension, Theme } from '@cutwright/extension-api';",
      `const ${tokensConst} = {`,
      "  'color.surface': '#ffffff',",
      "  'color.text': '#111111',",
      "  'color.accent': '#0055cc',",
      "  'layout.direction': 'rtl',",
      '};',
      `const ${fontsConst} = [`,
      "  { family: 'Example Sans', files: ['fonts/example-sans.woff2'], licence: 'OFL-1.1' },",
      '];',
      'const theme: Theme = {',
      "  name: 'acme-light',",
      "  mode: 'light',",
      `  ${tokensProp},`,
      `  ${fontsProp},`,
      "  defaultLanguage: 'fa',",
      '};',
      'export const extension: CutwrightExtension = {',
      "  name: '@acme/cutwright-sample-theme',",
      "  points: ['theme'],",
      '  register(api) {',
      '    validateTheme(theme);',
      "    api.register('theme', theme);",
      '  },',
      '};',
      '',
    ].join('\n');
  const fieldCheckName = 'theme tokens, fonts, mode and default language match the Theme contract';
  try {
    applyReferenceSolution('07-sample-extension', root);
    const sourcePath = join(packageRoot, 'src/index.ts');
    for (const variant of [
      { tokensConst: 'tokens', fontsConst: 'fonts', tokensProp: 'tokens', fontsProp: 'fonts' },
      {
        tokensConst: 'themeTokens',
        fontsConst: 'themeFonts',
        tokensProp: 'tokens: themeTokens',
        fontsProp: 'fonts: themeFonts',
      },
    ]) {
      writeFileSync(sourcePath, buildSource(variant), 'utf8');
      const graded = gradeTask('sample-extension', root);
      assert.equal(graded.ok, true, JSON.stringify(graded.checks));
    }
    // A bad value inside a referenced const must still fail the field check.
    writeFileSync(
      sourcePath,
      buildSource({
        tokensConst: 'tokens',
        fontsConst: 'fonts',
        tokensProp: 'tokens',
        fontsProp: 'fonts',
      }).replace("'color.text': '#111111'", "'color.text': '#eeeeee'"),
      'utf8',
    );
    const lowContrast = gradeTask('sample-extension', root);
    assert.equal(lowContrast.ok, false);
    const fieldCheck = lowContrast.checks.find((row) => row.name === fieldCheckName);
    assert.equal(fieldCheck?.ok, false);
    assert.match(fieldCheck?.detail ?? '', /text contrast below 4\.5/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('clips skill gives a fixture-manifest path when no clip command exists', () => {
  const skill = readFileSync(join(repoRoot, 'skills/cutwright-clips/SKILL.md'), 'utf8');
  assert.ok(skill.includes('clip-fixtures/transcript.json'));
  assert.ok(skill.includes('clip-candidates.json'));
  assert.ok(skill.includes('clips/<candidate-id>/edit.yaml'));
  assert.match(
    skill,
    /supplies an aligned transcript fixture[\s\S]*write `clip-candidates\.json`/u,
  );
  assert.match(skill, /no `make-clips` action[\s\S]*write the chosen candidate's edit/u);
});

test('task 05 grader requires one ordered segment per candidate sentence span', () => {
  const root = mkdtempSync(join(tmpdir(), 'cutwright-eval-clips-'));
  try {
    const sentences = Array.from({ length: 10 }, (_, index) => ({
      index,
      text: `Sentence ${String(index + 1)} explains one clear idea.`,
      startSeconds: index * 3,
      endSeconds: Number((index * 3 + 2.6).toFixed(2)),
    }));
    writeWorkspaceFile(
      root,
      'clip-fixtures/transcript.json',
      `${JSON.stringify({ fps: 30, segments: sentences }, null, 2)}\n`,
    );
    const candidateSentences = sentences.map((sentence) => ({
      startSeconds: sentence.startSeconds,
      endSeconds: sentence.endSeconds,
      text: sentence.text,
    }));
    const candidate = {
      id: 'short-01',
      startSeconds: 0,
      endSeconds: 29.6,
      durationSeconds: 29.6,
      score: 0.9,
      hookScore: 0.9,
      reason: 'hook=0.90, standalone=0.90, density=0.80, payoff=0.85, clarity=0.95',
      sentences: candidateSentences,
    };
    writeWorkspaceFile(
      root,
      'clip-candidates.json',
      `${JSON.stringify({ candidates: [candidate] }, null, 2)}\n`,
    );
    writeWorkspaceFile(root, 'clips/short-01/footage/host.mp4', '');
    const header = [
      'version: 1',
      'kind: reel',
      'preset: demo-en/reel',
      'title: "Sentence 1 explains one clear idea."',
      'sources:',
      '  - id: A',
      '    path: footage/host.mp4',
      'script: script.yaml',
      'takes:',
      '  from: auto',
      'segments:',
    ].join('\n');
    writeWorkspaceFile(
      root,
      'clips/short-01/edit.yaml',
      `${header}\n  - id: L01\n    source: A\n    in: 0\n    out: 29.6\nexport:\n  - reel\n`,
    );
    const mergedGrade = gradeTask('cut-clips', root);
    const mergedCheck = mergedGrade.checks.find(
      (row) => row.name === 'segments match each candidate sentence span in order',
    );
    assert.equal(mergedCheck?.ok, false);

    const perSentence = [
      header,
      ...candidateSentences.flatMap((sentence, index) => [
        `  - id: L${String(index + 1).padStart(2, '0')}`,
        '    source: A',
        `    in: ${String(sentence.startSeconds)}`,
        `    out: ${String(sentence.endSeconds)}`,
      ]),
      'export:',
      '  - reel',
      '',
    ].join('\n');
    writeWorkspaceFile(root, 'clips/short-01/edit.yaml', perSentence);
    const sentenceGrade = gradeTask('cut-clips', root);
    const sentenceCheck = sentenceGrade.checks.find(
      (row) => row.name === 'segments match each candidate sentence span in order',
    );
    assert.equal(sentenceCheck?.ok, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('self-host task is solvable from installed skills and uses the real doctor command', () => {
  const skill = readFileSync(join(repoRoot, 'skills/cutwright-self-host/SKILL.md'), 'utf8');
  const installReference = readFileSync(
    join(repoRoot, 'skills/cutwright-self-host/references/server-install.md'),
    'utf8',
  );
  const lifecycleReference = readFileSync(
    join(repoRoot, 'skills/cutwright-self-host/references/server-lifecycle.md'),
    'utf8',
  );
  const installed = `${skill}\n${installReference}\n${lifecycleReference}`;
  for (const token of [
    'cutwright_app',
    'cutwright_migrator',
    'CREATE ROLE',
    'GRANT SELECT, INSERT, UPDATE, DELETE',
    'deploy/Containerfile',
    '--profile bundled-db',
    'cutwright doctor',
    '/api/health',
    'pg_dump',
    'media-backup.log',
    'POSTGRES_PASSWORD',
    'CUTWRIGHT_DATABASE_URL',
    'CUTWRIGHT_MIGRATOR_URL',
  ]) {
    assert.ok(installed.includes(token), `self-host skill missing ${token}`);
  }
  const root = mkdtempSync(join(tmpdir(), 'cutwright-eval-self-host-'));
  try {
    applyReferenceSolution('12-self-host-plan', root);
    const plan = readFileSync(join(root, 'self-host-plan.md'), 'utf8');
    assert.match(plan, /\bcutwright doctor\b/u);
    assert.doesNotMatch(plan, /doctor --instance/u);
    const solved = gradeTask('self-host-plan', root);
    assert.equal(solved.ok, true, JSON.stringify(solved.checks));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('extensions skill describes factory.yaml loader and the workspace wiring gap', () => {
  const skill = readFileSync(join(repoRoot, 'skills/cutwright-extensions/SKILL.md'), 'utf8');
  const reference = readFileSync(
    join(repoRoot, 'skills/cutwright-extensions/references/extension-points.md'),
    'utf8',
  );
  for (const text of [skill, reference]) {
    assert.ok(text.includes('factory.yaml'));
    assert.ok(text.includes('loadExtensions'));
    assert.ok(text.includes('WorkspaceSchema'));
    assert.match(text, /no\s+`extensions`\s+key/u);
    assert.ok(text.includes('does not call `loadExtensions`'));
  }
  const combined = `${skill}\n${reference}`;
  assert.doesNotMatch(
    combined,
    /or\s+standalone\s+workspace\s+config|factory\.yaml\s+or\s+workspace\s+config/u,
  );
  assert.ok(skill.includes('layout.direction'));
  assert.ok(skill.includes('files'));
  assert.ok(skill.includes('Finding[]'));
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
  const root = join(process.env.TMPDIR ?? '/tmp', `cutwright-eval-test-${String(process.pid)}`);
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
