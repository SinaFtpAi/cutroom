import type { Note, StationName } from '@cutwright/schema';

import type { Finding } from '../findings.js';

/**
 * The agent runner contract (`plan/architecture.md` section 14, frozen
 * from P12.01) and the `agent` extension point (section 19).
 *
 * The types live here, below every package that needs them, because the
 * package direction lets `@cutwright/extension-api` import only `schema` and
 * `core`: `@cutwright/agents` re-exports them from `src/adapter.ts` and adds
 * its own ladder and budget types, and `@cutwright/extension-api` publishes
 * them for out-of-tree adapters. Changing a shape needs a root ruling.
 */

/**
 * The built-in adapters (section 14). `fake` replays scripted edits from
 * `tests/fixtures/agents/<scenario>.yaml` so every downstream test is
 * deterministic (P12.01).
 */
export const AGENT_ADAPTER_NAMES = ['opencode', 'codex', 'claude', 'agy', 'fake'] as const;

/**
 * One built-in adapter name.
 */
export type AgentAdapterName = (typeof AGENT_ADAPTER_NAMES)[number];

/**
 * What an agent job is for (`plan/factory.md` section 4): drafting or
 * revising a station, judging a draft, the learning pass, or issue triage.
 */
export const AGENT_ROLES = ['station', 'judge', 'learning', 'triage'] as const;

/**
 * One agent role.
 */
export type AgentRole = (typeof AGENT_ROLES)[number];

/**
 * The usage windows a provider meters (`agent_usage.window`).
 */
export const USAGE_WINDOW_KINDS = ['5h', 'day', 'week'] as const;

/**
 * One usage window kind.
 */
export type UsageWindowKind = (typeof USAGE_WINDOW_KINDS)[number];

/**
 * One sampled usage window of one account at one provider, in the shape
 * of an `agent_usage` row. The runner moves down the ladder when `used`
 * reaches `limit` and waits for `resetsAt` (F-121). Times are ISO 8601.
 */
export interface UsageWindow {
  account: string;
  provider: string;
  window: UsageWindowKind;
  used: number;
  limit: number;
  resetsAt: string;
  sampledAt: string;
}

/**
 * What an agent reports while it works (the `report` MCP tool): something
 * that slowed it or looked wrong. The server completes it into an issue
 * event of section 16 (id, fingerprint, `source: 'agent'`, edit, run and
 * time) and stores it in `issue_events`.
 *
 * P7.09 owns the full `IssueEvent` zod schema in `@cutwright/schema`; this
 * input must stay assignable to that schema's agent-written fields.
 */
export interface IssueEventInput {
  /** Report kind, for example `slow`, `confusing`, `bug` or `crash`. */
  kind: string;
  /** One or two sentences on what happened. */
  text: string;
  /** Finding code the report is about, when there is one. */
  code?: string;
  /** Node kind the report is about, when there is one. */
  nodeKind?: string;
  /** Frame the report points at, when there is one. */
  frame?: number;
  /** Open data for triage; never a secret. */
  data?: Record<string, unknown>;
}

/**
 * Everything an agent reads in its sandbox (section 14; P12.03 builds it).
 * Paths are inside `AgentJob.sandboxDir`.
 */
export interface AgentJobBundle {
  /** Path to the station (or role) skill file. */
  skill: string;
  /** Path to the format playbook section for this station. */
  playbook: string;
  /** Path to the resolved preset. */
  preset: string;
  /** Paths to the format's golden examples. */
  examples: string[];
  /** Open notes for this station, oldest first. */
  notes: Note[];
  /** Paths to stills at the noted ranges. */
  stills: string[];
  /** Path to the transcript, when the edit has one. */
  transcript?: string;
  /** The current lint, check and QA findings. */
  findings: Finding[];
}

/**
 * The MCP server an agent talks to: `cutwright mcp --edit <path> --scope
 * <station>`, which refuses paths outside the edit and writes outside the
 * station's allowed files (P7.04).
 */
export interface AgentMcpServer {
  command: string;
  args: string[];
}

/**
 * One agent job (section 14).
 */
export interface AgentJob {
  id: string;
  role: AgentRole;
  /** The station being drafted or revised; set when `role` is `station`. */
  station?: StationName;
  /** Temp copy of the edit's text files; the only writable place. */
  sandboxDir: string;
  bundle: AgentJobBundle;
  mcp: AgentMcpServer;
  /** Model id from the ladder step, for example `<provider>/<model>`. */
  model: string;
  /** Account name from the ladder step; never a credential. */
  account: string;
  /** Hard time limit; the runner aborts the job's signal after it. */
  maxSeconds: number;
}

/**
 * What a run produced (section 14). After `run`, the server checks
 * `changedFiles` against the station's allowed files (`edit.yaml`,
 * `script.yaml`, `edit/choices.json`, `edit/segments.yaml`, caption
 * overrides), lints the result and stores a new `edit_versions` row;
 * anything else is rejected with {@link AGENT_OUTPUT_REJECTED_CODE}.
 */
export interface AgentResult {
  outcome: 'changed' | 'no-change' | 'failed';
  /** Sandbox-relative paths the agent changed. */
  changedFiles: string[];
  /** The agent's final message, short. */
  summary: string;
  tokensIn?: number;
  tokensOut?: number;
  reportEvents: IssueEventInput[];
}

/**
 * Finding code for an agent result that changed a file outside its
 * station's allowed files (section 14; P12.03 raises it).
 */
export const AGENT_OUTPUT_REJECTED_CODE = 'CR-E9301' as const;

/**
 * One headless agent CLI behind a common interface (section 14).
 */
export interface AgentAdapter {
  name: AgentAdapterName;
  /** Whether the CLI is installed and signed in; `reason` when not. */
  available(): Promise<{ ok: boolean; reason?: string }>;
  /** Current usage windows of one account, read the way the CLI reports them. */
  usage(account: string): Promise<UsageWindow[]>;
  /** Runs one job to its end, or until `signal` aborts it. */
  run(job: AgentJob, signal: AbortSignal): Promise<AgentResult>;
}
