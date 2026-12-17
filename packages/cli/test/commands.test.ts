import { describe, expect, expectTypeOf, it } from 'vitest';

import type { CliCommand, ExitCode } from '../src/index.js';
import { COMMANDS, EXIT_CODES, GLOBAL_FLAGS } from '../src/index.js';

/**
 * Finds one command entry by its leaf name (subcommands use a space, for
 * example `blocks list`), failing the test if it is absent.
 *
 * @param name - Leaf command name to look up.
 * @returns The matching command entry.
 */
function commandNamed(name: string): CliCommand {
  const command = COMMANDS.find((candidate) => candidate.name === name);
  expect(command, `a commands.ts entry named ${name}`).toBeDefined();
  if (command === undefined) {
    throw new Error(`missing command entry ${name}`);
  }
  return command;
}

/**
 * Returns the flag entry for one command, failing the test if it is absent.
 *
 * @param command - Command entry holding the flag.
 * @param flagName - Flag spelling, for example `--jobs`.
 * @returns The matching flag entry.
 */
function flagNamed(command: CliCommand, flagName: string) {
  const flag = command.flags.find((candidate) => candidate.name === flagName);
  expect(flag, `flag ${flagName} on ${command.name}`).toBeDefined();
  if (flag === undefined) {
    throw new Error(`missing flag ${flagName} on ${command.name}`);
  }
  return flag;
}

describe('@cutwright/cli command data (architecture section 7)', () => {
  it('lists every frozen command name, including leaf subcommands', () => {
    const names = COMMANDS.map((command) => command.name);
    const expected = [
      'init',
      'new',
      'doctor',
      'lint',
      'check',
      'plan',
      'run',
      'render',
      'picks',
      'review',
      'preview',
      'stills',
      'preset explain',
      'schema',
      'blocks list',
      'blocks lint',
      'blocks add',
      'blocks new',
      'blocks search',
      'blocks check',
      'blocks dev',
      'cache stats',
      'cache prune',
      'cache verify',
      'qa',
      'export-timeline',
      'migrate',
      'mcp',
      'sound search',
      'sound fetch',
      'reference fetch',
      'reference measure',
      'broll index',
      'broll search',
      'report',
      'issues list',
      'issues show',
      'bench',
      'gpu submit',
      'gpu status',
      'gpu drain',
      'db migrate',
      'db status',
      'serve',
      'user add',
      'user list',
      'user password',
      'station status',
      'station approve',
      'station note',
      'worker',
      'sync push',
      'sync pull',
      'pull',
      'push',
      'export',
      'import',
      'project new',
      'project list',
      'project members',
      'skills install',
      'skills check',
      'skills list',
      'action',
      'issues audit',
      'issues close',
    ];
    expect(names).toEqual(expected);
  });

  it('records the bench node, engine and fixture filter flags', () => {
    const bench = commandNamed('bench');
    expect(flagNamed(bench, '--node').takesValue).toBe(true);
    expect(flagNamed(bench, '--node').valueName).toBe('<kind>');
    expect(flagNamed(bench, '--engine').valueName).toBe('<name>');
    expect(flagNamed(bench, '--fixture').valueName).toBe('<id>');
  });

  it('records the doctor --fix flag as a boolean flag', () => {
    const doctor = flagNamed(commandNamed('doctor'), '--fix');
    expect(doctor.takesValue).toBe(false);
  });

  it('records check, plan and run flags with their value shapes', () => {
    expect(flagNamed(commandNamed('check'), '--at').takesValue).toBe(true);
    expect(flagNamed(commandNamed('check'), '--at').multiple).toBe(true);
    expect(flagNamed(commandNamed('check'), '--snapshots').takesValue).toBe(false);
    expect(flagNamed(commandNamed('plan'), '--explain').takesValue).toBe(false);
    expect(flagNamed(commandNamed('plan'), '--target').valueName).toBe('<node|asset>');

    const run = commandNamed('run');
    expect(flagNamed(run, '--until').takesValue).toBe(true);
    expect(flagNamed(run, '--from').takesValue).toBe(true);
    expect(flagNamed(run, '--force').takesValue).toBe(true);
    expect(flagNamed(run, '--jobs').valueName).toBe('N');
    expect(flagNamed(run, '--no-cache').takesValue).toBe(false);
    // Task P8.08 (audit #5b M4): the render profile flag on run.
    expect(flagNamed(run, '--profile').choices).toEqual(['draft', 'final']);
    expect(flagNamed(run, '--profile').valueName).toBe('<profile>');
  });

  it('records render layer choices and the cache prune flags', () => {
    expect(flagNamed(commandNamed('render'), '--layer').choices).toEqual([
      'back',
      'front',
      'wall',
      'full',
    ]);
    expect(flagNamed(commandNamed('render'), '--frames').valueName).toBe('a-b');
    // Task P8.08 (audit #5b M4): the render profile flag on render.
    expect(flagNamed(commandNamed('render'), '--profile').choices).toEqual(['draft', 'final']);
    expect(flagNamed(commandNamed('migrate'), '--force').takesValue).toBe(false);
    const prune = commandNamed('cache prune');
    expect(flagNamed(prune, '--max-size').valueName).toBe('20G');
    expect(flagNamed(prune, '--yes').takesValue).toBe(false);
  });

  it('records the gate, preview, picks and format flags', () => {
    for (const flagName of ['--open', '--read', '--status']) {
      expect(flagNamed(commandNamed('picks'), flagName).takesValue).toBe(false);
    }
    for (const flagName of ['--open', '--status', '--stop']) {
      expect(flagNamed(commandNamed('review'), flagName).takesValue).toBe(false);
    }
    for (const flagName of ['--status', '--stop', '--list']) {
      expect(flagNamed(commandNamed('preview'), flagName).takesValue).toBe(false);
    }
    expect(flagNamed(commandNamed('stills'), '--at').takesValue).toBe(true);
    expect(flagNamed(commandNamed('stills'), '--at').multiple).toBe(true);
    expect(flagNamed(commandNamed('preset explain'), '--key').valueName).toBe('<keyPath>');
    expect(flagNamed(commandNamed('export-timeline'), '--format').choices).toEqual([
      'otio',
      'edl',
      'fcpxml',
    ]);
  });

  it('records the worker pool choices and slot count', () => {
    const worker = commandNamed('worker');
    expect(flagNamed(worker, '--pool').choices).toEqual(['heavy', 'render', 'light', 'agent']);
    expect(flagNamed(worker, '--slots').valueName).toBe('N');
  });

  it('records the frozen --dry-run flag on both db commands', () => {
    for (const name of ['db migrate', 'db status']) {
      expect(flagNamed(commandNamed(name), '--dry-run').takesValue).toBe(false);
    }
  });

  it('records the frozen project new and members shapes', () => {
    expect(commandNamed('project new').args).toBe('<name>');
    const members = commandNamed('project members');
    expect(members.args).toBe('<project>');
    const add = flagNamed(members, '--add');
    expect(add.takesValue).toBe(true);
    expect(add.valueName).toBe('<user>');
    const role = flagNamed(members, '--role');
    expect(role.takesValue).toBe(true);
    expect(role.choices).toEqual(['owner', 'approver', 'operator', 'viewer']);
  });

  it('records the frozen global flags', () => {
    expect(GLOBAL_FLAGS.map((flag) => flag.name)).toEqual([
      '--json',
      '--quiet',
      '--debug',
      '--no-color',
      '--workspace',
    ]);
    const workspace = GLOBAL_FLAGS.find((flag) => flag.name === '--workspace');
    expect(workspace?.takesValue).toBe(true);
    expect(workspace?.valueName).toBe('<dir>');
  });

  it('records the frozen exit codes', () => {
    expect(EXIT_CODES).toEqual({
      success: 0,
      findingsError: 1,
      usageError: 2,
      humanGateWaiting: 3,
      interrupted: 130,
    });
    expectTypeOf<ExitCode>().toEqualTypeOf<0 | 1 | 2 | 3 | 130>();
  });
});
