/**
 * Stable name of the `@cutroom/cli` package.
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutroom/cli' as const;

export { COMMANDS, EXIT_CODES, GLOBAL_FLAGS } from './commands.js';
export type { CliCommand, CliFlag, ExitCode } from './commands.js';
