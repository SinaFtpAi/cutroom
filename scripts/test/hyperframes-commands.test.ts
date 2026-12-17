import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/**
 * Contract tests for the P5.00 HyperFrames command-table check
 * (`scripts/parity/hyperframes-commands.mjs`, decision D-47): the check
 * must fail, naming the command, whenever a command of the pinned CLI
 * has no row in `plan/parity.md`, and pass when every command has one.
 * The script runs against captured `--help` text and alternate parity
 * files here, so the failure modes are pinned without touching the
 * real ledger; one case runs the real pinned CLI against the real
 * ledger, which also wires the check into CI through this project
 * (`scripts/ci.sh` runs the scripts test project).
 */

/** Repository root, derived from this test file location (`scripts/test/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** Absolute path of the command-table script under test. */
const scriptPath = join(repoRoot, 'scripts/parity/hyperframes-commands.mjs');

/** Outcome of one script run, narrowed to what these tests assert on. */
interface ScriptRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Runs the command-table script with the given process arguments.
 *
 * @param args - Process arguments after the script path.
 * @param timeoutMs - Bound on the run, for the real-CLI case.
 * @returns The run outcome (exit status and captured output).
 */
function runScript(args: readonly string[], timeoutMs = 30_000): ScriptRun {
  const result = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: timeoutMs,
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

/**
 * Runs the script against synthetic `--help` text and a synthetic
 * parity ledger written to a scratch directory.
 *
 * @param helpText - Captured `--help` output to check.
 * @param parityText - Parity ledger text to check it against.
 * @returns The run outcome.
 */
function runWithInputs(helpText: string, parityText: string): ScriptRun {
  const workDir = mkdtempSync(join(tmpdir(), 'cutwright-hf-commands-'));
  try {
    const helpPath = join(workDir, 'help.txt');
    const parityPath = join(workDir, 'parity.md');
    writeFileSync(helpPath, helpText, 'utf8');
    writeFileSync(parityPath, parityText, 'utf8');
    return runScript(['--help-text', helpPath, '--parity', parityPath]);
  } finally {
    rmSync(workDir, { force: true, recursive: true });
  }
}

/** Parity ledger header shared by the synthetic cases. */
const PARITY_HEADER = '## HyperFrames\n\n| Command | Home |\n|---|---|\n';

describe('hyperframes command-table check (P5.00)', () => {
  it('passes when every command has a row, grouping and arguments included', () => {
    // Grouped commands after a parenthesised group (`browser` after
    // `doctor`'s flags) and a command shown with its arguments
    // (`capture <url>`) are real rows and must count as covered.
    const run = runWithInputs(
      '  doctor            Check system dependencies\n' +
        '  browser           Manage the browser\n' +
        '  capture           Capture a website\n',
      PARITY_HEADER +
        '| `doctor` (including `--json` readiness), `browser` | Wrapped by doctor |\n' +
        '| `capture <url>` (a website as assets) | In blocks |\n',
    );
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('all 3 pinned HyperFrames commands');
  });

  it('fails naming a command with no parity row', () => {
    const run = runWithInputs(
      '  lint              Validate a composition\n  frobnicate        Frobnicate\n',
      PARITY_HEADER + '| `lint` | blocks lint |\n',
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('frobnicate');
    expect(run.stderr).toContain('have no row in plan/parity.md');
  });

  it('regression: an uncovered underscore command fails instead of passing unseen', () => {
    // The first parser only accepted `[a-z][a-z0-9-]*` names, so a
    // command such as `foo_bar` never entered the table and the check
    // passed while reporting a smaller count. The gate exists to
    // catch exactly such a command.
    const uncovered = runWithInputs(
      '  lint              Validate a composition\n  foo_bar           Do a thing\n',
      PARITY_HEADER + '| `lint` | blocks lint |\n',
    );
    expect(uncovered.status).toBe(1);
    expect(uncovered.stderr).toContain('foo_bar');
    // The same command passes once a row names it.
    const covered = runWithInputs(
      '  lint              Validate a composition\n  foo_bar           Do a thing\n',
      PARITY_HEADER + '| `lint` | blocks lint |\n| `foo_bar` | In blocks |\n',
    );
    expect(covered.status).toBe(0);
    expect(covered.stdout).toContain('all 2 pinned HyperFrames commands');
  });

  it('regression: an 18-character command gets one padding space and is not invisible', () => {
    // The pinned renderer pads names to column 19 (`padEnd(19)`), so
    // an 18-character name is followed by exactly one space before
    // its description. A parser requiring two or more spaces never
    // saw such a command and the gate passed in silence: the
    // longest current command (`remove-background`, 17 characters)
    // left only one character of headroom.
    const eighteenChar = 'eighteen-character';
    expect(eighteenChar).toHaveLength(18);
    const helpLine = `  ${eighteenChar.padEnd(19)}Do a thing\n`;
    const uncovered = runWithInputs(
      '  lint              Validate a composition\n' + helpLine,
      PARITY_HEADER + '| `lint` | blocks lint |\n',
    );
    expect(uncovered.status).toBe(1);
    expect(uncovered.stderr).toContain(`: ${eighteenChar}.`);
    const covered = runWithInputs(
      '  lint              Validate a composition\n' + helpLine,
      PARITY_HEADER + '| `lint` | blocks lint |\n| `eighteen-character` | In blocks |\n',
    );
    expect(covered.status).toBe(0);
    expect(covered.stdout).toContain('all 2 pinned HyperFrames commands');
  });

  it('regression: a 25-character command is not invisible, separated or glued', () => {
    // At 19 characters and above `padEnd(19)` adds no space, so the
    // renderer glues a long name to its sentence-case description;
    // a one-space separator is the other form a parser must accept.
    // Either way the command must be seen under its own name, never
    // as the name glued to the description's first word.
    const longName = 'an-extremely-long-command';
    expect(longName).toHaveLength(25);
    const separatedLine = `  ${longName} Do a thing\n`;
    const gluedLine = `  ${longName.padEnd(19)}Do a thing\n`;
    for (const helpLine of [separatedLine, gluedLine]) {
      const uncovered = runWithInputs(
        '  lint              Validate a composition\n' + helpLine,
        PARITY_HEADER + '| `lint` | blocks lint |\n',
      );
      expect(uncovered.status).toBe(1);
      expect(uncovered.stderr).toContain(`: ${longName}.`);
      const covered = runWithInputs(
        '  lint              Validate a composition\n' + helpLine,
        PARITY_HEADER + '| `lint` | blocks lint |\n| `an-extremely-long-command` | In blocks |\n',
      );
      expect(covered.status).toBe(0);
      expect(covered.stdout).toContain('all 2 pinned HyperFrames commands');
    }
  });

  it('regression: a subcommand named in parentheses does not cover a top-level command', () => {
    // The first parser counted every backticked token in a row's first
    // cell, so `timeline`'s subcommands (`move`, `trim`) counted as
    // covered top-level commands. A future top-level `move` would
    // have passed with no row of its own.
    const run = runWithInputs(
      '  lint              Validate a composition\n' +
        '  move              Move a thing\n' +
        '  timeline          Print the timeline\n' +
        '  history           List history\n',
      PARITY_HEADER +
        '| `timeline` (`move`, `trim`), `history` | Inside a block only |\n' +
        '| `lint` | blocks lint |\n',
    );
    expect(run.status).toBe(1);
    expect(run.stderr).toContain(': move.');
  });

  it('counts a command printed twice in help only once', () => {
    const run = runWithInputs(
      '  lint              Validate a composition\n  lint              Validate again\n',
      PARITY_HEADER + '| `lint` | blocks lint |\n',
    );
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('all 1 pinned HyperFrames commands');
  });

  it('fails cleanly when a flag has no value', () => {
    // Without the guard, a trailing flag fell back to the pinned CLI
    // and the real ledger, checking the wrong inputs in silence.
    const run = runScript(['--help-text']);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('--help-text needs a value');
  });

  it('passes the real pinned CLI against the real parity ledger', () => {
    // This case is the CI wiring: `scripts/ci.sh` runs this project,
    // so a pin bump that adds a command without a parity row fails CI
    // instead of landing in silence.
    const run = runScript([], 120_000);
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(/all \d+ pinned HyperFrames commands have a parity row/);
  }, 180_000);
});
