import { z } from 'zod';

/**
 * One MCP tool as data: its name, the words a client shows, whether it
 * changes anything, its zod input schema and the `cutwright` arguments it
 * builds. Tools mirror the CLI commands (`plan/architecture.md` section 7)
 * so an agent sees exactly the surface a person types, and the server does
 * not grow a second way to do the same work.
 */
export interface McpToolSpec {
  /** Tool name the client calls, such as `plan`. */
  name: string;
  /** Short human title for the client's tool list. */
  title: string;
  /** What the tool does, in plain words, for the agent reading it. */
  description: string;
  /** `read` tools only read; `write` tools need `confirm: true`. */
  mode: 'read' | 'write';
  /**
   * Whether one validated input writes files even though the tool is
   * otherwise read-only (`check --snapshots` writes stills).
   *
   * @param input - Validated tool input.
   * @returns True when this call writes.
   */
  writesWhen?: (input: Record<string, unknown>) => boolean;
  /** Input schema; the SDK validates and hands back parsed data. */
  schema: z.ZodObject<z.ZodRawShape>;
  /** Input keys holding paths that must stay inside the scoped edit. */
  pathKeys: readonly string[];
  /**
   * Builds the `cutwright` arguments for one validated input.
   *
   * @param input - Validated tool input.
   * @returns Arguments after `cutwright`, without the global `--json`.
   */
  build: (input: Record<string, unknown>) => string[];
}

/** Confirmation flag every mutating tool call needs before it writes. */
const CONFIRM_INPUT = { confirm: z.boolean().optional() };

/** Optional edit path shared by every tool that reads or runs an edit. */
const PATH_INPUT = { path: z.string().min(1).optional() };

/** Report kinds the `report` command accepts (architecture section 7). */
const REPORT_KINDS = [
  'slowed',
  'wrong',
  'missing',
  'conflict',
  'dead-weight',
  'idea',
  'crash',
] as const;

/**
 * Appends one value-taking flag to an argument list when the input holds
 * it, so every spec reads the same and no `undefined` reaches the CLI.
 *
 * @param argv - Argument list to extend.
 * @param flag - Flag spelling, such as `--until`.
 * @param value - Input value, when present.
 */
function pushFlag(argv: string[], flag: string, value: unknown): void {
  if (typeof value === 'string' && value !== '') {
    argv.push(flag, value);
  }
}

/**
 * Appends a repeated value flag once per value.
 *
 * @param argv - Argument list to extend.
 * @param flag - Flag spelling, such as `--at`.
 * @param values - Input values, when present.
 */
function pushRepeated(argv: string[], flag: string, values: unknown): void {
  if (!Array.isArray(values)) {
    return;
  }
  for (const value of values) {
    if (typeof value === 'string' && value !== '') {
      argv.push(flag, value);
    }
  }
}

/**
 * The ten tools of the P7 MCP server (F-63), in command order. Read-only
 * tools stay separate from the three that write (`run`, `stills`,
 * `report`), and `check` counts as a write only when it snapshots.
 */
export const MCP_TOOLS: readonly McpToolSpec[] = [
  {
    name: 'lint',
    title: 'Lint an edit',
    description: 'Statically check a workspace, edit or file; fast and read-only.',
    mode: 'read',
    schema: z.object({ ...PATH_INPUT }),
    pathKeys: ['path'],
    build: (input) => ['lint', ...(typeof input.path === 'string' ? [input.path] : [])],
  },
  {
    name: 'check',
    title: 'Run runtime audits',
    description: 'Lint plus one browser session of runtime audits; --snapshots writes stills.',
    mode: 'read',
    writesWhen: (input) => input.snapshots === true,
    schema: z.object({
      ...PATH_INPUT,
      ...CONFIRM_INPUT,
      at: z.array(z.string().min(1)).optional(),
      snapshots: z.boolean().optional(),
    }),
    pathKeys: ['path'],
    build: (input) => {
      const argv = ['check', ...(typeof input.path === 'string' ? [input.path] : [])];
      pushRepeated(argv, '--at', input.at);
      if (input.snapshots === true) {
        argv.push('--snapshots');
      }
      return argv;
    },
  },
  {
    name: 'plan',
    title: 'Plan an edit',
    description: 'Show the run plan without executing it.',
    mode: 'read',
    schema: z.object({
      ...PATH_INPUT,
      explain: z.boolean().optional(),
      target: z.string().min(1).optional(),
    }),
    pathKeys: ['path'],
    build: (input) => {
      const argv = ['plan', ...(typeof input.path === 'string' ? [input.path] : [])];
      if (input.explain === true) {
        argv.push('--explain');
      }
      pushFlag(argv, '--target', input.target);
      return argv;
    },
  },
  {
    name: 'run',
    title: 'Run an edit',
    description: 'Execute the plan for an edit. Writes renders and cache; needs confirm: true.',
    mode: 'write',
    schema: z.object({
      ...PATH_INPUT,
      ...CONFIRM_INPUT,
      until: z.string().min(1).optional(),
      from: z.string().min(1).optional(),
      force: z.string().min(1).optional(),
      jobs: z.number().int().min(1).optional(),
      noCache: z.boolean().optional(),
    }),
    pathKeys: ['path'],
    build: (input) => {
      const argv = ['run', ...(typeof input.path === 'string' ? [input.path] : [])];
      pushFlag(argv, '--until', input.until);
      pushFlag(argv, '--from', input.from);
      pushFlag(argv, '--force', input.force);
      if (typeof input.jobs === 'number') {
        argv.push('--jobs', String(input.jobs));
      }
      if (input.noCache === true) {
        argv.push('--no-cache');
      }
      return argv;
    },
  },
  {
    name: 'stills',
    title: 'Capture stills',
    description: 'Capture stills at the given times. Writes images; needs confirm: true.',
    mode: 'write',
    schema: z.object({
      ...PATH_INPUT,
      ...CONFIRM_INPUT,
      at: z.array(z.string().min(1)).min(1),
    }),
    pathKeys: ['path'],
    build: (input) => {
      const argv = ['stills', ...(typeof input.path === 'string' ? [input.path] : [])];
      pushRepeated(argv, '--at', input.at);
      return argv;
    },
  },
  {
    name: 'preset_explain',
    title: 'Explain a preset',
    description: 'Show each effective preset key and the layer it came from.',
    mode: 'read',
    schema: z.object({
      preset: z.string().min(1),
      key: z.string().min(1).optional(),
    }),
    pathKeys: [],
    build: (input) => {
      const argv = ['preset', 'explain', String(input.preset)];
      pushFlag(argv, '--key', input.key);
      return argv;
    },
  },
  {
    name: 'schema',
    title: 'Print a file schema',
    description: 'Print the JSON Schema of a user file kind, so a spec can be validated.',
    mode: 'read',
    schema: z.object({ kind: z.enum(['workspace', 'preset', 'edit', 'block', 'cues']) }),
    pathKeys: [],
    build: (input) => ['schema', String(input.kind)],
  },
  {
    name: 'blocks_list',
    title: 'List blocks',
    description: 'List the graphics blocks the workspace knows.',
    mode: 'read',
    schema: z.object({}),
    pathKeys: [],
    build: () => ['blocks', 'list'],
  },
  {
    name: 'cache_stats',
    title: 'Cache stats',
    description: 'Show cache size and counts.',
    mode: 'read',
    schema: z.object({}),
    pathKeys: [],
    build: () => ['cache', 'stats'],
  },
  {
    name: 'report',
    title: 'Report a problem',
    description: 'Add one issue event to the workspace issues file. Needs confirm: true.',
    mode: 'write',
    schema: z.object({
      ...CONFIRM_INPUT,
      kind: z.enum(REPORT_KINDS),
      text: z.string().min(1),
      edit: z.string().min(1).optional(),
      at: z.string().min(1).optional(),
    }),
    pathKeys: ['edit'],
    build: (input) => {
      const argv = ['report', String(input.kind), String(input.text)];
      pushFlag(argv, '--edit', input.edit);
      pushFlag(argv, '--at', input.at);
      return argv;
    },
  },
];

/**
 * Finds one tool spec by name.
 *
 * @param name - Tool name a client called.
 * @returns The spec, or undefined for an unknown tool.
 */
export function findTool(name: string): McpToolSpec | undefined {
  return MCP_TOOLS.find((tool) => tool.name === name);
}
