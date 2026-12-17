import { Command } from 'commander';
import { applyDeprecatedEnvAliases } from './env-aliases.js';

import type { CliIO, CommandOutcome } from './render.js';
import {
  addGlobalOptions,
  configureCommand,
  finishOutcome,
  handleRunError,
  mergedOptions,
  readEnvelopeVersion,
} from './main-helpers.js';
import type { RunState } from './main-helpers.js';
import { registerBlocksCommands } from './main-blocks.js';
import { registerContentCommands } from './main-content.js';
import { registerCoreCommands } from './main-core.js';
import { registerMediaCommands } from './main-media.js';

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
    .name('cutwright')
    .description('Edit reels and stories from data files, with no code per reel.')
    .version(readEnvelopeVersion());
  addGlobalOptions(program);
  program.action(async (_options: unknown, command: Command) => {
    const { finding } = await import('@cutwright/core');
    recordOutcome(command, {
      command: 'cutwright',
      findings: [
        finding('CR-E8001', {
          message: 'No command given.',
          hint: 'Run cutwright --help to see the commands, then cutwright <command> --help for one command.',
        }),
      ],
    });
  });
  registerCoreCommands(program, io, recordOutcome);
  registerBlocksCommands(program, io, recordOutcome);
  registerMediaCommands(program, io, recordOutcome);
  registerContentCommands(program, io, recordOutcome);

  return program;
}
/**
 * Runs one `cutwright` invocation end to end (parse, dispatch, render)
 * and returns the frozen exit code instead of exiting, so tests and the
 * binary share exactly one wiring. Help and version go to stdout at
 * code 0; usage errors take code 2; interrupted runs take 130.
 *
 * @param args - Arguments after `cutwright`.
 * @param io - Host IO (output sinks, cwd, environment, injections).
 * @returns The process exit code for this invocation.
 */
export async function runCli(args: readonly string[], io: CliIO): Promise<number> {
  applyDeprecatedEnvAliases(io.env, io.writeErr);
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
