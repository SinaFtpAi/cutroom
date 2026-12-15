import type { Actor, ProjectRole } from '@cutroom/schema';
import { z } from 'zod';

import type { ActionBackendPort } from './ports.js';

/**
 * Core value types of the action registry and agent actions (P12.08;
 * `plan/factory.md` section 4b and `plan/architecture.md` sections 11
 * and 12). One registry definition drives the API routes, MCP tools, CLI
 * bindings and the action log; agent actions run as `agent` pool jobs
 * through ports so the same engine runs against a real server or tests.
 */

/** How an action runs: immediately in-process or as an `agent` pool job. */
export type ActionMode = 'direct' | 'agent';

/** Row state of the `actions` table (`plan/architecture.md` section 11). */
export type ActionState = 'proposed' | 'queued' | 'running' | 'done' | 'failed' | 'cancelled';

/**
 * Who performed an action. The `actions` table allows only people and
 * agent runs; server and import actors use other tables.
 */
export type ActionActor = Extract<Actor, `user:${string}` | `agent:${string}`>;

/** The HTTP route a registry action backs (`POST /api/actions/:name` names). */
export interface ActionApiRoute {
  method: 'POST' | 'PATCH' | 'DELETE';
  path: string;
}

/**
 * One registry action definition: metadata, strict input schema and, for
 * direct actions, the handler that applies it. Agent actions carry no
 * direct handler because they run through the agent pool.
 */
export interface ActionDefinition {
  /** Kebab-case unique registry name, for example `pick-take`. */
  name: string;
  /** Short human title for the app, MCP client and CLI help. */
  title: string;
  /** One-sentence description of what the action does. */
  description: string;
  /** Direct actions execute at once; agent actions queue an agent job. */
  mode: ActionMode;
  /** Strict zod schema validated at every boundary before a handler runs. */
  schema: z.ZodObject<z.ZodRawShape>;
  /** Minimum project role the actor needs (`viewer` < `operator` < `approver` < `owner`). */
  minimumRole: ProjectRole;
  /**
   * Whether an agent may call this action through a registry binding.
   * Person-only decisions (`approve-station`, `request-changes`,
   * `decide-proposal`) are false and have no agent MCP binding.
   */
  agentAllowed: boolean;
  /** A destructive action waits for a person's confirmation. */
  destructive: boolean;
  /** A publishing action waits for a person's confirmation. */
  publish: boolean;
  /** The canonical API route the server route table binds to this action. */
  api: ActionApiRoute;
  /** Direct handler; required for `mode: 'direct'`, absent for `agent`. */
  execute?: ActionExecute;
}

/**
 * Erased direct handler signature stored on a registry definition. The
 * `defineAction` helper in `definitions.ts` supplies the typed wrapper
 * after the engine has parsed input with the same schema, so handlers
 * receive typed fields without re-validating inside the package.
 */
export type ActionExecute = (
  input: Record<string, unknown>,
  context: ActionContext,
) => Promise<ActionHandlerOutcome>;

/** One version written by an action, with the reason and undo marker. */
export interface ActionVersionRef {
  /** New version row id (`edit_versions.id` or `format_versions.id`). */
  versionId: string;
  /** Which kind of versioned entity was written. */
  targetKind: 'edit' | 'format';
  /** Edit or format id the version belongs to. */
  targetId: string;
  /** Parent version id, or null for the first version. */
  parentVersionId: string | null;
  /** Author recorded on the version: `user:<id>` or `agent:<run id>`. */
  author: ActionActor;
  /** Human reason stored with the version. */
  reason: string;
  /** Always true for a freshly written version; undo restores its parent. */
  undoable: boolean;
}

/** What a direct handler returns: its payload and any versions it wrote. */
export interface ActionHandlerOutcome {
  /** JSON-serializable result stored in `actions.result`. */
  result: Record<string, unknown>;
  /** Versions written by the handler, if any, in write order. */
  versions?: readonly ActionVersionRef[];
}

/** Everything one handler needs: attribution, target ids, clock and backend. */
export interface ActionContext {
  /** Action row id. */
  actionId: string;
  /** Acting person or agent run. */
  actor: ActionActor;
  /** The actor's project role, used for the minimum-role gate. */
  role: ProjectRole;
  /** Target project id, when the action belongs to a project. */
  projectId?: string;
  /** Target edit id, when the action belongs to an edit. */
  editId?: string;
  /** Deterministic id factory (`crypto.randomUUID` in production). */
  createId: () => string;
  /** Clock returning an ISO 8601 time. */
  now: () => string;
  /** Domain side effects the server wires to `packages/db` or a test double. */
  backend: ActionBackendPort;
  /** Caller cancellation forwarded to the handler. */
  signal?: AbortSignal;
}

/** One row of the `actions` table as the engine reads and writes it. */
export interface ActionRecord {
  /** Action row id (UUID v7 in production). */
  id: string;
  /** Registry action name. */
  name: string;
  /** Who requested the action: `user:<id>` or `agent:<run id>`. */
  actor: ActionActor;
  /** Project the action targets, or null. */
  projectId: string | null;
  /** Edit the action targets, or null. */
  editId: string | null;
  /** Validated input stored in `actions.input`. */
  input: Record<string, unknown>;
  /** `direct` or `agent`, copied from the registry definition. */
  mode: ActionMode;
  /** Current lifecycle state. */
  state: ActionState;
  /** Agent plan shown before execution, or null until announced. */
  plan: ActionAgentPlan | null;
  /** Result payload, or an awaiting-confirmation marker while proposed. */
  result: unknown;
  /** Agent run id for a queued agent action, or null. */
  agentRunId: string | null;
  /** Creation time, ISO 8601. */
  createdAt: string;
}

/** One step of an agent action plan: a registry action call with its input. */
export const ActionAgentPlanStepSchema = z.strictObject({
  /** Registry action the agent calls; must be allowed to agents. */
  action: z.string().trim().min(1),
  /** Input validated against that action's schema before execution. */
  input: z.record(z.string(), z.unknown()),
  /** Why this step exists; carried into version reasons when useful. */
  reason: z.string().trim().min(1).optional(),
});

/** One agent action plan: a short summary and ordered registry action steps. */
export const ActionAgentPlanSchema = z.strictObject({
  /** One-line summary shown to the person with the plan. */
  summary: z.string().trim().min(1),
  /** Steps in execution order; empty only for a no-op plan. */
  steps: z.array(ActionAgentPlanStepSchema),
});

/** Inferred agent action plan. */
export type ActionAgentPlan = z.infer<typeof ActionAgentPlanSchema>;

/** One step of an agent action plan. */
export type ActionAgentPlanStep = z.infer<typeof ActionAgentPlanStepSchema>;

/** Progress update an agent runner streams while it works. */
export interface ActionProgressUpdate {
  /** Stage name such as `plan` or `step`. */
  stage: string;
  /** Human progress message. */
  message?: string;
  /** Steps completed so far, when known. */
  done?: number;
  /** Total steps, when known. */
  total?: number;
}

/** One event streamed for an action through the server event stream. */
export type ActionStreamEvent =
  | { type: 'action.changed'; action: ActionRecord }
  | { type: 'action.plan'; actionId: string; action: string; plan: ActionAgentPlan }
  | {
      type: 'action.progress';
      actionId: string;
      action: string;
      stage: string;
      message?: string;
      done?: number;
      total?: number;
    }
  | { type: 'action.version'; actionId: string; action: string; version: ActionVersionRef };

/** Request to dispatch one registry action from the API, MCP or CLI. */
export interface ActionRequest {
  /** Registry action name. */
  name: string;
  /** Raw input parsed with the action schema before anything runs. */
  input?: unknown;
  /** Actor string parsed at the boundary as `user:<id>` or `agent:<run id>`. */
  actor: string;
  /** Project role string parsed at the boundary. */
  role: string;
  /** Target project id, when any. */
  projectId?: string;
  /** Target edit id, when any. */
  editId?: string;
  /**
   * Explicit confirmation for a destructive or publish action. Honoured
   * only from a person; an agent never bypasses the person gate.
   */
  confirmed?: boolean;
}

/** Result of dispatching or confirming an action. */
export type ActionDispatchOutcome =
  | { status: 'done'; action: ActionRecord }
  | { status: 'queued'; action: ActionRecord; jobId: string }
  | { status: 'awaiting-confirmation'; action: ActionRecord; pendingActionId?: string }
  | { status: 'cancelled'; action: ActionRecord };

/** Request to confirm a proposed destructive or publish action as a person. */
export interface ActionConfirmRequest {
  /** Id of the proposed action row. */
  actionId: string;
  /** Confirming person string parsed as `user:<id>`. */
  actor: string;
  /** The person's project role, checked against the action minimum. */
  role: string;
}

/** The agent job roles an action agent may run as (`AgentRole` in `@cutroom/agents`). */
export type ActionAgentRole = 'station' | 'judge' | 'learning' | 'triage';

/** Built-in adapter names an action agent may run on (`AgentAdapterName`). */
export type ActionAgentAdapter = 'opencode' | 'codex' | 'claude' | 'agy' | 'fake';

/**
 * Everything one action agent reads, mirroring `AgentJobBundle` in
 * `@cutroom/agents`: the server package does not depend on the agents
 * package, so the payload carries the same fields in a local type.
 */
export interface ActionAgentBundle {
  /** Path to the action skill file. */
  skill: string;
  /** Path to the playbook for the action. */
  playbook: string;
  /** Path to the resolved preset. */
  preset: string;
  /** Paths to golden examples. */
  examples: string[];
  /** Open notes, oldest first. */
  notes: readonly unknown[];
  /** Paths to stills at noted ranges. */
  stills: string[];
  /** Path to the transcript, when the edit has one. */
  transcript?: string;
  /** Current lint, check and QA findings. */
  findings: readonly unknown[];
}

/**
 * The resolved ladder target and sandbox for one action agent run,
 * returned by `ActionServicePorts.resolveAgentTarget` so the engine never
 * invents a model, account or sandbox and never reaches the agents package.
 */
export interface ActionAgentTarget {
  /** Adapter the run uses. */
  adapter: ActionAgentAdapter;
  /** Model id the adapter passes to its CLI. */
  model: string;
  /** Account name; never a credential. Omitted for a single-account CLI. */
  account?: string;
  /** Hard time limit in seconds. */
  maxSeconds: number;
  /** Job role the agent run records. */
  jobRole: ActionAgentRole;
  /** Temp sandbox folder; the only writable place. */
  sandboxDir: string;
  /** Everything the agent reads in its sandbox. */
  bundle: ActionAgentBundle;
}

/** Queued `agent` pool job payload for one agent action. */
export interface ActionAgentJobPayload {
  /** Always the agent pool (`factory.md` section 4a). */
  pool: 'agent';
  /** Job kind the scheduler routes to the action agent runner. */
  kind: 'action-agent';
  /** Agent run id the job completes as. */
  runId: string;
  /** Action row id. */
  actionId: string;
  /** Registry action name. */
  action: string;
  /** Validated action input. */
  input: Record<string, unknown>;
  /** Actor that requested the action. */
  actor: ActionActor;
  /** Project role the agent inherits for minimum-role checks on plan steps. */
  projectRole: ProjectRole;
  /** Target project id, when any. */
  projectId?: string;
  /** Target edit id, when any. */
  editId?: string;
  /** Registry names the agent may call through its scoped invoker. */
  allowedActions: readonly string[];
  /** Adapter name from the resolved ladder target. */
  adapter: ActionAgentAdapter;
  /** Model id from the resolved ladder target. */
  model: string;
  /** Account name from the resolved ladder target; never a credential. */
  account?: string;
  /** Hard time limit in seconds from the resolved ladder target. */
  maxSeconds: number;
  /** Agent job role the run records. */
  jobRole: ActionAgentRole;
  /** Temp sandbox folder from the resolved target. */
  sandboxDir: string;
  /** Bundle inputs from the resolved target. */
  bundle: ActionAgentBundle;
}

/** What one action agent run produced. */
export interface ActionAgentRunOutcome {
  /** Short summary stored in the action result. */
  summary: string;
  /** Wall seconds the run took. */
  seconds: number;
  /** Input tokens, when the adapter reports them. */
  tokensIn?: number;
  /** Output tokens, when the adapter reports them. */
  tokensOut?: number;
}

/** One queued agent action run as the runner receives it. */
export interface ActionAgentRunnerRequest {
  /** Queued `agent` pool job payload. */
  job: ActionAgentJobPayload;
  /** Registry action name being carried out. */
  action: string;
  /** Validated action input. */
  input: Record<string, unknown>;
  /** One-sentence action description for the agent's brief. */
  description: string;
  /**
   * Shows the plan before any step runs. The engine stores it on the
   * action row and streams an `action.plan` event before any call to
   * `invokeAction` is accepted.
   */
  announcePlan(plan: ActionAgentPlan): Promise<void>;
  /**
   * Calls one registry action allowed to agents. The engine validates
   * the name, input, role, plan-before-call rule and confirmation gate.
   */
  invokeAction(name: string, input: unknown): Promise<unknown>;
  /** Streams one progress update; the engine forwards it to the event stream. */
  progress(update: ActionProgressUpdate): void;
  /** Caller cancellation. */
  signal?: AbortSignal;
}

/** Runs one queued agent action job end to end (adapter plus plan handling). */
export type ActionAgentRunner = (
  request: ActionAgentRunnerRequest,
  signal?: AbortSignal,
) => Promise<ActionAgentRunOutcome>;

/** One generated API route binding for a registry action. */
export interface ActionApiBinding {
  /** Registry action name. */
  action: string;
  /** HTTP method of the canonical route. */
  method: ActionApiRoute['method'];
  /** Route path from the registry definition. */
  path: string;
  /** `direct` or `agent` mode of the action. */
  mode: ActionMode;
  /** Minimum role copied from the definition. */
  minimumRole: ProjectRole;
  /** Whether a person must confirm before execution. */
  requiresConfirmation: boolean;
  /** Whether agents may call this action. */
  agentAllowed: boolean;
  /** Strict input schema `GET /api/actions` publishes for this action. */
  schema: z.ZodObject<z.ZodRawShape>;
}

/** One MCP tool binding generated for an agent-allowed registry action. */
export interface ActionMcpBinding {
  /** Registry action name. */
  action: string;
  /** MCP tool name, `action_<snake case of the action name>`. */
  name: string;
  /** Short human title for the client tool list. */
  title: string;
  /** Description shown to the agent. */
  description: string;
  /** Strict input schema the MCP client validates. */
  schema: z.ZodObject<z.ZodRawShape>;
  /** MCP action tools always write; annotations mark them read-write. */
  mode: 'write';
  /** Whether a person must confirm before execution. */
  requiresConfirmation: boolean;
  /** Always true for a generated agent binding. */
  agentAllowed: boolean;
}

/** One option flag of a generated CLI action binding. */
export interface ActionCliOption {
  /** Flag spelling such as `--input`. */
  flag: string;
  /** Placeholder shown in help when the flag takes a value. */
  valueName?: string;
  /** One-line description of the flag. */
  description: string;
}

/** One CLI binding generated for a registry action. */
export interface ActionCliBinding {
  /** Registry action name. */
  action: string;
  /** Top-level CLI command name; all actions are leaves of `action`. */
  command: 'action';
  /** One-line usage text for the action, including `--confirm` when needed. */
  usage: string;
  /** Short human title. */
  title: string;
  /** Description shown in help. */
  description: string;
  /** Flags accepted for this action. */
  options: readonly ActionCliOption[];
}

/** One edit reference the command box parser may resolve a name or number to. */
export interface ActionCommandEdit {
  /** Edit row id. */
  id: string;
  /** Title or slug shown to the person, for example `reel 16`. */
  title: string;
  /** Project id whose priority the edit's reel number addresses. */
  projectId: string;
}

/** Page context sent with command-box text to `POST /api/command`. */
export interface ActionCommandContext {
  /** Known edits the text may name, for title or number resolution. */
  edits?: readonly ActionCommandEdit[];
  /** Current project id from the page, when any. */
  projectId?: string;
  /** Current edit id from the page, when any. */
  editId?: string;
  /** Current station id from the page, when any. */
  stationId?: string;
}

/** One action proposed by the command box before the person clicks to run it. */
export interface ProposedAction {
  /** Registry action name. */
  action: string;
  /** Validated input for the action. */
  input: Record<string, unknown>;
  /** Whether the proposed action needs a person's confirmation before running. */
  requiresConfirmation: boolean;
}
