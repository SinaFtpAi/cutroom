import { Command } from 'commander';

import type { CliIO, CommandOutcome } from './render.js';
import { addGlobalOptions, buildContext, collectValues, mergedOptions } from './main-helpers.js';

import type { SyncArgs } from './commands/sync.js';

/**
 * Registers the media CLI commands on the program.
 */
export function registerMediaCommands(
  program: Command,
  io: CliIO,
  recordOutcome: (leaf: Command, outcome: CommandOutcome) => void,
): void {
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
    .option('--queue <file>', 'Queue file to use (default .cutwright/gpu-queue.jsonl)')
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
    .option('--queue <file>', 'Queue file to use (default .cutwright/gpu-queue.jsonl)');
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
    .option('--queue <file>', 'Queue file to use (default .cutwright/gpu-queue.jsonl)');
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
    .option('--local', 'Serve locally: no login, no database, state under .cutwright/local')
    .option('--server', 'Force server mode with PostgreSQL and login')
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
          local: globals.values.local === true,
          server: globals.values.server === true,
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
  // CUTWRIGHT_TOKEN so it never sits in argv or shell history (P9.12).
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
}
