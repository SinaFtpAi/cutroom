import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Command, CommanderError } from 'commander';

import type { SyncArgs } from './commands/sync.js';
import type { CliIO, CommandContext, CommandOutcome } from './render.js';

/**
 * Reads the envelope version from the core package file. Startup and
 * `--version` need this value before any command module is loaded, so
 * reading one small JSON file avoids importing the core module graph.
 *
 * @returns The version text, for example `0.1.0`.
 */
function readEnvelopeVersion(): string {
  const packagePath = fileURLToPath(new URL('../../core/package.json', import.meta.url));
  const parsed = JSON.parse(readFileSync(packagePath, 'utf8')) as { version?: unknown };
  if (typeof parsed.version !== 'string' || parsed.version === '') {
    throw new Error('Reading the Cutroom version from packages/core/package.json failed.');
  }
  return parsed.version;
}

/**
 * Global flags merged from every level of the command chain, plus the raw
 * option values command handlers read their own switches (`--key`,
 * `--target`, `--fix`) from.
 */
interface MergedGlobals {
  /** `--json` was passed at any level. */
  json: boolean;
  /** `--quiet` was passed at any level. */
  quiet: boolean;
  /** `--debug` was passed at any level. */
  debug: boolean;
  /** Colour stays on unless `--no-color` was passed at any level. */
  color: boolean;
  /** `--workspace` value, nearest definition winning. */
  workspaceDir?: string;
  /** All option values merged root-first, for command-local switches. */
  values: Record<string, unknown>;
}

/**
 * Mutable hand-off from commander actions to {@link runCli}: the globals
 * the matched command saw and the outcome it produced, set when its
 * action runs and read once parsing settles.
 */
interface RunState {
  /** Globals captured by the matched command's action. */
  globals?: MergedGlobals;
  /** Outcome produced by the matched command's action. */
  outcome?: CommandOutcome;
  /**
   * Commander output captured during parsing in JSON mode (help and
   * version text) so those responses can ride the envelope instead of
   * breaking it with plain text (R5b P1 major 10). Usage-error text is
   * captured separately in every mode, see {@link commanderErrorText}.
   */
  commanderText?: string;
  /**
   * Commander usage-error text captured for both modes, so handleRunError
   * renders it once with the finding code and hint instead of commander's
   * raw duplicate line.
   */
  commanderErrorText?: string;
}

/**
 * Reads a command's parsed options as unknown values, so no `any` from
 * commander's option bag reaches the typed code.
 *
 * @param command - Command to read options from.
 * @returns Its options as a string-keyed record of unknown values.
 */
function optsRecord(command: Command): Record<string, unknown> {
  return command.opts<Record<string, unknown>>();
}

/**
 * The command chain from a leaf command up to the program root.
 *
 * @param command - Leaf (or any) command in the chain.
 * @returns Commands leaf-first, program last.
 */
function commandChain(command: Command): Command[] {
  const chain: Command[] = [];
  let current: Command | undefined = command;
  while (current !== undefined) {
    chain.push(current);
    current = current.parent ?? undefined;
  }
  return chain;
}

/**
 * Merges global flags across the chain. Boolean globals are true when any
 * level set them (so `--json` works before or after the subcommand), while
 * colour is false when any level disabled it, because a leaf's default
 * `color: true` must never override the program's `--no-color`.
 *
 * @param command - The matched leaf command.
 * @returns The merged global switches plus raw option values.
 */
function mergedOptions(command: Command): MergedGlobals {
  const chainLeafFirst = commandChain(command);
  const values: Record<string, unknown> = {};
  for (const chainCommand of [...chainLeafFirst].reverse()) {
    Object.assign(values, optsRecord(chainCommand));
  }
  const anyTrue = (key: string): boolean =>
    chainLeafFirst.some((chainCommand) => optsRecord(chainCommand)[key] === true);
  const anyFalse = (key: string): boolean =>
    chainLeafFirst.some((chainCommand) => optsRecord(chainCommand)[key] === false);

  let workspaceDir: string | undefined;
  for (const chainCommand of chainLeafFirst) {
    const candidate = optsRecord(chainCommand).workspace;
    if (typeof candidate === 'string') {
      workspaceDir = candidate;
      break;
    }
  }
  return {
    json: anyTrue('json'),
    quiet: anyTrue('quiet'),
    debug: anyTrue('debug'),
    color: !anyFalse('color'),
    ...(workspaceDir !== undefined ? { workspaceDir } : {}),
    values,
  };
}

/**
 * Adds the frozen global flags (architecture section 7) to one command:
 * `--json`, `--quiet`, `--debug`, `--no-color`, `--workspace <dir>`.
 * Declaring them on the program and on every subcommand is what lets a
 * global flag sit before or after the subcommand name.
 *
 * @param command - Command to extend.
 * @returns The same command, for chaining.
 */
function addGlobalOptions(command: Command): Command {
  return command
    .option('--json', 'Print one JSON envelope')
    .option('--quiet', 'Print only findings and the result')
    .option('--debug', 'Show stack traces for failures')
    .option('--no-color', 'Disable coloured output')
    .option('--workspace <dir>', 'Workspace folder to work in');
}

/**
 * Builds the handler context for one matched command from the captured IO
 * and globals. The checkout root defaults to this file's own location
 * (`packages/cli/src` up to the repository root), which is where the
 * built-in base presets and `setup.sh` live in a linked install.
 *
 * @param io - Host IO the run was given.
 * @param globals - Merged global flags for the matched command.
 * @returns The command context.
 */
function buildContext(io: CliIO, globals: MergedGlobals): CommandContext {
  const sourceDir = dirname(fileURLToPath(import.meta.url));
  return {
    cwd: io.cwd,
    env: io.env,
    repoRoot: io.repoRoot ?? resolve(join(sourceDir, '..', '..', '..')),
    ...(globals.workspaceDir !== undefined ? { workspaceDir: globals.workspaceDir } : {}),
    ...(io.doctorProbes !== undefined ? { doctorProbes: io.doctorProbes } : {}),
    ...(io.doctorFixRunner !== undefined ? { doctorFixRunner: io.doctorFixRunner } : {}),
    ...(io.signal !== undefined ? { signal: io.signal } : {}),
    ...(io.runExecutor !== undefined ? { runExecutor: io.runExecutor } : {}),
    ...(io.soundRunner !== undefined ? { soundRunner: io.soundRunner } : {}),
    ...(io.syncFetch !== undefined ? { syncFetch: io.syncFetch } : {}),
    ...(io.toolRunner !== undefined ? { toolRunner: io.toolRunner } : {}),
    ...(io.actionExecutor !== undefined ? { actionExecutor: io.actionExecutor } : {}),
    writeErr: io.writeErr,
    json: globals.json,
  };
}

/**
 * Derives the envelope command name from raw arguments for runs that fail
 * before any command matches (an unknown command or flag), joining the
 * two-word `preset explain` shape when present.
 *
 * @param args - Raw command-line arguments.
 * @returns The best command name for the envelope.
 */
function commandNameFromArgs(args: readonly string[]): string {
  const positional: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] ?? '';
    if (token === '--workspace') {
      index += 1;
      continue;
    }
    if (token.startsWith('-')) {
      continue;
    }
    positional.push(token);
    if (positional.length >= 2) {
      break;
    }
  }
  const [first, second] = positional;
  if (
    (first === 'preset' ||
      first === 'blocks' ||
      first === 'sound' ||
      first === 'user' ||
      first === 'reference' ||
      first === 'broll' ||
      first === 'station' ||
      first === 'cache' ||
      first === 'db' ||
      first === 'gpu' ||
      first === 'project' ||
      first === 'skills') &&
    second !== undefined
  ) {
    return `${first} ${second}`;
  }
  if (first === 'issues' && second !== undefined) {
    return `issues ${second}`;
  }
  return first ?? 'cutroom';
}

/**
 * Reads global switches straight from raw arguments, for rendering runs
 * that failed before commander matched a command (usage envelopes).
 *
 * @param args - Raw command-line arguments.
 * @returns The switches as if flags were seen anywhere in the list.
 */
function globalsFromArgs(args: readonly string[]): MergedGlobals {
  const workspaceIndex = args.indexOf('--workspace');
  const workspaceValue = workspaceIndex >= 0 ? args[workspaceIndex + 1] : undefined;
  return {
    json: args.includes('--json'),
    quiet: args.includes('--quiet'),
    debug: args.includes('--debug'),
    color: !args.includes('--no-color'),
    ...(typeof workspaceValue === 'string' ? { workspaceDir: workspaceValue } : {}),
    values: {},
  };
}

/**
 * Renders one finished outcome and returns its frozen exit code. Colour
 * additionally requires a terminal-capable stdout and no `NO_COLOR` in
 * the environment, so piped output stays plain by default.
 *
 * @param outcome - The command outcome.
 * @param globals - Global switches for this run.
 * @param io - Host IO to write through.
 * @param startedAtMs - `performance.now()` reading when the run began.
 * @returns Resolves to the process exit code.
 */
async function finishOutcome(
  outcome: CommandOutcome,
  globals: MergedGlobals,
  io: CliIO,
  startedAtMs: number,
): Promise<number> {
  // Rendering and exit-code mapping import core and media, so load them
  // only after commander has matched a command that needs an outcome.
  const { exitCodeForFindings } = await import('./exit.js');
  const { renderOutcome } = await import('./render.js');
  const exitCode =
    outcome.exitCode ?? exitCodeForFindings(outcome.findings, io.signal?.aborted === true);
  renderOutcome(
    outcome,
    {
      json: globals.json,
      quiet: globals.quiet,
      color: globals.color && io.isTTY !== false && io.env.NO_COLOR === undefined,
    },
    io,
    performance.now() - startedAtMs,
  );
  return exitCode;
}

/**
 * Turns a thrown value keyed to one matched (or unmatched) command into a
 * rendered outcome and exit code: commander help/version pass through at
 * their own codes, usage errors render once as a `CR-E8001` finding with
 * its registered hint in both JSON and human mode (commander's raw error
 * text is only captured to quote the mistake), `CutroomError`s render
 * their finding, and anything else becomes `CR-E0003`, with the stack
 * shown on stderr only under `--debug`.
 *
 * @param error - The thrown value from parsing or a command action.
 * @param args - Raw arguments, for the envelope command name and `--debug`.
 * @param io - Host IO to write through.
 * @param state - Globals captured before the failure, when any.
 * @param startedAtMs - Run start reading for the envelope duration.
 * @returns Resolves to the process exit code.
 */
async function handleRunError(
  error: unknown,
  args: readonly string[],
  io: CliIO,
  state: RunState,
  startedAtMs: number,
): Promise<number> {
  const fallbackGlobals = state.globals ?? globalsFromArgs(args);
  if (error instanceof CommanderError) {
    if (error.code === 'commander.helpDisplayed' || error.code === 'commander.version') {
      if (fallbackGlobals.json) {
        // Commander already rendered the text into the capture (its
        // stdout writer is diverted in JSON mode): route it through
        // the envelope like every other response, at the same code.
        const capturedText = (state.commanderText ?? '').trim();
        const isVersion = error.code === 'commander.version';
        return await finishOutcome(
          {
            command: commandNameFromArgs(args),
            result: isVersion
              ? { version: capturedText === '' ? readEnvelopeVersion() : capturedText }
              : { help: capturedText },
            findings: [],
          },
          fallbackGlobals,
          io,
          startedAtMs,
        );
      }
      return error.exitCode;
    }
    const errorText = error.message === '' ? (state.commanderErrorText ?? '') : error.message;
    const rawFirstLine = (errorText.split('\n')[0] ?? 'Invalid command line.').replace(
      /^error: /,
      '',
    );
    // A missing subcommand surfaces from commander as the bare internal
    // marker `(outputHelp)`; say what the user actually did wrong. A bare
    // root argument arrives as excess arguments on the root command, which
    // means the user typed an unknown command name.
    const firstLine = rawFirstLine.startsWith('(')
      ? 'No subcommand given.'
      : (() => {
          const excessRoot = /^too many arguments\. Expected 0 arguments but got 1: (.+)\.$/.exec(
            rawFirstLine,
          );
          return excessRoot === null ? rawFirstLine : `Unknown command '${excessRoot[1] ?? ''}'.`;
        })();
    // Build the finding once so JSON and human output share the exact
    // registered hint from the findings registry (quality section 2 rule 2).
    // Loaded here, as in the JSON branch this replaces, so help and
    // version paths never import the core module graph (CLI start budget).
    const { finding } = await import('@cutroom/core');
    const usageFinding = finding('CR-E8001', { message: firstLine });
    if (fallbackGlobals.json) {
      return finishOutcome(
        {
          command: commandNameFromArgs(args),
          findings: [usageFinding],
        },
        fallbackGlobals,
        io,
        startedAtMs,
      );
    }
    // Human mode prints the same typed finding with its hint, never just
    // commander's raw line, then exits 2 (architecture section 7).
    io.writeErr(
      `error ${usageFinding.code}: ${usageFinding.message}\nHint: ${usageFinding.hint}\n`,
    );
    // Commander exits 1 for its own usage errors; the frozen table
    // (architecture section 7) gives usage errors code 2, so translate.
    const { EXIT_CODES } = await import('./commands.js');
    return EXIT_CODES.usageError;
  }
  const { CutroomError, finding } = await import('@cutroom/core');
  if (error instanceof CutroomError) {
    if (fallbackGlobals.debug && error.stack !== undefined) {
      io.writeErr(`${error.stack}\n`);
    }
    return await finishOutcome(
      { command: commandNameFromArgs(args), findings: [error.finding] },
      fallbackGlobals,
      io,
      startedAtMs,
    );
  }
  const detail = error instanceof Error ? error.message : String(error);
  if (fallbackGlobals.debug && error instanceof Error && error.stack !== undefined) {
    io.writeErr(`${error.stack}\n`);
  }
  return await finishOutcome(
    {
      command: commandNameFromArgs(args),
      findings: [
        finding('CR-E0003', {
          message: `Unexpected error: ${detail}`,
          hint: 'Run the command again with --debug to see the stack trace, and report what you ran.',
        }),
      ],
    },
    fallbackGlobals,
    io,
    startedAtMs,
  );
}

/**
 * Points one command (and, recursively, its subcommands) at the injected
 * IO and makes commander throw instead of exiting, so `runCli` owns every
 * exit code. Usage errors are captured in every mode so `handleRunError`
 * can render one finding with its hint; help and version text is captured
 * in JSON mode so the envelope is the whole stdout story.
 *
 * @param command - Command to configure.
 * @param io - Host IO to write through.
 * @param jsonMode - Whether `--json` appears anywhere in the arguments.
 * @param state - Hand-off slot capturing commander help/version in JSON
 *   mode and commander usage-error text in every mode.
 */
function configureCommand(command: Command, io: CliIO, jsonMode: boolean, state: RunState): void {
  command.configureOutput({
    writeOut: (text: string): void => {
      if (jsonMode) {
        // Help/version text is captured, not printed: handleRunError
        // routes it through the JSON envelope (R5b P1 major 10).
        state.commanderText = `${state.commanderText ?? ''}${text}`;
      } else {
        io.writeOut(text);
      }
    },
    writeErr: (text: string): void => {
      // Usage errors are rendered once by handleRunError with a finding
      // code and hint; capturing commander's text keeps that one path
      // able to quote the exact mistake without printing a duplicate.
      state.commanderErrorText = `${state.commanderErrorText ?? ''}${text}`;
    },
  });
  command.exitOverride();
  for (const subcommand of command.commands) {
    configureCommand(subcommand, io, jsonMode, state);
  }
}

/**
 * Validates the original `--jobs` token as a positive safe decimal
 * integer before any edit loading happens (fix round, finding 13):
 * `Number(token)` alone would silently accept `1e3`, `0x10` and
 * precision-losing giants, so anything but plain decimal digits
 * naming a safe integer of at least 1 is a usage error.
 *
 * @param token - The `--jobs` value as commander collected it.
 * @returns The job count, or undefined when the token is malformed.
 */
function parseJobsToken(token: unknown): number | undefined {
  if (typeof token !== 'string' || !/^[0-9]+$/.test(token)) {
    return undefined;
  }
  const jobs = Number(token);
  return Number.isSafeInteger(jobs) && jobs >= 1 ? jobs : undefined;
}

/**
 * Builds the commander program for one run: the frozen global flags, the
 * implemented commands (one file each, per architecture section 1),
 * and a root action that turns a bare invocation into a usage finding.
 * Actions only record their outcome in `state`; rendering and exit codes
 * stay in {@link runCli} so help and version behave uniformly. Each
 * action imports its command module when invoked, so startup and
 * `--version` never load the command graph. This builder runs long
 * because every command shares the same global-flag, context and outcome
 * wiring; splitting it would repeat that wiring once per command.
 *
 * @param io - Host IO for the run.
 * @param state - Hand-off slot actions write their outcome into.
 * @returns The configured program, ready for `parseAsync`.
 */
function buildProgram(io: CliIO, state: RunState): Command {
  /**
   * Captures globals and outcome from one matched leaf command.
   *
   * @param leaf - The matched command.
   * @param outcome - What its handler produced.
   */
  const recordOutcome = (leaf: Command, outcome: CommandOutcome): void => {
    state.globals = mergedOptions(leaf);
    state.outcome = outcome;
  };

  const program = new Command();
  program
    .name('cutroom')
    .description('Edit reels and stories from data files, with no code per reel.')
    .version(readEnvelopeVersion());
  addGlobalOptions(program);
  program.action(async (_options: unknown, command: Command) => {
    const { finding } = await import('@cutroom/core');
    recordOutcome(command, {
      command: 'cutroom',
      findings: [
        finding('CR-E8001', {
          message: 'No command given.',
          hint: 'Run cutroom --help to see the commands, then cutroom <command> --help for one command.',
        }),
      ],
    });
  });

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
  // non-CLI bin/cutroom-picks-serve entry, so the frozen picks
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
      const { finding } = await import('@cutroom/core');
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
      const { finding } = await import('@cutroom/core');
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
      const { finding } = await import('@cutroom/core');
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

  const blocksCmd = new Command('blocks').description('Graphics block helpers');
  const blocksListCmd = new Command('list').description('List known graphics blocks');
  addGlobalOptions(blocksListCmd);
  blocksListCmd.action(async (_options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { blocksListCommand } = await import('./commands/blocks.js');
    recordOutcome(command, blocksListCommand(buildContext(io, globals)));
  });
  blocksCmd.addCommand(blocksListCmd);

  const blocksLintCmd = new Command('lint').description('Check block manifests and compositions');
  addGlobalOptions(blocksLintCmd);
  blocksLintCmd.action(async (_options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { blocksLintCommand } = await import('./commands/blocks.js');
    recordOutcome(command, await blocksLintCommand(buildContext(io, globals)));
  });
  blocksCmd.addCommand(blocksLintCmd);

  const blocksAddCmd = new Command('add')
    .description('Add a registry block or component to the workspace')
    .argument('<name>', 'Registry item name, for example lt-clean-bar');
  addGlobalOptions(blocksAddCmd);
  blocksAddCmd.action(async (nameArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { blocksAddCommand } = await import('./commands/blocks.js');
    recordOutcome(
      command,
      await blocksAddCommand(
        { name: typeof nameArg === 'string' ? nameArg : '' },
        buildContext(io, globals),
      ),
    );
  });
  blocksCmd.addCommand(blocksAddCmd);

  const blocksNewCmd = new Command('new')
    .description('Scaffold a new block')
    .argument('<name>', 'Block name, for example series/counter');
  addGlobalOptions(blocksNewCmd);
  blocksNewCmd.action(async (nameArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { blocksNewCommand } = await import('./commands/blocks.js');
    recordOutcome(
      command,
      blocksNewCommand(
        { name: typeof nameArg === 'string' ? nameArg : '' },
        buildContext(io, globals),
      ),
    );
  });
  blocksCmd.addCommand(blocksNewCmd);

  const blocksSearchCmd = new Command('search')
    .description('Search the HyperFrames registry catalog (offline words tier by default)')
    .argument('<query...>', 'Catalog search words, for example "lower third"')
    .option(
      '--on-device',
      'Use the on-device meaning search (one-time model download; off by default)',
      false,
    );
  addGlobalOptions(blocksSearchCmd);
  blocksSearchCmd.action(async (queryArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const queryParts = Array.isArray(queryArg)
      ? queryArg.filter((item): item is string => typeof item === 'string')
      : typeof queryArg === 'string'
        ? [queryArg]
        : [];
    const { blocksSearchCommand } = await import('./commands/blocks.js');
    recordOutcome(
      command,
      await blocksSearchCommand(
        {
          query: queryParts.join(' '),
          onDevice: globals.values.onDevice === true,
        },
        buildContext(io, globals),
      ),
    );
  });
  blocksCmd.addCommand(blocksSearchCmd);

  const blocksCheckCmd = new Command('check')
    .description('Run hyperframes check on blocks, findings mapped with their Fix lines')
    .argument('[name]', 'Block name to check (default: every block)');
  addGlobalOptions(blocksCheckCmd);
  blocksCheckCmd.action(async (nameArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { blocksCheckCommand } = await import('./commands/blocks.js');
    recordOutcome(
      command,
      await blocksCheckCommand(
        { ...(typeof nameArg === 'string' ? { name: nameArg } : {}) },
        buildContext(io, globals),
      ),
    );
  });
  blocksCmd.addCommand(blocksCheckCmd);

  const blocksDevCmd = new Command('dev')
    .description('Preview one block with sample variables, or capture it')
    .argument('<name>', 'Block name, for example starter/progress-bar')
    .option('--snapshot', 'Capture snapshot stills instead of starting the preview', false)
    .option('--keyframes', 'List the block keyframes instead of starting the preview', false);
  addGlobalOptions(blocksDevCmd);
  blocksDevCmd.action(async (nameArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { blocksDevCommand } = await import('./commands/blocks.js');
    recordOutcome(
      command,
      await blocksDevCommand(
        {
          name: typeof nameArg === 'string' ? nameArg : '',
          snapshot: globals.values.snapshot === true,
          keyframes: globals.values.keyframes === true,
        },
        buildContext(io, globals),
      ),
    );
  });
  blocksCmd.addCommand(blocksDevCmd);
  program.addCommand(blocksCmd);

  const migrateCmd = new Command('migrate')
    .description('Turn an old Studio edit folder into an edit spec')
    .argument('<old-edit-dir>', 'Old reel folder or its edit folder')
    .option('--force', 'Overwrite an existing edit.yaml', false);
  addGlobalOptions(migrateCmd);
  migrateCmd.action(async (oldDirArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { migrateCommand } = await import('./commands/migrate.js');
    recordOutcome(
      command,
      await migrateCommand(
        {
          path: typeof oldDirArg === 'string' ? oldDirArg : '',
          force: globals.values.force === true,
        },
        buildContext(io, globals),
      ),
    );
  });
  program.addCommand(migrateCmd);

  const exportTimelineCmd = new Command('export-timeline')
    .description('Export the timeline in an interchange format')
    .argument('[path]', 'Edit folder, edit.yaml or workspace to export')
    .option('--format <format>', 'Interchange format: otio, edl or fcpxml');
  addGlobalOptions(exportTimelineCmd);
  exportTimelineCmd.action(async (pathArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { exportTimelineCommand } = await import('./commands/export-timeline.js');
    recordOutcome(
      command,
      await exportTimelineCommand(
        {
          ...(typeof pathArg === 'string' ? { path: pathArg } : {}),
          ...(typeof globals.values.format === 'string' ? { format: globals.values.format } : {}),
        },
        buildContext(io, globals),
      ),
    );
  });
  program.addCommand(exportTimelineCmd);

  const reportCmd = new Command('report')
    .description('Add an issue event to the workspace issues file')
    .argument('<kind>', 'Report kind: slowed, wrong, missing, conflict, dead-weight, idea or crash')
    .argument('<text>', 'What happened, in plain words')
    .option('--edit <path>', 'Edit folder this report belongs to')
    .option('--at <value>', 'Timeline frame (whole number) or time in seconds');
  addGlobalOptions(reportCmd);
  reportCmd.action(
    async (kindArg: unknown, textArg: unknown, _options: unknown, command: Command) => {
      const globals = mergedOptions(command);
      const { reportCommand } = await import('./commands/report.js');
      recordOutcome(
        command,
        await reportCommand(
          {
            kind: typeof kindArg === 'string' ? kindArg : '',
            text: typeof textArg === 'string' ? textArg : '',
            ...(typeof globals.values.edit === 'string' ? { edit: globals.values.edit } : {}),
            ...(typeof globals.values.at === 'string' ? { at: globals.values.at } : {}),
          },
          buildContext(io, globals),
        ),
      );
    },
  );
  program.addCommand(reportCmd);

  const issuesCmd = new Command('issues').description('Inspect recorded issue events');
  const issuesListCmd = new Command('list').description('List issue groups by fingerprint');
  addGlobalOptions(issuesListCmd);
  issuesListCmd.action(async (_options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { issuesListCommand } = await import('./commands/issues.js');
    recordOutcome(command, await issuesListCommand(buildContext(io, globals)));
  });
  issuesCmd.addCommand(issuesListCmd);
  const issuesShowCmd = new Command('show')
    .description('Show the events of one issue group')
    .argument('<id>', 'Issue fingerprint (or its first 8+ characters) or event id');
  addGlobalOptions(issuesShowCmd);
  issuesShowCmd.action(async (idArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { issuesShowCommand } = await import('./commands/issues.js');
    recordOutcome(
      command,
      await issuesShowCommand(
        { id: typeof idArg === 'string' ? idArg : '' },
        buildContext(io, globals),
      ),
    );
  });
  issuesCmd.addCommand(issuesShowCmd);
  const issuesAuditCmd = new Command('audit').description(
    'List open issues grouped and ordered (regressed first)',
  );
  issuesAuditCmd.option('--server <url>', 'Server base URL for the server issues audit');
  addGlobalOptions(issuesAuditCmd);
  issuesAuditCmd.action(async (_options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const serverValue = globals.values.server;
    const { issuesAuditCommand } = await import('./commands/issues.js');
    recordOutcome(
      command,
      await issuesAuditCommand(
        { ...(typeof serverValue === 'string' ? { server: serverValue } : {}) },
        buildContext(io, globals),
      ),
    );
  });
  issuesCmd.addCommand(issuesAuditCmd);
  const issuesCloseCmd = new Command('close')
    .description('Record a verdict on one issue on the server')
    .argument('<id>', 'Issue id or fingerprint')
    .option('--verdict <verdict>', 'Verdict: fix, wontfix, duplicate, needs-info or fixed')
    .option('--note <text>', 'Verdict reason or note')
    .option('--duplicate-of <id>', 'Primary issue id for a duplicate verdict')
    .option('--fix-commit <sha>', 'Commit that fixed the issue')
    .option('--fix-test <path>', 'Regression test path for the fix')
    .option('--server <url>', 'Server base URL for the issue verdict');
  addGlobalOptions(issuesCloseCmd);
  issuesCloseCmd.action(async (idArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const values = globals.values;
    const { issuesCloseCommand } = await import('./commands/issues.js');
    recordOutcome(
      command,
      await issuesCloseCommand(
        {
          id: typeof idArg === 'string' ? idArg : '',
          verdict: typeof values.verdict === 'string' ? values.verdict : '',
          ...(typeof values.note === 'string' ? { note: values.note } : {}),
          ...(typeof values.duplicateOf === 'string' ? { duplicateOf: values.duplicateOf } : {}),
          ...(typeof values.fixCommit === 'string' ? { fixCommit: values.fixCommit } : {}),
          ...(typeof values.fixTest === 'string' ? { fixTest: values.fixTest } : {}),
          ...(typeof values.server === 'string' ? { server: values.server } : {}),
        },
        buildContext(io, globals),
      ),
    );
  });
  issuesCmd.addCommand(issuesCloseCmd);
  program.addCommand(issuesCmd);

  const mcpCmd = new Command('mcp')
    .description('Start the MCP server on stdio')
    .option('--edit <path>', 'Edit folder every tool path must stay inside')
    .option('--scope <station>', 'Station whose files a mutating tool may write')
    .option('--server <url>', 'Factory server base URL for the read and note tools');
  addGlobalOptions(mcpCmd);
  mcpCmd.action(async (_options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { mcpCommand } = await import('./commands/mcp.js');
    recordOutcome(
      command,
      await mcpCommand(
        {
          ...(typeof globals.values.edit === 'string' ? { edit: globals.values.edit } : {}),
          ...(typeof globals.values.scope === 'string' ? { scope: globals.values.scope } : {}),
          ...(typeof globals.values.server === 'string' ? { server: globals.values.server } : {}),
        },
        buildContext(io, globals),
      ),
    );
  });
  program.addCommand(mcpCmd);

  const actionCmd = new Command('action')
    .description('List registry actions or run one through the server')
    .argument('[name]', 'Registry action name; omit to list every action')
    .option('--input <json>', 'Action input as one JSON object')
    .option('--confirm', 'Confirm a destructive or publish action');
  addGlobalOptions(actionCmd);
  actionCmd.action(async (nameArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const context = buildContext(io, globals);
    const { actionCommand, createServerActionExecutor } = await import('./commands/action.js');
    const executor = io.actionExecutor ?? createServerActionExecutor(context);
    recordOutcome(
      command,
      await actionCommand(
        {
          ...(typeof nameArg === 'string' ? { action: nameArg } : {}),
          ...(typeof globals.values.input === 'string' ? { input: globals.values.input } : {}),
          confirm: globals.values.confirm === true,
        },
        context,
        executor,
      ),
    );
  });
  program.addCommand(actionCmd);

  const soundCmd = new Command('sound').description('Search and download openly licensed sound');
  const soundSearchCmd = new Command('search')
    .description('Search openly licensed sound on Openverse')
    .argument('<query>', 'Words to search for')
    .option('--licence <codes>', 'Licence codes to keep, comma separated (default cc0,by)');
  addGlobalOptions(soundSearchCmd);
  soundSearchCmd.action(async (queryArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const licenceValue = globals.values.licence;
    const { soundSearchCommand } = await import('./commands/sound.js');
    recordOutcome(
      command,
      await soundSearchCommand(
        {
          query: typeof queryArg === 'string' ? queryArg : '',
          ...(typeof licenceValue === 'string' ? { licence: licenceValue } : {}),
        },
        buildContext(io, globals),
      ),
    );
  });
  soundCmd.addCommand(soundSearchCmd);
  const soundFetchCmd = new Command('fetch')
    .description('Download one Openverse recording into the workspace sound library')
    .argument('<id>', 'Recording id from a sound search')
    .option(
      '--licence <codes>',
      'Licence codes a download may carry, comma separated (default cc0,by)',
    )
    .option('--from <file>', 'Saved search results file to take the recording from');
  addGlobalOptions(soundFetchCmd);
  soundFetchCmd.action(async (idArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const licenceValue = globals.values.licence;
    const fromValue = globals.values.from;
    const { soundFetchCommand } = await import('./commands/sound.js');
    recordOutcome(
      command,
      await soundFetchCommand(
        {
          id: typeof idArg === 'string' ? idArg : '',
          ...(typeof licenceValue === 'string' ? { licence: licenceValue } : {}),
          ...(typeof fromValue === 'string' ? { from: fromValue } : {}),
        },
        buildContext(io, globals),
      ),
    );
  });
  soundCmd.addCommand(soundFetchCmd);
  program.addCommand(soundCmd);

  const benchCmd = new Command('bench')
    .description('Run registry engines on fixed fixtures and write bench/<host>.json')
    .option('--node <kind>', 'Bench only this node kind')
    .option('--engine <name>', 'Bench only this engine name')
    .option('--fixture <id>', 'Bench only this fixture id from bench/fixtures.yaml');
  addGlobalOptions(benchCmd);
  benchCmd.action(async (_options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { benchCommand } = await import('./commands/bench.js');
    recordOutcome(
      command,
      await benchCommand(
        {
          ...(typeof globals.values.node === 'string' ? { node: globals.values.node } : {}),
          ...(typeof globals.values.engine === 'string' ? { engine: globals.values.engine } : {}),
          ...(typeof globals.values.fixture === 'string'
            ? { fixture: globals.values.fixture }
            : {}),
        },
        buildContext(io, globals),
      ),
    );
  });
  program.addCommand(benchCmd);

  const gpuCmd = new Command('gpu').description('Submit, inspect and drain GPU queue jobs');
  const gpuSubmitCmd = new Command('submit')
    .description('Submit one allowlisted GPU job to the workspace GPU queue')
    .argument('<kind>', 'Job kind: matte, transcribe, depth or segment')
    .option('--input <name=path>', 'Job input inside the workspace (repeatable)', collectValues, [])
    .option('--param <name=value>', 'Typed tool param (repeatable)', collectValues, [])
    .option('--output-dir <dir>', 'Output folder inside the workspace')
    .option('--queue <file>', 'Queue file to use (default .cutroom/gpu-queue.jsonl)')
    .option('--memory-mb <n>', 'Memory cap in megabytes for the queued job');
  addGlobalOptions(gpuSubmitCmd);
  gpuSubmitCmd.action(async (kindArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const stringList = (value: unknown): string[] =>
      Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
    const { gpuSubmitCommand } = await import('./commands/gpu.js');
    recordOutcome(
      command,
      await gpuSubmitCommand(
        {
          kind: typeof kindArg === 'string' ? kindArg : '',
          inputs: stringList(globals.values.input),
          params: stringList(globals.values.param),
          ...(typeof globals.values.outputDir === 'string'
            ? { outputDir: globals.values.outputDir }
            : {}),
          ...(typeof globals.values.queue === 'string' ? { queue: globals.values.queue } : {}),
          ...(typeof globals.values.memoryMb === 'string'
            ? { memoryMb: globals.values.memoryMb }
            : {}),
        },
        buildContext(io, globals),
      ),
    );
  });
  gpuCmd.addCommand(gpuSubmitCmd);

  const gpuStatusCmd = new Command('status')
    .description('Show the jobs in the workspace GPU queue and their statuses')
    .option('--queue <file>', 'Queue file to use (default .cutroom/gpu-queue.jsonl)');
  addGlobalOptions(gpuStatusCmd);
  gpuStatusCmd.action(async (_options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { gpuStatusCommand } = await import('./commands/gpu.js');
    recordOutcome(
      command,
      await gpuStatusCommand(
        {
          ...(typeof globals.values.queue === 'string' ? { queue: globals.values.queue } : {}),
        },
        buildContext(io, globals),
      ),
    );
  });
  gpuCmd.addCommand(gpuStatusCmd);

  const gpuDrainCmd = new Command('drain')
    .description('Execute the pending GPU queue jobs under the GPU lock')
    .option('--queue <file>', 'Queue file to use (default .cutroom/gpu-queue.jsonl)');
  addGlobalOptions(gpuDrainCmd);
  gpuDrainCmd.action(async (_options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { gpuDrainCommand } = await import('./commands/gpu.js');
    recordOutcome(
      command,
      await gpuDrainCommand(
        {
          ...(typeof globals.values.queue === 'string' ? { queue: globals.values.queue } : {}),
        },
        buildContext(io, globals),
      ),
    );
  });
  gpuCmd.addCommand(gpuDrainCmd);
  program.addCommand(gpuCmd);

  const serveCmd = new Command('serve')
    .description('Run the factory HTTP API server')
    .option('--config <file>', 'Factory config file')
    .option('--dev', 'Serve with the dev file account store');
  addGlobalOptions(serveCmd);
  serveCmd.action(async (_options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const configValue = globals.values.config;
    const { serveCommand } = await import('./commands/serve.js');
    recordOutcome(
      command,
      await serveCommand(
        {
          dev: globals.values.dev === true,
          ...(typeof configValue === 'string' ? { config: configValue } : {}),
        },
        buildContext(io, globals),
      ),
    );
  });
  program.addCommand(serveCmd);

  const dbCmd = new Command('db').description('Database migration helpers');
  const dbMigrateCmd = new Command('migrate')
    .description('Apply pending database migrations with the migrator role')
    .option('--config <file>', 'Factory config file')
    .option('--dry-run', 'Report pending migrations and apply nothing');
  addGlobalOptions(dbMigrateCmd);
  dbMigrateCmd.action(async (_options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const configValue = globals.values.config;
    const { dbMigrateCommand } = await import('./commands/db.js');
    recordOutcome(
      command,
      await dbMigrateCommand(
        {
          ...(typeof configValue === 'string' ? { config: configValue } : {}),
          dryRun: globals.values.dryRun === true,
        },
        buildContext(io, globals),
      ),
    );
  });
  dbCmd.addCommand(dbMigrateCmd);

  const dbStatusCmd = new Command('status')
    .description('Report applied and pending database migrations')
    .option('--config <file>', 'Factory config file')
    .option('--dry-run', 'Report migration status without changing the database');
  addGlobalOptions(dbStatusCmd);
  dbStatusCmd.action(async (_options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const configValue = globals.values.config;
    const { dbStatusCommand } = await import('./commands/db.js');
    recordOutcome(
      command,
      await dbStatusCommand(
        {
          ...(typeof configValue === 'string' ? { config: configValue } : {}),
          dryRun: globals.values.dryRun === true,
        },
        buildContext(io, globals),
      ),
    );
  });
  dbCmd.addCommand(dbStatusCmd);
  program.addCommand(dbCmd);

  const userCmd = new Command('user').description('User account helpers');
  const userAddCmd = new Command('add')
    .description('Create a user account')
    .argument('<name>', 'Sign-in name for the new account');
  addGlobalOptions(userAddCmd);
  userAddCmd.action(async (nameArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { userAddCommand } = await import('./commands/user.js');
    recordOutcome(
      command,
      await userAddCommand(typeof nameArg === 'string' ? nameArg : '', buildContext(io, globals)),
    );
  });
  userCmd.addCommand(userAddCmd);

  const userListCmd = new Command('list').description('List user accounts');
  addGlobalOptions(userListCmd);
  userListCmd.action(async (_options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { userListCommand } = await import('./commands/user.js');
    recordOutcome(command, await userListCommand(buildContext(io, globals)));
  });
  userCmd.addCommand(userListCmd);

  const userPasswordCmd = new Command('password')
    .description('Change a user password')
    .argument('<name>', 'Sign-in name to update');
  addGlobalOptions(userPasswordCmd);
  userPasswordCmd.action(async (nameArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { userPasswordCommand } = await import('./commands/user.js');
    recordOutcome(
      command,
      await userPasswordCommand(
        typeof nameArg === 'string' ? nameArg : '',
        buildContext(io, globals),
      ),
    );
  });
  userCmd.addCommand(userPasswordCmd);
  program.addCommand(userCmd);

  // `sync push` and `sync pull` share `--server`; the token comes from
  // CUTROOM_TOKEN so it never sits in argv or shell history (P9.12).
  const syncCmd = new Command('sync').description(
    'Sync events and formats with the factory server',
  );
  const syncPushCmd = new Command('push').description(
    'Push unsent issue and feedback events to the server',
  );
  syncPushCmd.option('--server <url>', 'Base URL of the factory server');
  addGlobalOptions(syncPushCmd);
  syncPushCmd.action(async (options: SyncArgs, command: Command) => {
    const globals = mergedOptions(command);
    const { syncPushCommand } = await import('./commands/sync.js');
    recordOutcome(
      command,
      await syncPushCommand(
        { ...(typeof options.server === 'string' ? { server: options.server } : {}) },
        buildContext(io, globals),
      ),
    );
  });
  syncCmd.addCommand(syncPushCmd);

  const syncPullCmd = new Command('pull').description('Fetch formats into the workspace read-only');
  syncPullCmd.option('--server <url>', 'Base URL of the factory server');
  addGlobalOptions(syncPullCmd);
  syncPullCmd.action(async (options: SyncArgs, command: Command) => {
    const globals = mergedOptions(command);
    const { syncPullCommand } = await import('./commands/sync.js');
    recordOutcome(
      command,
      await syncPullCommand(
        { ...(typeof options.server === 'string' ? { server: options.server } : {}) },
        buildContext(io, globals),
      ),
    );
  });
  syncCmd.addCommand(syncPullCmd);
  program.addCommand(syncCmd);

  const referenceCmd = new Command('reference').description(
    'Fetch and measure reference videos for pacing study',
  );
  const referenceFetchCmd = new Command('fetch')
    .description('Download one reference video for pacing study, outside any edit')
    .argument('<url>', 'Absolute http or https link to the video')
    .option('--name <stem>', 'File stem for the downloaded reference')
    .option('--max-height <pixels>', 'Largest video height to download');
  addGlobalOptions(referenceFetchCmd);
  referenceFetchCmd.action(async (urlArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const nameValue = globals.values.name;
    const maxHeightValue = globals.values.maxHeight;
    const { referenceFetchCommand } = await import('./commands/reference.js');
    recordOutcome(
      command,
      await referenceFetchCommand(
        {
          url: typeof urlArg === 'string' ? urlArg : '',
          ...(typeof nameValue === 'string' ? { name: nameValue } : {}),
          ...(typeof maxHeightValue === 'string' ? { maxHeight: maxHeightValue } : {}),
        },
        buildContext(io, globals),
      ),
    );
  });
  referenceCmd.addCommand(referenceFetchCmd);
  const referenceMeasureCmd = new Command('measure')
    .description('Measure cut timing, motion energy and audio onsets of a reference')
    .argument('<file>', 'Video file to measure')
    .option('--labels <file>', 'Labels file to compare measured events against')
    .option('--crop <x,y,w,h>', 'Crop for motion measurement, as x,y,w,h')
    .option('--scene-threshold <n>', 'Scene-change threshold for cut detection')
    .option('--onset-db <db>', 'Audio onset threshold in decibels')
    .option('--window <seconds>', 'Label match window in seconds')
    .option('--previews <dir>', 'Folder to write one preview still per cut');
  addGlobalOptions(referenceMeasureCmd);
  referenceMeasureCmd.action(async (fileArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const labelsValue = globals.values.labels;
    const cropValue = globals.values.crop;
    const sceneThresholdValue = globals.values.sceneThreshold;
    const onsetDbValue = globals.values.onsetDb;
    const windowValue = globals.values.window;
    const previewsValue = globals.values.previews;
    const { referenceMeasureCommand } = await import('./commands/reference.js');
    recordOutcome(
      command,
      await referenceMeasureCommand(
        {
          file: typeof fileArg === 'string' ? fileArg : '',
          ...(typeof labelsValue === 'string' ? { labels: labelsValue } : {}),
          ...(typeof cropValue === 'string' ? { crop: cropValue } : {}),
          ...(typeof sceneThresholdValue === 'string'
            ? { sceneThreshold: sceneThresholdValue }
            : {}),
          ...(typeof onsetDbValue === 'string' ? { onsetDb: onsetDbValue } : {}),
          ...(typeof windowValue === 'string' ? { windowSeconds: windowValue } : {}),
          ...(typeof previewsValue === 'string' ? { previews: previewsValue } : {}),
        },
        buildContext(io, globals),
      ),
    );
  });
  referenceCmd.addCommand(referenceMeasureCmd);
  program.addCommand(referenceCmd);

  const brollCmd = new Command('broll').description(
    'Index and search rights-cleared B-roll folders',
  );
  const brollIndexCmd = new Command('index')
    .description('Index rights-cleared B-roll folders into the workspace')
    .argument('<folders...>', 'Folders to scan read-only');
  addGlobalOptions(brollIndexCmd);
  brollIndexCmd.action(async (foldersArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const folders = Array.isArray(foldersArg)
      ? foldersArg.filter((item): item is string => typeof item === 'string')
      : [];
    const { brollIndexCommand } = await import('./commands/broll.js');
    recordOutcome(command, await brollIndexCommand({ folders }, buildContext(io, globals)));
  });
  brollCmd.addCommand(brollIndexCmd);
  const brollSearchCmd = new Command('search')
    .description('Search the B-roll library for rights-cleared candidates')
    .argument('<query>', 'Words to search for')
    .option(
      '--folder <dir>',
      'Folder to search instead of the saved index (repeatable)',
      collectValues,
      [],
    )
    .option('--top <n>', 'Most candidates to return')
    .option('--duration <seconds>', 'Trim length wanted per candidate, in seconds');
  addGlobalOptions(brollSearchCmd);
  brollSearchCmd.action(async (queryArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const foldersValue = globals.values.folder;
    const topValue = globals.values.top;
    const durationValue = globals.values.duration;
    const { brollSearchCommand } = await import('./commands/broll.js');
    recordOutcome(
      command,
      await brollSearchCommand(
        {
          query: typeof queryArg === 'string' ? queryArg : '',
          ...(Array.isArray(foldersValue)
            ? { folders: foldersValue.filter((item): item is string => typeof item === 'string') }
            : {}),
          ...(typeof topValue === 'string' ? { top: topValue } : {}),
          ...(typeof durationValue === 'string' ? { duration: durationValue } : {}),
        },
        buildContext(io, globals),
      ),
    );
  });
  brollCmd.addCommand(brollSearchCmd);
  program.addCommand(brollCmd);

  const stationCmd = new Command('station').description('Stations of one edit on a server');
  const stationStatusCmd = new Command('status')
    .description('Show the stations of one edit')
    .argument('<edit>', 'Edit id on the server')
    .option('--server <url>', 'Server base URL (or CUTROOM_SERVER_URL)');
  addGlobalOptions(stationStatusCmd);
  stationStatusCmd.action(async (editArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { stationStatusCommand } = await import('./commands/station.js');
    recordOutcome(
      command,
      await stationStatusCommand(
        typeof editArg === 'string' ? editArg : '',
        {
          ...(typeof globals.values.server === 'string'
            ? { serverUrl: globals.values.server }
            : {}),
        },
        buildContext(io, globals),
      ),
    );
  });
  stationCmd.addCommand(stationStatusCmd);

  const stationApproveCmd = new Command('approve')
    .description('Approve one awaiting station')
    .argument('<edit>', 'Edit id on the server')
    .argument('<station>', 'Station name, such as captions')
    .option('--server <url>', 'Server base URL (or CUTROOM_SERVER_URL)');
  addGlobalOptions(stationApproveCmd);
  stationApproveCmd.action(
    async (editArg: unknown, stationArg: unknown, _options: unknown, command: Command) => {
      const globals = mergedOptions(command);
      const { stationApproveCommand } = await import('./commands/station.js');
      recordOutcome(
        command,
        await stationApproveCommand(
          typeof editArg === 'string' ? editArg : '',
          typeof stationArg === 'string' ? stationArg : '',
          {
            ...(typeof globals.values.server === 'string'
              ? { serverUrl: globals.values.server }
              : {}),
          },
          buildContext(io, globals),
        ),
      );
    },
  );
  stationCmd.addCommand(stationApproveCmd);

  const stationNoteCmd = new Command('note')
    .description('Add a note to one station')
    .argument('<edit>', 'Edit id on the server')
    .argument('<station>', 'Station name, such as captions')
    .argument('<text>', 'Note text in Persian or English')
    .option('--server <url>', 'Server base URL (or CUTROOM_SERVER_URL)')
    .option('--range <a-b>', 'Frame range the note points at, such as 120-240')
    .option('--frame <n>', 'Single frame the note points at');
  addGlobalOptions(stationNoteCmd);
  stationNoteCmd.action(
    async (
      editArg: unknown,
      stationArg: unknown,
      textArg: unknown,
      _options: unknown,
      command: Command,
    ) => {
      const globals = mergedOptions(command);
      const { stationNoteCommand } = await import('./commands/station.js');
      recordOutcome(
        command,
        await stationNoteCommand(
          typeof editArg === 'string' ? editArg : '',
          typeof stationArg === 'string' ? stationArg : '',
          typeof textArg === 'string' ? textArg : '',
          {
            ...(typeof globals.values.server === 'string'
              ? { serverUrl: globals.values.server }
              : {}),
            ...(typeof globals.values.range === 'string' ? { range: globals.values.range } : {}),
            ...(typeof globals.values.frame === 'string' ? { frame: globals.values.frame } : {}),
          },
          buildContext(io, globals),
        ),
      );
    },
  );
  stationCmd.addCommand(stationNoteCmd);
  program.addCommand(stationCmd);

  const cacheCmd = new Command('cache').description(
    'Inspect, prune and verify the workspace cache',
  );
  const cacheStatsCmd = new Command('stats').description('Show cache size and counts');
  addGlobalOptions(cacheStatsCmd);
  cacheStatsCmd.action(async (_options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { cacheStatsCommand } = await import('./commands/cache.js');
    recordOutcome(command, await cacheStatsCommand(buildContext(io, globals)));
  });
  cacheCmd.addCommand(cacheStatsCmd);
  const cachePruneCmd = new Command('prune')
    .description('Remove cache entries down to the size limit')
    .option('--max-size <size>', 'Cache size limit to prune to, such as 20G')
    .option('--yes', 'Confirm the destructive prune');
  addGlobalOptions(cachePruneCmd);
  cachePruneCmd.action(async (_options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const maxSizeValue = globals.values.maxSize;
    const { cachePruneCommand } = await import('./commands/cache.js');
    recordOutcome(
      command,
      await cachePruneCommand(
        {
          ...(typeof maxSizeValue === 'string' ? { maxSize: maxSizeValue } : {}),
          yes: globals.values.yes === true,
        },
        buildContext(io, globals),
      ),
    );
  });
  cacheCmd.addCommand(cachePruneCmd);
  const cacheVerifyCmd = new Command('verify').description(
    'Re-hash cached blobs and report damage',
  );
  addGlobalOptions(cacheVerifyCmd);
  cacheVerifyCmd.action(async (_options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { cacheVerifyCommand } = await import('./commands/cache.js');
    recordOutcome(command, await cacheVerifyCommand(buildContext(io, globals)));
  });
  cacheCmd.addCommand(cacheVerifyCmd);
  program.addCommand(cacheCmd);

  const pullCmd = new Command('pull')
    .description('Pull one edit and its format from the database into a folder')
    .argument('<edit-id>', 'Edit id to pull')
    .argument('[dir]', 'Destination workspace folder (default: the current folder)');
  addGlobalOptions(pullCmd);
  pullCmd.action(
    async (editIdArg: unknown, dirArg: unknown, _options: unknown, command: Command) => {
      const globals = mergedOptions(command);
      const { pullCommand } = await import('./commands/pull.js');
      recordOutcome(
        command,
        await pullCommand(
          {
            editId: typeof editIdArg === 'string' ? editIdArg : '',
            ...(typeof dirArg === 'string' ? { dir: dirArg } : {}),
          },
          buildContext(io, globals),
        ),
      );
    },
  );
  program.addCommand(pullCmd);

  const pushCmd = new Command('push')
    .description('Push a changed edit spec back as a new version')
    .argument('[dir]', 'Pulled edit folder or workspace folder (default: the current folder)');
  addGlobalOptions(pushCmd);
  pushCmd.action(async (dirArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { pushCommand } = await import('./commands/push.js');
    recordOutcome(
      command,
      await pushCommand(
        { ...(typeof dirArg === 'string' ? { dir: dirArg } : {}) },
        buildContext(io, globals),
      ),
    );
  });
  program.addCommand(pushCmd);

  const exportCmd = new Command('export')
    .description('Write every format and edit as plain files, never media')
    .option('--dir <path>', 'Export folder (default ./export)');
  addGlobalOptions(exportCmd);
  exportCmd.action(async (_options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { exportCommand } = await import('./commands/export.js');
    recordOutcome(
      command,
      await exportCommand(
        {
          ...(typeof globals.values.dir === 'string' ? { dir: globals.values.dir } : {}),
        },
        buildContext(io, globals),
      ),
    );
  });
  program.addCommand(exportCmd);

  const importCmd = new Command('import')
    .description('Import format files as creator and format versions')
    .option('--formats <dir>', 'Workspace folder holding formats/, or the formats folder itself')
    .option('--dry-run', 'Report what would be imported and write nothing');
  addGlobalOptions(importCmd);
  importCmd.action(async (_options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { importCommand } = await import('./commands/import.js');
    recordOutcome(
      command,
      await importCommand(
        {
          ...(typeof globals.values.formats === 'string'
            ? { formats: globals.values.formats }
            : {}),
          dryRun: globals.values.dryRun === true,
        },
        buildContext(io, globals),
      ),
    );
  });
  program.addCommand(importCmd);

  const projectCmd = new Command('project').description('Projects on a server');
  const projectNewCmd = new Command('new')
    .description('Create a project; you become its owner')
    .argument('<name>', 'Project name')
    .option('--server <url>', 'Server base URL (or CUTROOM_SERVER_URL)')
    .option('--priority <priority>', 'Project priority')
    .option('--daily-limit <seconds>', 'Daily slot-seconds limit');
  addGlobalOptions(projectNewCmd);
  projectNewCmd.action(async (nameArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { projectNewCommand } = await import('./commands/project.js');
    recordOutcome(
      command,
      await projectNewCommand(
        typeof nameArg === 'string' ? nameArg : '',
        {
          ...(typeof globals.values.server === 'string'
            ? { serverUrl: globals.values.server }
            : {}),
          ...(typeof globals.values.priority === 'string'
            ? { priority: globals.values.priority }
            : {}),
          ...(typeof globals.values.dailyLimit === 'string'
            ? { dailyLimit: globals.values.dailyLimit }
            : {}),
        },
        buildContext(io, globals),
      ),
    );
  });
  projectCmd.addCommand(projectNewCmd);

  const projectListCmd = new Command('list')
    .description('List the projects you belong to')
    .option('--server <url>', 'Server base URL (or CUTROOM_SERVER_URL)');
  addGlobalOptions(projectListCmd);
  projectListCmd.action(async (_options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { projectListCommand } = await import('./commands/project.js');
    recordOutcome(
      command,
      await projectListCommand(
        {
          ...(typeof globals.values.server === 'string'
            ? { serverUrl: globals.values.server }
            : {}),
        },
        buildContext(io, globals),
      ),
    );
  });
  projectCmd.addCommand(projectListCmd);

  const projectMembersCmd = new Command('members')
    .description("List a project's members, or add one with --add and --role")
    .argument('<project>', 'Project id on the server')
    .option('--server <url>', 'Server base URL (or CUTROOM_SERVER_URL)')
    .option('--add <user>', 'Account id to add or re-role in the project')
    .option('--role <role>', 'Role to grant the added member: owner, approver, operator or viewer');
  addGlobalOptions(projectMembersCmd);
  projectMembersCmd.action(async (projectArg: unknown, _options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { projectMembersCommand } = await import('./commands/project.js');
    recordOutcome(
      command,
      await projectMembersCommand(
        typeof projectArg === 'string' ? projectArg : '',
        {
          ...(typeof globals.values.server === 'string'
            ? { serverUrl: globals.values.server }
            : {}),
          ...(typeof globals.values.add === 'string' ? { add: globals.values.add } : {}),
          ...(typeof globals.values.role === 'string' ? { role: globals.values.role } : {}),
        },
        buildContext(io, globals),
      ),
    );
  });
  projectCmd.addCommand(projectMembersCmd);
  program.addCommand(projectCmd);

  const skillsCmd = new Command('skills').description(
    'Install, check and list the Cutroom skill pack',
  );
  const skillsInstallCmd = new Command('install')
    .description('Install the Cutroom skill pack for one or every agent')
    .option('--agent <agent>', 'Agent: claude, codex, opencode, cursor, agy or all')
    .option('--scope <scope>', 'Install scope: user or project')
    .option('--with-hyperframes', 'Also install the pinned official HyperFrames skills', false);
  addGlobalOptions(skillsInstallCmd);
  skillsInstallCmd.action(async (_options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { skillsInstallCommand } = await import('./commands/skills.js');
    recordOutcome(
      command,
      skillsInstallCommand(
        {
          ...(typeof globals.values.agent === 'string' ? { agent: globals.values.agent } : {}),
          ...(typeof globals.values.scope === 'string' ? { scope: globals.values.scope } : {}),
          withHyperframes: globals.values.withHyperframes === true,
        },
        buildContext(io, globals),
      ),
    );
  });
  skillsCmd.addCommand(skillsInstallCmd);

  const skillsCheckCmd = new Command('check')
    .description('Warn when installed skill versions differ from this CLI')
    .option('--agent <agent>', 'Agent: claude, codex, opencode, cursor, agy or all')
    .option('--scope <scope>', 'Install scope: user or project');
  addGlobalOptions(skillsCheckCmd);
  skillsCheckCmd.action(async (_options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { skillsCheckCommand } = await import('./commands/skills.js');
    recordOutcome(
      command,
      skillsCheckCommand(
        {
          ...(typeof globals.values.agent === 'string' ? { agent: globals.values.agent } : {}),
          ...(typeof globals.values.scope === 'string' ? { scope: globals.values.scope } : {}),
        },
        buildContext(io, globals),
      ),
    );
  });
  skillsCmd.addCommand(skillsCheckCmd);

  const skillsListCmd = new Command('list').description('List every skill in the Cutroom pack');
  addGlobalOptions(skillsListCmd);
  skillsListCmd.action(async (_options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { skillsListCommand } = await import('./commands/skills.js');
    recordOutcome(command, skillsListCommand(buildContext(io, globals)));
  });
  skillsCmd.addCommand(skillsListCmd);
  program.addCommand(skillsCmd);

  return program;
}

/**
 * Commander option collector for repeatable flags (`--at`, `--folder`):
 * each use appends one value to the list gathered so far.
 *
 * @param value - One flag value as given.
 * @param previous - Values collected from earlier uses.
 * @returns The extended list.
 */
function collectValues(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/**
 * Runs one `cutroom` invocation end to end (parse, dispatch, render)
 * and returns the frozen exit code instead of exiting, so tests and the
 * binary share exactly one wiring. Help and version go to stdout at
 * code 0; usage errors take code 2; interrupted runs take 130.
 *
 * @param args - Arguments after `cutroom`.
 * @param io - Host IO (output sinks, cwd, environment, injections).
 * @returns The process exit code for this invocation.
 */
export async function runCli(args: readonly string[], io: CliIO): Promise<number> {
  const startedAtMs = performance.now();
  const state: RunState = {};
  const program = buildProgram(io, state);
  configureCommand(program, io, args.includes('--json'), state);
  try {
    await program.parseAsync([...args], { from: 'user' });
  } catch (error) {
    return await handleRunError(error, args, io, state, startedAtMs);
  }
  if (state.outcome === undefined || state.globals === undefined) {
    // Commander showed help or the version without an action outcome.
    return 0;
  }
  return await finishOutcome(state.outcome, state.globals, io, startedAtMs);
}

/**
 * The real binary entry point: wires `process` into {@link runCli} and
 * stores the result as the process exit code (the one place allowed to
 * touch `process.exitCode`). SIGINT and SIGTERM abort the run through
 * the signal so the exit code becomes the frozen 130.
 *
 * @param argv - Arguments after the binary name.
 */
export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const controller = new AbortController();
  const onSignal = (): void => {
    controller.abort();
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    process.exitCode = await runCli(argv, {
      writeOut: (text: string): void => {
        process.stdout.write(text);
      },
      writeErr: (text: string): void => {
        process.stderr.write(text);
      },
      cwd: process.cwd(),
      env: process.env,
      isTTY: process.stdout.isTTY,
      signal: controller.signal,
    });
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
}
