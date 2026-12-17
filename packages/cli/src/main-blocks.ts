import { Command } from 'commander';

import type { CliIO, CommandOutcome } from './render.js';
import { addGlobalOptions, buildContext, mergedOptions } from './main-helpers.js';

/**
 * Registers the blocks CLI commands on the program.
 */
export function registerBlocksCommands(
  program: Command,
  io: CliIO,
  recordOutcome: (leaf: Command, outcome: CommandOutcome) => void,
): void {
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
}
