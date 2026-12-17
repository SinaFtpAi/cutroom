import { COMMANDS_EARLY } from './commands-catalog-a.js';
import { COMMANDS_LATE } from './commands-catalog-b.js';
import type { CliCommand } from './commands-types.js';

export { EXIT_CODES, GLOBAL_FLAGS } from './commands-types.js';
export type { CliFlag, CliCommand, ExitCode } from './commands-types.js';

/**
 * Every command name and core flag of architecture section 7, as data only.
 * Help text and behaviour belong to the command implementations (P1.12 on).
 */
export const COMMANDS: readonly CliCommand[] = [...COMMANDS_EARLY, ...COMMANDS_LATE];
