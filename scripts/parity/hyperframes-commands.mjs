#!/usr/bin/env node
/**
 * Command-table check for the pinned HyperFrames CLI (task P5.00, D-47).
 *
 * Runs the pinned `hyperframes --help`, collects every top-level command
 * the CLI offers, and fails when a command has no row in the HyperFrames
 * section of `plan/parity.md`. A capability nobody has listed cannot be
 * lost in silence when the pin moves: add a parity row (a Cutwright home,
 * or "off" with the reason) before the new pin lands.
 *
 * Usage: node scripts/parity/hyperframes-commands.mjs [--parity <path>]
 *        [--help-text <path>]
 *
 * `--help-text` reads captured `--help` output instead of spawning the
 * CLI; `--parity` points at an alternate parity file. Both exist so the
 * failure mode is testable without touching the real ledger.
 *
 * The CLI is resolved from the pinned workspace install
 * (`packages/render/node_modules/hyperframes`), never from the network
 * or a global install: the table checked is the table we ship.
 */

import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../..');
const defaultParityPath = join(repoRoot, 'plan', 'parity.md');
const pinnedBinPath = join(
  repoRoot,
  'packages',
  'render',
  'node_modules',
  'hyperframes',
  'bin',
  'hyperframes.mjs',
);

/**
 * Extracts the top-level command names from `hyperframes --help` output.
 *
 * Command rows are indented, carry the name in the first column, and
 * are followed by at least one space and a description (or nothing).
 * The pinned renderer pads names to column 19 (`name.padEnd(19)`),
 * so a short name is followed by many spaces, an 18-character name
 * by exactly one, and a name of 19 characters or more by none at
 * all: its sentence-case description is glued straight onto the
 * name. Requiring two or more spaces therefore made any such
 * command invisible and the gate passed in silence (P5.00 review
 * regression; the longest current command, `remove-background`,
 * is 17 characters). Past the padded column the name is recovered
 * at the description's first capital letter, because command names
 * in this CLI are lowercase kebab-case and descriptions start a
 * sentence. Section headings have no indent, and the Examples
 * block starts its lines with `$`, so neither is mistaken for a
 * command even with a one-space separator. The name pattern must
 * accept every spelling a CLI may use (underscores and a leading
 * digit included): a name the parser skips is a command this gate
 * cannot see, and an unseen command passes in silence. Names are
 * de-duplicated so a command printed twice cannot inflate the count.
 *
 * @param {string} helpText - Full `--help` output.
 * @returns {string[]} Command names in the order the CLI prints them.
 */
function parseHelpCommands(helpText) {
  const commands = [];
  const seen = new Set();
  for (const line of helpText.split(/\r?\n/u)) {
    // `\s+`, not `\s{2,}`: `padEnd(19)` leaves an 18-character name
    // with a single trailing space before its description.
    const match = /^ {2,}([A-Za-z0-9][A-Za-z0-9_-]*)(?:\s+\S.*)?$/u.exec(line.trimEnd());
    let name = match?.[1];
    if (name !== undefined && name.length > 19) {
      // A name of 19+ characters gets no padding, so the captured
      // token is the name glued to the description's first word
      // (`an-extremely-long-commandDo`): the description starts at
      // the first capital letter at or past the padded column.
      // Names written in one piece (no capital at or past column
      // 19) are already whole and stay untouched.
      const gluedDescStart = name.search(/[A-Z]/u);
      if (gluedDescStart >= 19) {
        name = name.slice(0, gluedDescStart);
      }
    }
    if (name !== undefined && !seen.has(name)) {
      seen.add(name);
      commands.push(name);
    }
  }
  return commands;
}

/**
 * Collects the command names a parity row's first cell claims to cover.
 *
 * Rows group related commands in one cell, for example
 * `` `doctor`, `browser` `` or `` `layout`, `inspect`, `validate` ``.
 * Only the first cell counts: naming a command in prose elsewhere in a
 * row does not assign it a home. Parenthesised groups are stripped
 * first, because they name a command's subcommands, flags or options
 * (`` `timeline` (`move`, `trim`) ``, `` `render` (`draft`) ``), never
 * top-level homes: counting `move` there would cover a future
 * top-level `move` command that nobody listed (P5.00 review
 * regression). Commands grouped after the group still count, as in
 * `` `doctor` (…), `browser` ``.
 *
 * @param {string} parityText - Full parity ledger text.
 * @returns {Set<string>} Command names with a HyperFrames parity row.
 */
function parseParityCommands(parityText) {
  const covered = new Set();
  // Only the HyperFrames section assigns homes; the Studio tools table
  // below it names Cutwright tools, not HyperFrames commands.
  const sectionStart = parityText.indexOf('## HyperFrames');
  const sectionEnd = parityText.indexOf("## The old Studio repo's tools");
  const section =
    sectionStart === -1
      ? parityText
      : parityText.slice(sectionStart, sectionEnd === -1 ? undefined : sectionEnd);
  for (const line of section.split('\n')) {
    if (!line.startsWith('|')) {
      continue;
    }
    const firstCell = (line.split('|')[1] ?? '').replace(/\([^)]*\)/gu, '');
    // A row may show a command with its arguments (`` `capture <url>` ``);
    // the command name is the first word inside the backticks.
    for (const token of firstCell.matchAll(/`([A-Za-z0-9][A-Za-z0-9_-]*)(?:\s[^`]*)?`/gu)) {
      if (token[1] !== undefined) {
        covered.add(token[1]);
      }
    }
  }
  return covered;
}

/**
 * Runs the pinned CLI's `--help` and returns its stdout.
 *
 * @returns {Promise<string>} The help text of the pinned CLI.
 */
async function capturePinnedHelp() {
  // Telemetry stays off in every HyperFrames call Cutwright makes (C15);
  // the env switch is honoured by every pinned version this check has
  // been run against (0.10.27 and 0.10.42 both report it as the source).
  const env = {
    ...process.env,
    HYPERFRAMES_NO_TELEMETRY: '1',
    DO_NOT_TRACK: '1',
    HYPERFRAMES_NO_UPDATE_CHECK: '1',
  };
  if (existsSync(pinnedBinPath)) {
    const { stdout } = await execFileAsync(process.execPath, [pinnedBinPath, '--help'], {
      env,
      timeout: 120_000,
    });
    return stdout;
  }
  const { stdout } = await execFileAsync(
    'pnpm',
    ['--filter', '@cutwright/render', 'exec', 'hyperframes', '--help'],
    { cwd: repoRoot, env, timeout: 120_000 },
  );
  return stdout;
}

/**
 * Reads one `--parity` / `--help-text` style flag value.
 *
 * @param {readonly string[]} args - Process arguments.
 * @param {string} flag - The flag to read, including its dashes.
 * @returns {string | undefined} The flag value, when present.
 */
function readFlag(args, flag) {
  const index = args.indexOf(flag);
  if (index === -1) {
    return undefined;
  }
  const value = args[index + 1];
  // A flag without its value must fail here, not fall back to the
  // pinned CLI or the real ledger and pass against the wrong input.
  if (value === undefined || value.startsWith('--')) {
    console.error(`hyperframes-commands: ${flag} needs a value after it.`);
    process.exit(1);
  }
  return value;
}

const args = process.argv.slice(2);
const helpTextFlag = readFlag(args, '--help-text');
const helpText =
  helpTextFlag !== undefined ? readFileSync(helpTextFlag, 'utf8') : await capturePinnedHelp();
const parityPath = readFlag(args, '--parity') ?? defaultParityPath;
const parityText = readFileSync(parityPath, 'utf8');

const cliCommands = parseHelpCommands(helpText);
const coveredCommands = parseParityCommands(parityText);
const missingCommands = cliCommands.filter((command) => !coveredCommands.has(command));

if (cliCommands.length === 0) {
  console.error(
    'hyperframes-commands: no commands parsed from --help output; ' +
      'the CLI help format may have changed. Inspect `hyperframes --help` ' +
      'and update parseHelpCommands in this script.',
  );
  process.exit(1);
}

if (missingCommands.length > 0) {
  console.error(
    `hyperframes-commands: ${missingCommands.length} pinned CLI command(s) ` +
      `have no row in plan/parity.md: ${missingCommands.join(', ')}. ` +
      'Add a row with a Cutwright home or an off reason (see plan/parity.md).',
  );
  process.exit(1);
}

console.log(
  `hyperframes-commands: all ${cliCommands.length} pinned HyperFrames ` +
    `commands have a parity row in ${parityPath.replace(`${repoRoot}/`, '')}.`,
);
