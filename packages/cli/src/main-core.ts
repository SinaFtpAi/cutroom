import { Command } from 'commander';

import type { CliIO, CommandOutcome } from './render.js';
import {
  addGlobalOptions,
  buildContext,
  collectValues,
  mergedOptions,
  parseJobsToken,
} from './main-helpers.js';

/**
 * Registers the core CLI commands on the program.
 */
export function registerCoreCommands(
  program: Command,
  io: CliIO,
  recordOutcome: (leaf: Command, outcome: CommandOutcome) => void,
): void {
  const initCmd = new Command('init')
    .description('Create a workspace')
    .argument('[dir]', 'Folder to create the workspace in (the current folder when omitted)')
    .option('--demo', 'Seed the neutral demo workspace', false);
  addGlobalOptions(initCmd);
  initCmd.action(async (dirArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { initCommand } = await import('./commands/init.js');
    recordOutcome(
      command,
      initCommand(
        {
          ...(typeof dirArg === 'string' ? { dir: dirArg } : {}),
          ...(globals.values.demo === true ? { demo: true } : {}),
        },
        buildContext(io, globals),
      ),
    );
  });
  program.addCommand(initCmd);

  const schemaCmd = new Command('schema')
    .description('Print the JSON Schema of a user file kind')
    .argument('<kind>', 'workspace, preset, edit, block or cues');
  addGlobalOptions(schemaCmd);
  schemaCmd.action(async (kindArg: unknown, _options: unknown, command: Command) => {
    const { schemaCommand } = await import('./commands/schema.js');
    recordOutcome(command, schemaCommand({ kind: typeof kindArg === 'string' ? kindArg : '' }));
  });
  program.addCommand(schemaCmd);

  const lintCmd = new Command('lint')
    .description('Statically check a workspace, edit or file')
    .argument('[path]', 'Workspace folder, edit folder or file to check');
  addGlobalOptions(lintCmd);
  lintCmd.action(async (pathArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { lintCommand } = await import('./commands/lint.js');
    recordOutcome(
      command,
      lintCommand(typeof pathArg === 'string' ? { path: pathArg } : {}, buildContext(io, globals)),
    );
  });
  program.addCommand(lintCmd);

  const checkCmd = new Command('check')
    .description('Lint plus one browser session of runtime audits')
    .argument('[path]', 'Workspace folder, edit folder or file to check')
    .option('--at <value>', 'Frame or seconds to audit (repeatable)', collectValues, [])
    .option('--snapshots', 'Capture audit snapshot stills', false);
  addGlobalOptions(checkCmd);
  checkCmd.action(async (pathArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const atValue = globals.values.at;
    const { checkCommand } = await import('./commands/check.js');
    recordOutcome(
      command,
      await checkCommand(
        {
          ...(typeof pathArg === 'string' ? { path: pathArg } : {}),
          at: Array.isArray(atValue)
            ? atValue.filter((item): item is string => typeof item === 'string')
            : [],
          snapshots: globals.values.snapshots === true,
        },
        buildContext(io, globals),
      ),
    );
  });
  program.addCommand(checkCmd);

  const presetCmd = new Command('preset').description('Preset helpers');
  const explainCmd = new Command('explain')
    .description('Show each effective preset key and its origin layer')
    .argument('<creator>/<kind>', 'Preset name, for example demo/reel')
    .option('--key <keyPath>', 'Show only this key path');
  addGlobalOptions(explainCmd);
  explainCmd.action(async (presetArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const keyValue = globals.values.key;
    const { presetExplainCommand } = await import('./commands/preset.js');
    recordOutcome(
      command,
      presetExplainCommand(
        {
          presetName: typeof presetArg === 'string' ? presetArg : '',
          ...(typeof keyValue === 'string' ? { key: keyValue } : {}),
        },
        buildContext(io, globals),
      ),
    );
  });
  presetCmd.addCommand(explainCmd);
  program.addCommand(presetCmd);

  const planCmd = new Command('plan')
    .description('Show the run plan without executing it')
    .argument('[path]', 'Edit folder or edit.yaml to plan')
    .option('--explain', 'Explain cache hits and misses')
    .option('--target <node|asset>', 'Plan up to one node or asset');
  addGlobalOptions(planCmd);
  planCmd.action(async (pathArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const targetValue = globals.values.target;
    const { planCommand } = await import('./commands/plan.js');
    recordOutcome(
      command,
      planCommand(
        {
          ...(typeof pathArg === 'string' ? { path: pathArg } : {}),
          explain: globals.values.explain === true,
          ...(typeof targetValue === 'string' ? { target: targetValue } : {}),
        },
        buildContext(io, globals),
      ),
    );
  });
  program.addCommand(planCmd);

  const picksCmd = new Command('picks')
    .description('Open or inspect the picks gate')
    .argument('[path]', 'Edit folder, its edit subfolder, or takes.yaml to use')
    .option('--open', 'Start the managed picks server and print its URL')
    .option('--read', 'Validate the saved choices against takes.yaml and print them')
    .option('--status', 'Show the picks server and gate status');
  // No --serve flag: the detached child --open spawns runs through the
  // non-CLI bin/cutwright-picks-serve entry, so the frozen picks
  // interface above stays exactly as registered.
  addGlobalOptions(picksCmd);
  picksCmd.action(async (pathArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { picksCommand } = await import('./commands/picks.js');
    recordOutcome(
      command,
      await picksCommand(
        {
          ...(typeof pathArg === 'string' ? { path: pathArg } : {}),
          open: globals.values.open === true,
          read: globals.values.read === true,
          status: globals.values.status === true,
        },
        buildContext(io, globals),
      ),
    );
  });
  program.addCommand(picksCmd);

  const doctorCmd = new Command('doctor')
    .description('Check the local setup, repairing it with --fix')
    .option('--fix', 'Repair what can be repaired');
  addGlobalOptions(doctorCmd);
  doctorCmd.action(async (_options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { doctorCommand } = await import('./commands/doctor.js');
    recordOutcome(
      command,
      await doctorCommand({ fix: globals.values.fix === true }, buildContext(io, globals)),
    );
  });
  program.addCommand(doctorCmd);

  const newCmd = new Command('new')
    .description('Start a new reel or story edit')
    .argument('<kind>', 'Edit kind: reel or story')
    .argument('<creator>', 'Creator id, such as demo')
    .argument('<slug>', 'Folder slug, such as first-story');
  addGlobalOptions(newCmd);
  newCmd.action(
    async (
      kindArg: unknown,
      creatorArg: unknown,
      slugArg: unknown,
      _options: unknown,
      command: Command,
    ) => {
      const globals = mergedOptions(command);
      const { newCommand } = await import('./commands/new.js');
      recordOutcome(
        command,
        newCommand(
          {
            kind: typeof kindArg === 'string' ? kindArg : '',
            creator: typeof creatorArg === 'string' ? creatorArg : '',
            slug: typeof slugArg === 'string' ? slugArg : '',
          },
          buildContext(io, globals),
        ),
      );
    },
  );
  program.addCommand(newCmd);

  const runCmd = new Command('run')
    .description('Execute the plan for an edit')
    .argument('[path]', 'Edit folder or edit.yaml to run')
    .option('--until <node>', 'Run until this node')
    .option('--from <node>', 'Run from this node, ancestors done or cached')
    .option('--force <node>', 'Ignore the cache for this node')
    .option('--jobs <N>', 'How many nodes may run at once')
    .option('--profile <profile>', 'Render profile: draft or final (default final)')
    .option('--no-cache', 'Ignore cached node results');
  addGlobalOptions(runCmd);
  runCmd.action(async (pathArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const jobsValue = globals.values.jobs;
    // A malformed `--jobs` token is a usage error refused here,
    // before the edit is even located or loaded (finding 13).
    if (jobsValue !== undefined && parseJobsToken(jobsValue) === undefined) {
      const { finding } = await import('@cutwright/core');
      recordOutcome(command, {
        command: 'run',
        findings: [
          finding('CR-E8001', {
            message: `Jobs must be a positive whole number; got '${typeof jobsValue === 'string' ? jobsValue : 'non-text value'}'.`,
            hint: 'Pass --jobs with a whole number such as 1 or 2.',
            data: { jobs: typeof jobsValue === 'string' ? jobsValue : null },
          }),
        ],
      });
      return;
    }
    const profileValue = globals.values.profile;
    if (profileValue !== undefined && profileValue !== 'draft' && profileValue !== 'final') {
      const { finding } = await import('@cutwright/core');
      recordOutcome(command, {
        command: 'run',
        findings: [
          finding('CR-E8001', {
            message: `Unknown render profile '${typeof profileValue === 'string' ? profileValue : 'non-text value'}'.`,
            hint: 'Pass --profile with one of draft or final.',
            data: { profile: typeof profileValue === 'string' ? profileValue : null },
          }),
        ],
      });
      return;
    }
    const { runCommand } = await import('./commands/run.js');
    recordOutcome(
      command,
      await runCommand(
        {
          ...(typeof pathArg === 'string' ? { path: pathArg } : {}),
          ...(typeof globals.values.until === 'string' ? { until: globals.values.until } : {}),
          ...(typeof globals.values.from === 'string' ? { from: globals.values.from } : {}),
          ...(typeof globals.values.force === 'string' ? { force: globals.values.force } : {}),
          ...(typeof jobsValue === 'string' ? { jobs: Number(jobsValue) } : {}),
          ...(typeof profileValue === 'string' ? { profile: profileValue } : {}),
          noCache: globals.values.cache === false,
        },
        buildContext(io, globals),
      ),
    );
  });
  program.addCommand(runCmd);

  const workerCmd = new Command('worker')
    .description('Run jobs from a pool until interrupted')
    .option('--pool <name>', 'Job pool to claim from: heavy, render, light or agent')
    .option('--slots <N>', 'How many jobs this worker runs at once');
  addGlobalOptions(workerCmd);
  workerCmd.action(async (_options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const slotsValue = globals.values.slots;
    // A malformed `--slots` token is a usage error refused here,
    // before any database work starts (the run --jobs precedent).
    if (slotsValue !== undefined && parseJobsToken(slotsValue) === undefined) {
      const { finding } = await import('@cutwright/core');
      recordOutcome(command, {
        command: 'worker',
        findings: [
          finding('CR-E8001', {
            message: `Worker slots must be a positive whole number; got '${typeof slotsValue === 'string' ? slotsValue : 'non-text value'}'.`,
            hint: 'Pass --slots with a whole number such as 1 or 2.',
            data: { slots: typeof slotsValue === 'string' ? slotsValue : null },
          }),
        ],
      });
      return;
    }
    const poolValue = globals.values.pool;
    const { workerCommand } = await import('./commands/worker.js');
    recordOutcome(
      command,
      await workerCommand(
        {
          ...(typeof poolValue === 'string' ? { pool: poolValue } : {}),
          ...(typeof slotsValue === 'string' ? { slots: Number(slotsValue) } : {}),
        },
        buildContext(io, globals),
      ),
    );
  });
  program.addCommand(workerCmd);

  const renderCmd = new Command('render')
    .description('Render one layer or frame range of the final')
    .argument('[path]', 'Edit folder or edit.yaml to render from')
    .option('--layer <layer>', 'Layer to render: back, front, wall or full')
    .option('--frames <a-b>', 'Frame range to render, as a-b')
    .option('--profile <profile>', 'Render profile: draft or final (default final)');
  addGlobalOptions(renderCmd);
  renderCmd.action(async (pathArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { renderCommand } = await import('./commands/render.js');
    recordOutcome(
      command,
      await renderCommand(
        {
          ...(typeof pathArg === 'string' ? { path: pathArg } : {}),
          ...(typeof globals.values.layer === 'string' ? { layer: globals.values.layer } : {}),
          ...(typeof globals.values.frames === 'string' ? { frames: globals.values.frames } : {}),
          ...(typeof globals.values.profile === 'string'
            ? { profile: globals.values.profile }
            : {}),
        },
        buildContext(io, globals),
      ),
    );
  });
  program.addCommand(renderCmd);

  const stillsCmd = new Command('stills')
    .description('Capture stills at the given times')
    .argument('[path]', 'Edit folder or edit.yaml to capture from')
    .option(
      '--at <value>',
      'Time, frame, cut or anchor to capture (repeatable)',
      collectValues,
      [],
    );
  addGlobalOptions(stillsCmd);
  stillsCmd.action(async (pathArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const atValue = globals.values.at;
    const { stillsCommand } = await import('./commands/stills.js');
    recordOutcome(
      command,
      await stillsCommand(
        {
          ...(typeof pathArg === 'string' ? { path: pathArg } : {}),
          at: Array.isArray(atValue)
            ? atValue.filter((item): item is string => typeof item === 'string')
            : [],
        },
        buildContext(io, globals),
      ),
    );
  });
  program.addCommand(stillsCmd);

  const qaCmd = new Command('qa')
    .description('Run export QA and cue QA checks')
    .argument('[path]', 'Edit folder, edit.yaml or rendered video file to check');
  addGlobalOptions(qaCmd);
  qaCmd.action(async (pathArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { qaCommand } = await import('./commands/qa.js');
    recordOutcome(
      command,
      await qaCommand(
        { ...(typeof pathArg === 'string' ? { path: pathArg } : {}) },
        buildContext(io, globals),
      ),
    );
  });
  program.addCommand(qaCmd);
}
