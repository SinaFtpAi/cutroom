#!/usr/bin/env node
/**
 * Skill command tester (task P11.10, `plan/skills.md`).
 *
 * Extracts fenced `cutwright ...` commands from each skill `SKILL.md` and
 * `references/*.md`, then runs each from `examples/` with `--json` added.
 * A non-zero exit fails unless the line ends with `# expect-fail`, which
 * instead asserts failure. Exits 0 only when every command behaves as its
 * line promises.
 *
 * Usage: node scripts/test-skills.mjs [--skills <dir>] [--examples <dir>] [--bin <path>]
 *
 * The path flags let tests point the checker at scratch skills, examples and
 * a fake CLI; CI uses the repository defaults.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, delimiter, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Repository root, derived from this script's location (`scripts/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Inline marker on a skill command line that promises a non-zero exit. */
const EXPECT_FAIL_SUFFIX = '# expect-fail';

/**
 * Upper bound for one command so a long-running skill line cannot hang CI;
 * the longest documented local command (`check`) has a 20 s budget.
 */
const COMMAND_TIMEOUT_MS = 120_000;

/** Maximum output characters shown per failing command in the report. */
const MAX_DETAIL_CHARS = 2_000;

/**
 * Recursively collect `SKILL.md` files and direct `*.md` children of a
 * `references/` folder in stable order; generated reference trees and
 * `skills/INDEX.md` are not command examples.
 *
 * @param {string} directory - Folder to walk.
 * @returns {string[]} Matching absolute file paths.
 */
function collectSkillFiles(directory) {
  const files = [];
  const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
  for (const entry of entries) {
    const entryPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectSkillFiles(entryPath));
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith('.md')) {
      continue;
    }
    const parentName = basename(dirname(entryPath));
    if (entry.name === 'SKILL.md' || parentName === 'references') {
      files.push(entryPath);
    }
  }
  return files;
}

/**
 * Parse fenced code blocks and extract lines that invoke `cutwright`.
 *
 * @param {string} markdown - Markdown document text.
 * @param {string} file - Display path used in failure reports.
 * @returns {{file: string, line: number, command: string, expectFailure: boolean}[]} Extracted commands.
 */
export function extractSkillCommands(markdown, file) {
  const commands = [];
  /** @type {{character: string, length: number} | null} */
  let fence = null;
  const lines = markdown.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (fence === null) {
      const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
      if (opening !== null) {
        const marker = opening[1] ?? '';
        fence = { character: marker[0] ?? '', length: marker.length };
      }
      continue;
    }
    const closing = /^ {0,3}(`{3,}|~{3,})\s*$/u.exec(line);
    if (closing !== null) {
      const marker = closing[1] ?? '';
      if (marker[0] === fence.character && marker.length >= fence.length) {
        fence = null;
        continue;
      }
    }
    const trimmed = line.trim();
    if (!/^cutwright(?:\s|$)/u.test(trimmed)) {
      continue;
    }
    let command = trimmed;
    let expectFailure = false;
    if (command.endsWith(EXPECT_FAIL_SUFFIX)) {
      expectFailure = true;
      command = command.slice(0, -EXPECT_FAIL_SUFFIX.length).trimEnd();
    }
    commands.push({ file, line: index + 1, command, expectFailure });
  }
  return commands;
}

/**
 * Whether `command` already has a standalone `--json` token outside quotes
 * and shell comments; quoted report text such as `"mention --json"` is data.
 *
 * @param {string} command - Shell command line.
 * @returns {boolean} True when the flag is already present.
 */
function commandHasJsonFlag(command) {
  let quote = null;
  for (let index = 0; index < command.length; index += 1) {
    const character = command[index] ?? '';
    if (quote !== null) {
      if (quote === '"' && character === '\\') {
        index += 1;
        continue;
      }
      if (character === quote) {
        quote = null;
      }
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      continue;
    }
    if (character === '#' && (index === 0 || /\s/u.test(command[index - 1] ?? ''))) {
      break;
    }
    if (command.startsWith('--json', index)) {
      const before = command[index - 1];
      const after = command[index + '--json'.length];
      if (
        (before === undefined || /\s/u.test(before)) &&
        (after === undefined || /\s/u.test(after))
      ) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Add `--json` after the `cutwright` program word unless the command already
 * passes it; placing it there keeps pipes and quoted arguments valid.
 *
 * @param {string} command - Extracted shell command line.
 * @returns {string} The command guaranteed to request JSON output.
 */
export function withJsonFlag(command) {
  if (commandHasJsonFlag(command)) {
    return command;
  }
  return command.replace(/^cutwright(?=\s|$)/u, 'cutwright --json');
}

/**
 * Run one command from the examples folder with the selected CLI first on
 * `PATH`, so `cutwright` exercises the workspace binary, not a global install.
 *
 * @param {string} command - Command line to execute.
 * @param {{examplesDir: string, binPath: string}} options - Run folders and CLI path.
 * @returns {import('node:child_process').SpawnSyncReturns<string>} Spawn result.
 */
function runSkillCommand(command, options) {
  const binDirectory = dirname(options.binPath);
  const existingPath = process.env.PATH ?? '';
  const pathValue =
    existingPath === '' ? binDirectory : `${binDirectory}${delimiter}${existingPath}`;
  return spawnSync('bash', ['-c', withJsonFlag(command)], {
    cwd: options.examplesDir,
    env: { ...process.env, PATH: pathValue },
    encoding: 'utf8',
    timeout: COMMAND_TIMEOUT_MS,
  });
}

/**
 * Format the failure report for one command, or null when it behaved as
 * marked.
 *
 * @param {{file: string, line: number, command: string, expectFailure: boolean}} entry - Extracted command.
 * @param {import('node:child_process').SpawnSyncReturns<string>} result - Spawn result.
 * @returns {string | null} Failure text, or null on the expected outcome.
 */
function failureFor(entry, result) {
  const location = `${entry.file}:${entry.line}`;
  if (result.error !== undefined) {
    return `${location}: ${entry.command} could not run: ${result.error.message}`;
  }
  if (result.status === null) {
    const signal = result.signal ?? 'unknown signal';
    return `${location}: ${entry.command} stopped without an exit code (${signal})`;
  }
  if (entry.expectFailure) {
    if (result.status !== 0) {
      return null;
    }
    return `${location}: ${entry.command} exited 0 but is marked ${EXPECT_FAIL_SUFFIX}.`;
  }
  if (result.status === 0) {
    return null;
  }
  const detail = [result.stderr.trim(), result.stdout.trim()]
    .filter((text) => text !== '')
    .join('\n')
    .slice(0, MAX_DETAIL_CHARS);
  const indentedDetail = detail
    .split('\n')
    .map((line) => `    ${line}`)
    .join('\n');
  return (
    `${location}: ${entry.command} failed with exit ${String(result.status)}.` +
    (indentedDetail === '' ? '' : `\n${indentedDetail}`)
  );
}

/**
 * Parse optional path flags against repository defaults; a flag without a
 * value fails rather than checking the wrong tree in silence.
 *
 * @param {readonly string[]} args - Process arguments.
 * @returns {{skillsDir: string, examplesDir: string, binPath: string}} Resolved paths.
 */
function parseOptions(args) {
  const options = {
    skillsDir: resolve(join(repoRoot, 'skills')),
    examplesDir: resolve(join(repoRoot, 'examples')),
    binPath: resolve(join(repoRoot, 'packages', 'cli', 'bin', 'cutwright')),
  };
  const optionFlag = {
    '--skills': 'skillsDir',
    '--examples': 'examplesDir',
    '--bin': 'binPath',
  };
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index] ?? '';
    const optionKey = optionFlag[flag];
    if (optionKey === undefined) {
      throw new Error(`unknown argument ${flag}`);
    }
    const value = args[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`${flag} needs a value after it`);
    }
    options[optionKey] = resolve(value);
    index += 1;
  }
  return options;
}

/** CLI entry point: extract every skill command, run it, and report results. */
function main() {
  try {
    const options = parseOptions(process.argv.slice(2));
    if (!existsSync(options.skillsDir) || !statSync(options.skillsDir).isDirectory()) {
      throw new Error(`skills directory not found: ${options.skillsDir}`);
    }
    if (!existsSync(options.examplesDir) || !statSync(options.examplesDir).isDirectory()) {
      throw new Error(`examples directory not found: ${options.examplesDir}`);
    }
    if (!existsSync(options.binPath) || !statSync(options.binPath).isFile()) {
      throw new Error(`cutwright binary not found: ${options.binPath}`);
    }
    const skillFiles = collectSkillFiles(options.skillsDir);
    const skillParent = dirname(options.skillsDir);
    const commands = [];
    for (const filePath of skillFiles) {
      const displayPath = relative(skillParent, filePath).split(sep).join('/');
      commands.push(...extractSkillCommands(readFileSync(filePath, 'utf8'), displayPath));
    }
    if (commands.length === 0) {
      console.error(
        `skill commands: no fenced cutwright commands found in ${options.skillsDir} ` +
          '(looked for SKILL.md and references/*.md)',
      );
      process.exitCode = 1;
      return;
    }
    const failures = [];
    for (const entry of commands) {
      const failure = failureFor(entry, runSkillCommand(entry.command, options));
      if (failure !== null) {
        failures.push(failure);
      }
    }
    if (failures.length > 0) {
      console.error(`skill commands: ${String(failures.length)} failed:`);
      for (const failure of failures) {
        console.error(failure);
      }
      process.exitCode = 1;
      return;
    }
    const expectedFailures = commands.filter((entry) => entry.expectFailure).length;
    const suffix =
      expectedFailures === 0 ? '' : ` (${String(expectedFailures)} marked ${EXPECT_FAIL_SUFFIX})`;
    console.log(
      `skill commands: ${String(commands.length)} commands in ` +
        `${String(skillFiles.length)} files passed${suffix}`,
    );
  } catch (error) {
    console.error(`test-skills: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

const invokedScriptPath = process.argv[1];
if (
  invokedScriptPath !== undefined &&
  resolve(invokedScriptPath) === fileURLToPath(import.meta.url)
) {
  main();
}
