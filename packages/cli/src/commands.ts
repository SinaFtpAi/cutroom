import { PROJECT_ROLES, STATION_NAMES } from '@cutroom/schema';

import { ISSUE_VERDICTS } from './commands/issues-vocabulary.js';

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
 * is typed after `cutroom`. Positional arguments stay in `args` as the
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

/**
 * Every command name and core flag of architecture section 7, as data only.
 * Help text and behaviour belong to the command implementations (P1.12 on).
 */
export const COMMANDS: readonly CliCommand[] = [
  {
    name: 'init',
    description: 'Create a workspace',
    args: '[dir]',
    flags: [{ name: '--demo', description: 'Seed the neutral demo workspace', takesValue: false }],
  },
  {
    name: 'new',
    description: 'Start a new reel or story edit',
    args: '<reel|story> <creator> <slug>',
    flags: [],
  },
  {
    name: 'doctor',
    description: 'Check the local setup, repairing it with --fix',
    flags: [{ name: '--fix', description: 'Repair what can be repaired', takesValue: false }],
  },
  { name: 'lint', description: 'Statically check a path', args: '[path]', flags: [] },
  {
    name: 'check',
    description: 'Lint plus one browser session of runtime audits',
    args: '[path]',
    flags: [
      {
        name: '--at',
        description: 'Pipeline time to audit',
        takesValue: true,
        valueName: '<t>',
        multiple: true,
      },
      { name: '--snapshots', description: 'Capture audit snapshots', takesValue: false },
    ],
  },
  {
    name: 'plan',
    description: 'Show the run plan without executing it',
    args: '[path]',
    flags: [
      { name: '--explain', description: 'Explain cache hits and misses', takesValue: false },
      {
        name: '--target',
        description: 'Plan up to one node or asset',
        takesValue: true,
        valueName: '<node|asset>',
      },
    ],
  },
  {
    name: 'run',
    description: 'Execute the plan for an edit',
    args: '[path]',
    flags: [
      {
        name: '--until',
        description: 'Run until this node',
        takesValue: true,
        valueName: '<node>',
      },
      {
        name: '--from',
        description: 'Run from this node, ancestors done or cached',
        takesValue: true,
        valueName: '<node>',
      },
      {
        name: '--force',
        description: 'Ignore the cache for this node',
        takesValue: true,
        valueName: '<node>',
      },
      {
        name: '--jobs',
        description: 'How many nodes may run at once',
        takesValue: true,
        valueName: 'N',
      },
      {
        name: '--profile',
        description: 'Render profile',
        takesValue: true,
        valueName: '<profile>',
        choices: ['draft', 'final'],
      },
      { name: '--no-cache', description: 'Ignore cached node results', takesValue: false },
    ],
  },
  {
    name: 'render',
    description: 'Render one layer or frame range',
    args: '[path]',
    flags: [
      {
        name: '--layer',
        description: 'Layer to render',
        takesValue: true,
        valueName: '<layer>',
        choices: ['back', 'front', 'wall', 'full'],
      },
      {
        name: '--frames',
        description: 'Frame range to render, as a-b',
        takesValue: true,
        valueName: 'a-b',
      },
      {
        name: '--profile',
        description: 'Render profile',
        takesValue: true,
        valueName: '<profile>',
        choices: ['draft', 'final'],
      },
    ],
  },
  {
    name: 'picks',
    description: 'Open or inspect the picks gate',
    args: '[path]',
    flags: [
      { name: '--open', description: 'Open the picks page', takesValue: false },
      { name: '--read', description: 'Read the saved choices', takesValue: false },
      { name: '--status', description: 'Show the gate status', takesValue: false },
    ],
  },
  {
    name: 'review',
    description: 'Open or inspect the review page',
    args: '[path]',
    flags: [
      { name: '--open', description: 'Open the review page', takesValue: false },
      { name: '--status', description: 'Show the review server status', takesValue: false },
      { name: '--stop', description: 'Stop the review server', takesValue: false },
    ],
  },
  {
    name: 'preview',
    description: 'Inspect or control the preview server',
    args: '[path]',
    flags: [
      { name: '--status', description: 'Show the preview server status', takesValue: false },
      { name: '--stop', description: 'Stop the preview server', takesValue: false },
      { name: '--list', description: 'List preview sessions', takesValue: false },
    ],
  },
  {
    name: 'stills',
    description: 'Capture stills at the given times',
    args: '[path]',
    flags: [
      {
        name: '--at',
        description: 'Time, frame, cut or anchor to capture',
        takesValue: true,
        valueName: '<time|frame|cut|anchor>',
        multiple: true,
      },
    ],
  },
  {
    name: 'preset explain',
    description: 'Show each effective preset key and its origin layer',
    args: '<creator>/<kind>',
    flags: [
      {
        name: '--key',
        description: 'Show only this key path',
        takesValue: true,
        valueName: '<keyPath>',
      },
    ],
  },
  {
    name: 'schema',
    description: 'Print the JSON Schema of a user file kind',
    args: '<workspace|preset|edit|block|cues>',
    flags: [],
  },
  { name: 'blocks list', description: 'List known graphics blocks', flags: [] },
  { name: 'blocks lint', description: 'Check block manifests and compositions', flags: [] },
  {
    name: 'blocks add',
    description: 'Add a registry block or component to the workspace',
    args: '<registry-name>',
    flags: [],
  },
  { name: 'blocks new', description: 'Scaffold a new block', args: '<name>', flags: [] },
  {
    name: 'blocks search',
    description: 'Search the HyperFrames registry catalog (offline words tier by default)',
    args: '"<query>"',
    flags: [
      {
        name: '--on-device',
        description: 'Use the on-device meaning search (one-time model download)',
        takesValue: false,
      },
    ],
  },
  {
    name: 'blocks check',
    description: 'Run hyperframes check on blocks, findings mapped with their Fix lines',
    args: '[name]',
    flags: [],
  },
  {
    name: 'blocks dev',
    description: 'Preview one block with sample variables, or capture it',
    args: '<name>',
    flags: [
      {
        name: '--snapshot',
        description: 'Capture snapshot stills instead of starting the preview',
        takesValue: false,
      },
      {
        name: '--keyframes',
        description: 'List the block keyframes instead of starting the preview',
        takesValue: false,
      },
    ],
  },
  { name: 'cache stats', description: 'Show cache size and counts', flags: [] },
  {
    name: 'cache prune',
    description: 'Remove cache entries down to the size limit',
    flags: [
      {
        name: '--max-size',
        description: 'Cache size limit to prune to',
        takesValue: true,
        valueName: '20G',
      },
      { name: '--yes', description: 'Confirm the destructive prune', takesValue: false },
    ],
  },
  { name: 'cache verify', description: 'Re-hash cached blobs and report damage', flags: [] },
  { name: 'qa', description: 'Run export QA and cue QA checks', args: '[path]', flags: [] },
  {
    name: 'export-timeline',
    description: 'Export the timeline in an interchange format',
    args: '[path]',
    flags: [
      {
        name: '--format',
        description: 'Interchange format to write',
        takesValue: true,
        valueName: '<format>',
        choices: ['otio', 'edl', 'fcpxml'],
      },
    ],
  },
  {
    name: 'migrate',
    description: 'Turn an old Studio edit folder into an edit spec',
    args: '<old-edit-dir>',
    flags: [{ name: '--force', description: 'Overwrite an existing edit.yaml', takesValue: false }],
  },
  {
    name: 'mcp',
    description: 'Start the MCP server on stdio',
    flags: [
      {
        name: '--edit',
        description: 'Edit folder every tool path must stay inside',
        takesValue: true,
        valueName: '<path>',
      },
      {
        name: '--scope',
        description: 'Station whose files a mutating tool may write',
        takesValue: true,
        valueName: '<station>',
        choices: STATION_NAMES,
      },
      {
        name: '--server',
        description: 'Factory server base URL for the read and note tools',
        takesValue: true,
        valueName: '<url>',
      },
    ],
  },

  // Phase anchors (contract freeze, R-21). Parallel lanes add their command entries inside their
  // own phase block below, between its begin and end lines, so two lanes never edit the same lines
  // of this table. Keep the blank line between blocks.

  // >>> P4 begin: takes and cut.
  //   Commands: picks and migrate follow-ups (the picks and migrate entries are above).
  // <<< P4 end.

  // >>> P5 begin: graphics.
  //   Commands: blocks follow-ups (the blocks entries are above).
  // <<< P5 end.

  // >>> P6 begin: finishing.
  //   Commands: qa and stills follow-ups (the qa and stills entries are above).
  {
    name: 'sound search',
    description: 'Search openly licensed sound on Openverse',
    args: '<query>',
    flags: [
      {
        name: '--licence',
        description: 'Licence codes to keep, comma separated',
        takesValue: true,
        valueName: 'cc0,by',
      },
    ],
  },
  {
    name: 'sound fetch',
    description: 'Download one Openverse recording into the workspace sound library',
    args: '<id>',
    flags: [
      {
        name: '--licence',
        description: 'Licence codes a download may carry, comma separated',
        takesValue: true,
        valueName: 'cc0,by',
      },
      {
        name: '--from',
        description: 'Saved search results file to take the recording from',
        takesValue: true,
        valueName: '<file>',
      },
    ],
  },
  // <<< P6 end.

  // >>> P7 begin: agent surfaces.
  //   Commands: report, issues list, issues show, cache follow-ups, structure; mcp --edit and
  //   --scope flags go on the mcp entry above.
  {
    name: 'reference fetch',
    description: 'Download one reference video for pacing study, outside any edit',
    args: '<url>',
    flags: [
      {
        name: '--name',
        description: 'File stem for the downloaded reference',
        takesValue: true,
        valueName: '<stem>',
      },
      {
        name: '--max-height',
        description: 'Largest video height to download',
        takesValue: true,
        valueName: '<pixels>',
      },
    ],
  },
  {
    name: 'reference measure',
    description: 'Measure cut timing, motion energy and audio onsets of a reference',
    args: '<file>',
    flags: [
      {
        name: '--labels',
        description: 'Labels file to compare measured events against',
        takesValue: true,
        valueName: '<file>',
      },
      {
        name: '--crop',
        description: 'Crop for motion measurement, as x,y,w,h',
        takesValue: true,
        valueName: 'x,y,w,h',
      },
      {
        name: '--scene-threshold',
        description: 'Scene-change threshold for cut detection',
        takesValue: true,
        valueName: '<n>',
      },
      {
        name: '--onset-db',
        description: 'Audio onset threshold in decibels',
        takesValue: true,
        valueName: '<db>',
      },
      {
        name: '--window',
        description: 'Label match window in seconds',
        takesValue: true,
        valueName: '<seconds>',
      },
      {
        name: '--previews',
        description: 'Folder to write one preview still per cut',
        takesValue: true,
        valueName: '<dir>',
      },
    ],
  },
  {
    name: 'broll index',
    description: 'Index rights-cleared B-roll folders into the workspace',
    args: '<folders>',
    flags: [],
  },
  {
    name: 'broll search',
    description: 'Search the B-roll library for rights-cleared candidates',
    args: '<query>',
    flags: [
      {
        name: '--folder',
        description: 'Folder to search instead of the saved index',
        takesValue: true,
        valueName: '<dir>',
        multiple: true,
      },
      {
        name: '--top',
        description: 'Most candidates to return',
        takesValue: true,
        valueName: '<n>',
      },
      {
        name: '--duration',
        description: 'Trim length wanted per candidate, in seconds',
        takesValue: true,
        valueName: '<seconds>',
      },
    ],
  },
  {
    name: 'report',
    description: 'Add an issue event to the workspace issues file',
    args: '<kind> "<text>"',
    flags: [
      {
        name: '--edit',
        description: 'Edit folder this report belongs to',
        takesValue: true,
        valueName: '<path>',
      },
      {
        name: '--at',
        description: 'Timeline frame or time in seconds',
        takesValue: true,
        valueName: '<value>',
      },
    ],
  },
  { name: 'issues list', description: 'List issue groups by fingerprint', flags: [] },
  {
    name: 'issues show',
    description: 'Show the events of one issue group',
    args: '<id>',
    flags: [],
  },
  // <<< P7 end.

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
        description: 'Queue file to use (default .cutroom/gpu-queue.jsonl)',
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
        description: 'Queue file to use (default .cutroom/gpu-queue.jsonl)',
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
        description: 'Queue file to use (default .cutroom/gpu-queue.jsonl)',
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
        description: 'Server base URL (or CUTROOM_SERVER_URL)',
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
        description: 'Server base URL (or CUTROOM_SERVER_URL)',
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
        description: 'Server base URL (or CUTROOM_SERVER_URL)',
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
        description: 'Server base URL (or CUTROOM_SERVER_URL)',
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
        description: 'Server base URL (or CUTROOM_SERVER_URL)',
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
        description: 'Server base URL (or CUTROOM_SERVER_URL)',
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
    description: 'Install the Cutroom skill pack for one or every agent',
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
  { name: 'skills list', description: 'List every skill in the Cutroom pack', flags: [] },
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
