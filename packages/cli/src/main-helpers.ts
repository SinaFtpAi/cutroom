import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Command, CommanderError } from 'commander';

import type { CliIO, CommandContext, CommandOutcome } from './render.js';

/**
 * Reads the envelope version from the core package file. Startup and
 * `--version` need this value before any command module is loaded, so
 * reading one small JSON file avoids importing the core module graph.
 *
 * @returns The version text, for example `0.1.0`.
 */
export function readEnvelopeVersion(): string {
  const packagePath = fileURLToPath(new URL('../../core/package.json', import.meta.url));
  const parsed = JSON.parse(readFileSync(packagePath, 'utf8')) as { version?: unknown };
  if (typeof parsed.version !== 'string' || parsed.version === '') {
    throw new Error('Reading the Cutwright version from packages/core/package.json failed.');
  }
  return parsed.version;
}

/**
 * Global flags merged from every level of the command chain, plus the raw
 * option values command handlers read their own switches (`--key`,
 * `--target`, `--fix`) from.
 */
export interface MergedGlobals {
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
export interface RunState {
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
export function mergedOptions(command: Command): MergedGlobals {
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
export function addGlobalOptions(command: Command): Command {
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
export function buildContext(io: CliIO, globals: MergedGlobals): CommandContext {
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
  return first ?? 'cutwright';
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
export async function finishOutcome(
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
 * text is only captured to quote the mistake), `CutwrightError`s render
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
export async function handleRunError(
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
    const { finding } = await import('@cutwright/core');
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
  const { CutwrightError, finding } = await import('@cutwright/core');
  if (error instanceof CutwrightError) {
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
export function configureCommand(
  command: Command,
  io: CliIO,
  jsonMode: boolean,
  state: RunState,
): void {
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
export function parseJobsToken(token: unknown): number | undefined {
  if (typeof token !== 'string' || !/^[0-9]+$/.test(token)) {
    return undefined;
  }
  const jobs = Number(token);
  return Number.isSafeInteger(jobs) && jobs >= 1 ? jobs : undefined;
}

/**
 * Commander option collector for repeatable flags (`--at`, `--folder`):
 * each use appends one value to the list gathered so far.
 *
 * @param value - One flag value as given.
 * @param previous - Values collected from earlier uses.
 * @returns The extended list.
 */
export function collectValues(value: string, previous: string[]): string[] {
  return [...previous, value];
}
