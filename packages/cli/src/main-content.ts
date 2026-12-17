import { Command } from 'commander';

import type { CliIO, CommandOutcome } from './render.js';
import { addGlobalOptions, buildContext, collectValues, mergedOptions } from './main-helpers.js';

/**
 * Registers the content CLI commands on the program.
 */
export function registerContentCommands(
  program: Command,
  io: CliIO,
  recordOutcome: (leaf: Command, outcome: CommandOutcome) => void,
): void {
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
    .option('--server <url>', 'Server base URL (or CUTWRIGHT_SERVER_URL)');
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
    .option('--server <url>', 'Server base URL (or CUTWRIGHT_SERVER_URL)');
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
    .option('--server <url>', 'Server base URL (or CUTWRIGHT_SERVER_URL)')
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
    .option('--dir <path>', 'Export folder (default ./export)')
    .option('--config <file>', 'Factory config file');
  addGlobalOptions(exportCmd);
  exportCmd.action(async (_options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { exportCommand } = await import('./commands/export.js');
    recordOutcome(
      command,
      await exportCommand(
        {
          ...(typeof globals.values.dir === 'string' ? { dir: globals.values.dir } : {}),
          ...(typeof globals.values.config === 'string' ? { config: globals.values.config } : {}),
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
    .option('--server <url>', 'Server base URL (or CUTWRIGHT_SERVER_URL)')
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
    .option('--server <url>', 'Server base URL (or CUTWRIGHT_SERVER_URL)');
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
    .option('--server <url>', 'Server base URL (or CUTWRIGHT_SERVER_URL)')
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
    'Install, check and list the Cutwright skill pack',
  );
  const skillsInstallCmd = new Command('install')
    .description('Install the Cutwright skill pack for one or every agent')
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

  const skillsListCmd = new Command('list').description('List every skill in the Cutwright pack');
  addGlobalOptions(skillsListCmd);
  skillsListCmd.action(async (_options: unknown, command: Command) => {
    const globals = mergedOptions(command);
    const { skillsListCommand } = await import('./commands/skills.js');
    recordOutcome(command, skillsListCommand(buildContext(io, globals)));
  });
  skillsCmd.addCommand(skillsListCmd);
  program.addCommand(skillsCmd);
}
