import { PROJECT_ROLES } from '@cutwright/schema';

import { ISSUE_VERDICTS } from './commands/issues-vocabulary.js';
import type { CliCommand } from './commands-types.js';

/**
 * Second half of the command table from architecture section 7, split by
 * responsibility so no source file exceeds the file-size limit.
 */
export const COMMANDS_LATE: readonly CliCommand[] = [
  // >>> P8 begin: CPU engines.
  //   Commands: bench, gpu submit, gpu status, gpu drain.
  {
    name: 'bench',
    description: 'Run registry engines on fixed fixtures and write the host bench report',
    flags: [
      {
        name: '--node',
        description: 'Bench only this node kind',
        takesValue: true,
        valueName: '<kind>',
      },
      {
        name: '--engine',
        description: 'Bench only this engine name',
        takesValue: true,
        valueName: '<name>',
      },
      {
        name: '--fixture',
        description: 'Bench only this fixture id from bench/fixtures.yaml',
        takesValue: true,
        valueName: '<id>',
      },
    ],
  },
  {
    name: 'gpu submit',
    description: 'Submit one allowlisted GPU job to the workspace GPU queue',
    args: '<matte|transcribe|depth|segment>',
    flags: [
      {
        name: '--input',
        description: 'Job input as name=path inside the workspace (repeatable)',
        takesValue: true,
        valueName: 'name=path',
        multiple: true,
      },
      {
        name: '--param',
        description: 'Typed tool param as name=value (repeatable)',
        takesValue: true,
        valueName: 'name=value',
        multiple: true,
      },
      {
        name: '--output-dir',
        description: 'Output folder inside the workspace (default gpu-out/<kind>)',
        takesValue: true,
        valueName: '<dir>',
      },
      {
        name: '--queue',
        description: 'Queue file to use (default .cutwright/gpu-queue.jsonl)',
        takesValue: true,
        valueName: '<file>',
      },
      {
        name: '--memory-mb',
        description: 'Memory cap in megabytes for the queued job',
        takesValue: true,
        valueName: '<n>',
      },
    ],
  },
  {
    name: 'gpu status',
    description: 'Show the jobs in the workspace GPU queue and their statuses',
    flags: [
      {
        name: '--queue',
        description: 'Queue file to use (default .cutwright/gpu-queue.jsonl)',
        takesValue: true,
        valueName: '<file>',
      },
    ],
  },
  {
    name: 'gpu drain',
    description: 'Execute the pending GPU queue jobs under the GPU lock',
    flags: [
      {
        name: '--queue',
        description: 'Queue file to use (default .cutwright/gpu-queue.jsonl)',
        takesValue: true,
        valueName: '<file>',
      },
    ],
  },
  // <<< P8 end.

  // >>> P9 begin: server and database.
  //   Commands: db migrate, db status, serve, user, worker, station, project, sync push, sync pull,
  //   pull, push, export, import (P11.14).
  {
    name: 'db migrate',
    description: 'Apply pending database migrations with the migrator role',
    flags: [
      {
        name: '--config',
        description: 'Factory config file',
        takesValue: true,
        valueName: '<file>',
      },
      {
        name: '--dry-run',
        description: 'Report pending migrations and apply nothing',
        takesValue: false,
      },
    ],
  },
  {
    name: 'db status',
    description: 'Report applied and pending database migrations',
    flags: [
      {
        name: '--config',
        description: 'Factory config file',
        takesValue: true,
        valueName: '<file>',
      },
      {
        name: '--dry-run',
        description: 'Report migration status without changing the database',
        takesValue: false,
      },
    ],
  },
  {
    name: 'serve',
    description: 'Run the factory HTTP API server',
    flags: [
      {
        name: '--config',
        description: 'Factory config file',
        takesValue: true,
        valueName: '<file>',
      },
      { name: '--dev', description: 'Serve with the dev file account store', takesValue: false },
      {
        name: '--local',
        description: 'Serve locally: no login, no database, state under .cutwright/local',
        takesValue: false,
      },
      {
        name: '--server',
        description: 'Force server mode with PostgreSQL and login',
        takesValue: false,
      },
    ],
  },
  {
    name: 'user add',
    description: 'Create a user account',
    args: '<name>',
    flags: [],
  },
  { name: 'user list', description: 'List user accounts', flags: [] },
  {
    name: 'user password',
    description: 'Change a user password',
    args: '<name>',
    flags: [],
  },
  {
    name: 'station status',
    description: 'Show the stations of one edit on a server',
    args: '<edit>',
    flags: [
      {
        name: '--server',
        description: 'Server base URL (or CUTWRIGHT_SERVER_URL)',
        takesValue: true,
        valueName: '<url>',
      },
    ],
  },
  {
    name: 'station approve',
    description: 'Approve one awaiting station on a server',
    args: '<edit> <station>',
    flags: [
      {
        name: '--server',
        description: 'Server base URL (or CUTWRIGHT_SERVER_URL)',
        takesValue: true,
        valueName: '<url>',
      },
    ],
  },
  {
    name: 'station note',
    description: 'Add a note to one station on a server',
    args: '<edit> <station> "<text>"',
    flags: [
      {
        name: '--server',
        description: 'Server base URL (or CUTWRIGHT_SERVER_URL)',
        takesValue: true,
        valueName: '<url>',
      },
      {
        name: '--range',
        description: 'Frame range the note points at, such as 120-240',
        takesValue: true,
        valueName: 'a-b',
      },
      {
        name: '--frame',
        description: 'Single frame the note points at',
        takesValue: true,
        valueName: 'n',
      },
    ],
  },
  {
    name: 'worker',
    description: 'Run jobs from a pool until interrupted',
    flags: [
      {
        name: '--pool',
        description: 'Job pool to claim from',
        takesValue: true,
        valueName: '<name>',
        choices: ['heavy', 'render', 'light', 'agent'],
      },
      {
        name: '--slots',
        description: 'How many jobs this worker runs at once',
        takesValue: true,
        valueName: 'N',
      },
    ],
  },
  {
    name: 'sync push',
    description: 'Push unsent issue and feedback events to the server',
    flags: [
      {
        name: '--server',
        description: 'Base URL of the factory server',
        takesValue: true,
        valueName: '<url>',
      },
    ],
  },
  {
    name: 'sync pull',
    description: 'Fetch formats into the workspace read-only',
    flags: [
      {
        name: '--server',
        description: 'Base URL of the factory server',
        takesValue: true,
        valueName: '<url>',
      },
    ],
  },
  {
    name: 'pull',
    description: 'Pull one edit and its format from the database into a folder',
    args: '<edit-id> [dir]',
    flags: [],
  },
  {
    name: 'push',
    description: 'Push a changed edit spec back as a new version',
    args: '[dir]',
    flags: [],
  },
  {
    name: 'export',
    description: 'Write every format and edit as plain files, never media',
    flags: [
      {
        name: '--dir',
        description: 'Export folder (default ./export)',
        takesValue: true,
        valueName: '<path>',
      },
      {
        name: '--config',
        description: 'Factory config file',
        takesValue: true,
        valueName: '<file>',
      },
    ],
  },
  {
    name: 'import',
    description: 'Import format files as creator and format versions',
    flags: [
      {
        name: '--formats',
        description: 'Workspace folder holding formats/, or the formats folder itself',
        takesValue: true,
        valueName: '<dir>',
      },
      {
        name: '--dry-run',
        description: 'Report what would be imported and write nothing',
        takesValue: false,
      },
    ],
  },
  {
    name: 'project new',
    description: 'Create a project on a server; you become its owner',
    args: '<name>',
    flags: [
      {
        name: '--server',
        description: 'Server base URL (or CUTWRIGHT_SERVER_URL)',
        takesValue: true,
        valueName: '<url>',
      },
      {
        name: '--priority',
        description: 'Project priority',
        takesValue: true,
        valueName: '<priority>',
        choices: ['urgent', 'high', 'normal', 'low'],
      },
      {
        name: '--daily-limit',
        description: 'Daily slot-seconds limit for the project',
        takesValue: true,
        valueName: '<seconds>',
      },
    ],
  },
  {
    name: 'project list',
    description: 'List the projects you belong to on a server',
    flags: [
      {
        name: '--server',
        description: 'Server base URL (or CUTWRIGHT_SERVER_URL)',
        takesValue: true,
        valueName: '<url>',
      },
    ],
  },
  {
    name: 'project members',
    description: "List a project's members, or add one with --add and --role",
    args: '<project>',
    flags: [
      {
        name: '--server',
        description: 'Server base URL (or CUTWRIGHT_SERVER_URL)',
        takesValue: true,
        valueName: '<url>',
      },
      {
        name: '--add',
        description: 'Account id to add or re-role in the project',
        takesValue: true,
        valueName: '<user>',
      },
      {
        name: '--role',
        description: 'Role to grant the added member',
        takesValue: true,
        valueName: '<role>',
        choices: PROJECT_ROLES,
      },
    ],
  },
  // <<< P9 end.

  // >>> P10 begin: app.
  //   Commands: none planned; the app is served by serve.
  // <<< P10 end.

  // >>> P11 begin: knowledge: skills, docs, formats, demo workspace.
  //   Commands: skills install, skills check, skills list.
  {
    name: 'skills install',
    description: 'Install the Cutwright skill pack for one or every agent',
    flags: [
      {
        name: '--agent',
        description: 'Agent: claude, codex, opencode, cursor, agy or all',
        takesValue: true,
        valueName: '<agent>',
        choices: ['claude', 'codex', 'opencode', 'cursor', 'agy', 'all'],
      },
      {
        name: '--scope',
        description: 'Install scope: user or project',
        takesValue: true,
        valueName: '<scope>',
        choices: ['user', 'project'],
      },
      {
        name: '--with-hyperframes',
        description: 'Also install the pinned official HyperFrames skills',
        takesValue: false,
      },
    ],
  },
  {
    name: 'skills check',
    description: 'Warn when installed skill versions differ from this CLI',
    flags: [
      {
        name: '--agent',
        description: 'Agent: claude, codex, opencode, cursor, agy or all',
        takesValue: true,
        valueName: '<agent>',
        choices: ['claude', 'codex', 'opencode', 'cursor', 'agy', 'all'],
      },
      {
        name: '--scope',
        description: 'Install scope: user or project',
        takesValue: true,
        valueName: '<scope>',
        choices: ['user', 'project'],
      },
    ],
  },
  { name: 'skills list', description: 'List every skill in the Cutwright pack', flags: [] },
  // <<< P11 end.

  // >>> P12 begin: agents.
  //   Commands: agents; action runs the registry action by name.
  {
    name: 'action',
    description: 'List registry actions or run one through the server',
    args: '[name]',
    flags: [
      {
        name: '--input',
        description: 'Action input as one JSON object',
        takesValue: true,
        valueName: '<json>',
      },
      {
        name: '--confirm',
        description: 'Confirm a destructive or publish action',
        takesValue: false,
      },
    ],
  },
  // <<< P12 end.

  // >>> P13 begin: learning.
  //   Commands: issues audit, issues close and the learn and judge commands, as P13 names them.
  {
    name: 'issues audit',
    description: 'List open issues grouped and ordered (regressed first)',
    flags: [
      {
        name: '--server',
        description: 'Server base URL for the server issues audit',
        takesValue: true,
        valueName: '<url>',
      },
    ],
  },
  {
    name: 'issues close',
    description: 'Record a verdict on one issue on the server',
    args: '<id>',
    flags: [
      {
        name: '--verdict',
        description: 'Verdict: fix, wontfix, duplicate, needs-info or fixed',
        takesValue: true,
        valueName: '<verdict>',
        choices: [...ISSUE_VERDICTS, 'fixed'],
      },
      {
        name: '--note',
        description: 'Verdict reason or note',
        takesValue: true,
        valueName: '<text>',
      },
      {
        name: '--duplicate-of',
        description: 'Primary issue id for a duplicate verdict',
        takesValue: true,
        valueName: '<id>',
      },
      {
        name: '--fix-commit',
        description: 'Commit that fixed the issue',
        takesValue: true,
        valueName: '<sha>',
      },
      {
        name: '--fix-test',
        description: 'Regression test path for the fix',
        takesValue: true,
        valueName: '<path>',
      },
      {
        name: '--server',
        description: 'Server base URL for the issue verdict',
        takesValue: true,
        valueName: '<url>',
      },
    ],
  },
  // <<< P13 end.

  // >>> P14 begin: self-hosting and extensions.
  //   Commands: import --formats and the extension commands, as P14 names them.
  // <<< P14 end.
];
