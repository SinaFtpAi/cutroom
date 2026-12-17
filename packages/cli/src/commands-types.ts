/**
 * One command-line flag as data: its spelling, whether it takes a value,
 * the value placeholder shown in help, any fixed choices, and whether it
 * may be repeated. The CLI skeleton (P1.12) builds commander from this
 * table instead of re-typing the frozen spellings of architecture section 7.
 */
export interface CliFlag {
  name: string;
  description: string;
  takesValue: boolean;
  valueName?: string;
  choices?: readonly string[];
  multiple?: boolean;
}

/**
 * One invocable command entry as data. Subcommands are leaf entries with a
 * space in the name (for example `blocks list`), matching how the command
 * is typed after `cutwright`. Positional arguments stay in `args` as the
 * usage text section 7 writes them.
 */
export interface CliCommand {
  name: string;
  description: string;
  args?: string;
  flags: readonly CliFlag[];
}

/**
 * Flags accepted by every command (architecture section 7, global line).
 */
export const GLOBAL_FLAGS: readonly CliFlag[] = [
  { name: '--json', description: 'Print one JSON envelope', takesValue: false },
  { name: '--quiet', description: 'Print only findings and the result', takesValue: false },
  { name: '--debug', description: 'Show stack traces for failures', takesValue: false },
  { name: '--no-color', description: 'Disable coloured output', takesValue: false },
  {
    name: '--workspace',
    description: 'Workspace folder to work in',
    takesValue: true,
    valueName: '<dir>',
  },
];

/**
 * Frozen exit codes (architecture section 7): success, findings with an
 * error or a failed run, usage error, a human gate waiting, interrupted.
 */
export const EXIT_CODES = {
  success: 0,
  findingsError: 1,
  usageError: 2,
  humanGateWaiting: 3,
  interrupted: 130,
} as const;

/**
 * Inferred exit-code union: `0 | 1 | 2 | 3 | 130`.
 */
export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];
