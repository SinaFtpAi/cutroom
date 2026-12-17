/**
 * Stable name of the `@cutwright/cli` package.
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutwright/cli' as const;

export { COMMANDS, EXIT_CODES, GLOBAL_FLAGS } from './commands.js';
export type { CliCommand, CliFlag, ExitCode } from './commands.js';
export { exitCodeForFindings } from './exit.js';
export { main, runCli } from './main.js';
export { actionCliBindings, actionCommand, createServerActionExecutor } from './commands/action.js';
export type {
  ActionCliExecutor,
  ActionCliExecutorRequest,
  ActionCliExecutorResult,
  ActionCommandArgs,
} from './commands/action.js';
export {
  issuesAuditCommand,
  issuesCloseCommand,
  issuesListCommand,
  issuesShowCommand,
} from './commands/issues.js';
export {
  IssueAuditEntrySchema,
  IssueShowResultSchema,
  IssuesAuditResultSchema,
  IssuesCloseResultSchema,
  IssuesListResultSchema,
} from './commands/issues.js';
export type { IssueAuditEntry, IssuesAuditArgs, IssuesCloseArgs } from './commands/issues.js';
export { exportTimelineCommand } from './commands/export-timeline.js';
export type {
  ExportTimelineArgs,
  ExportTimelineDrop,
  ExportTimelineResult,
} from './commands/export-timeline.js';
export { reportCommand } from './commands/report.js';
export { renderOutcome, sortFindings } from './render.js';
export type {
  CliIO,
  CommandContext,
  CommandOutcome,
  RenderOptions,
  SoundBridgeOptions,
  SoundBridgeResult,
  SoundBridgeRunner,
} from './render.js';
