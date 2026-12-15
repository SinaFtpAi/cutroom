import { randomUUID } from 'node:crypto';

import { CutroomError, canonicalJson, finding } from '@cutroom/core';
import { ProjectRoleSchema } from '@cutroom/schema';
import { z } from 'zod';

import {
  ACTION_CONFIRMATION_CODE,
  ACTION_CONFIRMATION_STATE_CODE,
  ACTION_EXECUTION_CODE,
} from './codes.js';
import type { ActionServicePorts } from './ports.js';
import { agentActionNames, requiresPersonConfirmation } from './registry.js';
import type {
  ActionActor,
  ActionAgentJobPayload,
  ActionAgentPlan,
  ActionAgentPlanStep,
  ActionAgentRunnerRequest,
  ActionAgentTarget,
  ActionConfirmRequest,
  ActionContext,
  ActionDefinition,
  ActionDispatchOutcome,
  ActionHandlerOutcome,
  ActionRecord,
  ActionRequest,
  ActionStreamEvent,
  ActionVersionRef,
} from './types.js';
import { ActionAgentPlanSchema } from './types.js';
import {
  actionError,
  enforceAgentAllowed,
  enforceMinimumRole,
  isAgentActor,
  parseActionActor,
  parseActionInput,
  parseActionRole,
  requireDefinition,
} from './validation.js';

/**
 * The action engine (P12.08): validates a request against the registry,
 * records one `actions` row, applies direct handlers or queues an
 * `agent` pool job, streams plan/progress events, gates destructive and
 * publish actions behind a person's confirmation, and exposes the
 * confirmation entry point. A queued agent action is claimed and run by
 * the agent-pool worker through {@link runActionAgentJob}; a plan paused
 * on a confirmable step persists its position and resumes on confirm.
 */

/** Runtime id and clock factories every execution shares. */
interface Runtime {
  /** Id factory, deterministic in tests. */
  createId: () => string;
  /** ISO clock, fixed in tests. */
  now: () => string;
}

/** Outcome of one plan step: its result or the pause it created. */
type PlanStepOutcome =
  | { status: 'done'; result: unknown }
  | { status: 'paused'; pending: ActionRecord; planStepIndex: number };

/** One executed plan step as the parent result records it. */
interface PlanStepRecord {
  /** Registry action the step called. */
  action: string;
  /** Child action row id. */
  actionId: string;
  /** Child handler result. */
  result: unknown;
}

/** Accumulated progress of one plan run. */
interface PlanProgress {
  /** Steps finished so far, in plan order. */
  steps: PlanStepRecord[];
  /** Versions every finished step wrote. */
  versions: ActionVersionRef[];
}

/**
 * Position and progress a paused parent keeps while a person confirms one
 * step: enough to resume at the right step after a restart, without
 * re-reading the agent or rewriting history.
 */
const PendingPlanStateSchema = z.strictObject({
  /** Proposed child action the person must confirm. */
  awaitingActionId: z.string().min(1),
  /** Index of the awaiting step in the announced plan. */
  planStepIndex: z.number().int().nonnegative(),
  /** Project role the plan steps run under. */
  projectRole: ProjectRoleSchema,
  /** Steps finished before the pause. */
  steps: z.array(
    z.strictObject({
      action: z.string().min(1),
      actionId: z.string().min(1),
      result: z.unknown(),
    }),
  ),
  /** Versions finished steps wrote before the pause. */
  versions: z.array(z.custom<ActionVersionRef>()),
});

/** Persisted pending state of one paused plan. */
type PendingPlanState = z.infer<typeof PendingPlanStateSchema>;

/**
 * Builds the default runtime factories for production.
 *
 * @param ports - Service ports that may override id or clock.
 * @returns Id and clock factories.
 */
function runtimeOf(ports: ActionServicePorts): Runtime {
  return {
    createId: ports.createId ?? ((): string => randomUUID()),
    now: ports.now ?? ((): string => new Date().toISOString()),
  };
}

/**
 * Emits one action stream event when a listener is wired.
 *
 * @param ports - Service ports.
 * @param event - Event to publish.
 */
function notify(ports: ActionServicePorts, event: ActionStreamEvent): void {
  ports.onEvent?.(event);
}

/**
 * Reads whether a signal has aborted. A helper keeps every read fresh:
 * a direct property read narrowed by an earlier check would make later
 * reads look unreachable even after awaiting port work.
 *
 * @param signal - Cancellation signal, when given.
 * @returns Whether the signal has aborted.
 */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Persists one updated record and emits its `action.changed` event.
 *
 * @param ports - Service ports.
 * @param record - Record to store.
 */
async function persist(ports: ActionServicePorts, record: ActionRecord): Promise<void> {
  await ports.store.update(record);
  notify(ports, { type: 'action.changed', action: { ...record } });
}

/**
 * Builds a new action row in its initial state.
 *
 * @param definition - Registry definition.
 * @param input - Parsed input.
 * @param request - Original request fields.
 * @param actor - Parsed actor.
 * @param id - New row id.
 * @param createdAt - Creation time.
 * @param state - Initial lifecycle state.
 * @returns The record to insert.
 */
function newRecord(
  definition: ActionDefinition,
  input: Record<string, unknown>,
  request: ActionRequest,
  actor: ActionRecord['actor'],
  id: string,
  createdAt: string,
  state: ActionRecord['state'],
): ActionRecord {
  return {
    id,
    name: definition.name,
    actor,
    projectId: request.projectId ?? null,
    editId: request.editId ?? null,
    input,
    mode: definition.mode,
    state,
    plan: null,
    result: null,
    agentRunId: null,
    createdAt,
  };
}

/**
 * Builds the handler context for one action row.
 *
 * @param record - Action row being executed.
 * @param role - Project role used for gates.
 * @param runtime - Id and clock factories.
 * @param ports - Service ports holding the backend.
 * @param signal - Caller cancellation.
 * @returns The handler context.
 */
function contextFor(
  record: ActionRecord,
  role: ActionContext['role'],
  runtime: Runtime,
  ports: ActionServicePorts,
  signal: AbortSignal | undefined,
): ActionContext {
  return {
    actionId: record.id,
    actor: record.actor,
    role,
    ...(record.projectId === null ? {} : { projectId: record.projectId }),
    ...(record.editId === null ? {} : { editId: record.editId }),
    createId: runtime.createId,
    now: runtime.now,
    backend: ports.backend,
    ...(signal === undefined ? {} : { signal }),
  };
}

/**
 * Normalises a thrown handler or runner error into a `CutroomError`
 * carrying its code and message for the persisted failed result.
 *
 * @param error - Whatever the handler or runner threw.
 * @param action - Action name for the message.
 * @returns The error to rethrow and its result payload.
 */
function failureOf(
  error: unknown,
  action: string,
): { error: CutroomError; result: Record<string, unknown> } {
  if (error instanceof CutroomError) {
    return {
      error,
      result: { code: error.finding.code, message: error.finding.message },
    };
  }
  const reason = error instanceof Error ? error.message : String(error);
  const wrapped = actionError(
    ACTION_EXECUTION_CODE,
    `Action '${action}' could not run: ${reason === '' ? 'unknown failure' : reason}.`,
    'Read the message, fix the action input or target, then try again.',
    { action },
  );
  return {
    error: wrapped,
    result: { code: ACTION_EXECUTION_CODE, message: wrapped.message },
  };
}

/**
 * Marks a record failed, persists it and rethrows the typed error.
 *
 * @param ports - Service ports.
 * @param record - Record that failed.
 * @param error - Failure value.
 * @param action - Action name.
 * @returns Never; always throws.
 */
async function failAndThrow(
  ports: ActionServicePorts,
  record: ActionRecord,
  error: unknown,
  action: string,
): Promise<never> {
  const failure = failureOf(error, action);
  record.state = 'failed';
  record.result = failure.result;
  await persist(ports, record);
  throw failure.error;
}

/**
 * Result of executing one direct action: the public outcome, the handler
 * result and every version it wrote, which agent plans aggregate.
 */
interface DirectExecution {
  /** Public outcome for the caller. */
  outcome: ActionDispatchOutcome;
  /** Handler result, or null when cancelled. */
  result: Record<string, unknown> | null;
  /** Versions written by the handler. */
  versions: readonly ActionVersionRef[];
}

/**
 * Executes one existing direct action row: running, handler, versions,
 * done or failed. Assumes the row already exists in the store.
 *
 * @param definition - Registry definition.
 * @param record - Existing row in `queued` or `running`.
 * @param ports - Service ports.
 * @param runtime - Id and clock factories.
 * @param role - Role for handler context.
 * @param signal - Caller cancellation.
 * @returns The execution result.
 */
async function runDirectRecord(
  definition: ActionDefinition,
  record: ActionRecord,
  ports: ActionServicePorts,
  runtime: Runtime,
  role: ActionContext['role'],
  signal: AbortSignal | undefined,
): Promise<DirectExecution> {
  const execute = definition.execute;
  if (execute === undefined) {
    return failAndThrow(
      ports,
      record,
      actionError(
        ACTION_EXECUTION_CODE,
        `Direct action '${definition.name}' has no handler.`,
        'Register a handler for every direct action in the registry.',
        { action: definition.name },
      ),
      definition.name,
    );
  }
  if (isAborted(signal)) {
    record.state = 'cancelled';
    await persist(ports, record);
    return { outcome: { status: 'cancelled', action: { ...record } }, result: null, versions: [] };
  }
  record.state = 'running';
  await persist(ports, record);
  try {
    const outcome: ActionHandlerOutcome = await execute(
      record.input,
      contextFor(record, role, runtime, ports, signal),
    );
    if (isAborted(signal)) {
      record.state = 'cancelled';
      await persist(ports, record);
      return {
        outcome: { status: 'cancelled', action: { ...record } },
        result: null,
        versions: [],
      };
    }
    const versions = outcome.versions ?? [];
    record.result =
      versions.length === 0 ? outcome.result : { ...outcome.result, versions: [...versions] };
    record.state = 'done';
    await persist(ports, record);
    for (const version of versions) {
      notify(ports, {
        type: 'action.version',
        actionId: record.id,
        action: record.name,
        version,
      });
    }
    return {
      outcome: { status: 'done', action: { ...record } },
      result: outcome.result,
      versions,
    };
  } catch (error: unknown) {
    return failAndThrow(ports, record, error, definition.name);
  }
}

/**
 * Validates one announced plan completely: every step's action must be
 * known, allowed to agents, direct, parse against its strict schema and
 * meet the inherited role. A plan that fails any check is refused before
 * the parent stores it, so the agent can never announce a harmless plan
 * and call something else.
 *
 * @param definition - Parent registry definition.
 * @param candidate - Plan the agent announced.
 * @param role - Project role the agent inherited.
 * @param agentActor - Actor string of the agent run.
 * @returns The plan with every step's input parsed.
 */
function validatePlan(
  definition: ActionDefinition,
  candidate: ActionAgentPlan,
  role: ActionContext['role'],
  agentActor: ActionActor,
): ActionAgentPlan {
  const parsed = ActionAgentPlanSchema.safeParse(candidate);
  if (!parsed.success) {
    throw actionError(
      ACTION_EXECUTION_CODE,
      `Agent action '${definition.name}' plan is invalid.`,
      'Give the plan a non-empty summary and steps with action and input.',
      {
        action: definition.name,
        issues: parsed.error.issues.map((issue) => issue.message),
      },
    );
  }
  const steps: ActionAgentPlanStep[] = [];
  for (const step of parsed.data.steps) {
    const child = requireDefinition(step.action);
    enforceAgentAllowed(child, agentActor);
    if (child.mode !== 'direct') {
      throw actionError(
        ACTION_EXECUTION_CODE,
        `Agent plan step '${step.action}' is not a direct action.`,
        'Agent plans call direct registry actions only.',
        { action: definition.name, step: step.action },
      );
    }
    const input = parseActionInput(child, step.input);
    enforceMinimumRole(child, role);
    steps.push({
      action: step.action,
      input,
      ...(step.reason === undefined ? {} : { reason: step.reason }),
    });
  }
  return { summary: parsed.data.summary, steps };
}

/**
 * Runs one validated plan step as a child action row. A confirmable step
 * creates the child as `proposed` and returns a pause outcome; a normal
 * step runs inline and records its result and versions.
 *
 * @param parent - Parent agent action row.
 * @param step - Validated plan step.
 * @param stepIndex - Index of the step in the plan.
 * @param progress - Accumulated plan progress to extend.
 * @param role - Project role the step runs under.
 * @param agentActor - Actor string of the agent run.
 * @param ports - Service ports.
 * @param runtime - Id and clock factories.
 * @param signal - Caller cancellation.
 * @returns The child handler result, or the confirmation pause it created.
 */
async function executePlanStep(
  parent: ActionRecord,
  step: ActionAgentPlanStep,
  stepIndex: number,
  progress: PlanProgress,
  role: ActionContext['role'],
  agentActor: ActionActor,
  ports: ActionServicePorts,
  runtime: Runtime,
  signal: AbortSignal | undefined,
): Promise<PlanStepOutcome> {
  const childDefinition = requireDefinition(step.action);
  const childRecord: ActionRecord = {
    id: runtime.createId(),
    name: childDefinition.name,
    actor: agentActor,
    projectId: parent.projectId,
    editId: parent.editId,
    input: step.input,
    mode: 'direct',
    state: 'queued',
    plan: null,
    result: null,
    // The child belongs to the same agent run as its parent, so a
    // confirmed child can find and resume the paused parent plan.
    agentRunId: parent.agentRunId,
    createdAt: runtime.now(),
  };
  if (requiresPersonConfirmation(childDefinition)) {
    childRecord.state = 'proposed';
    await ports.store.create(childRecord);
    notify(ports, { type: 'action.changed', action: { ...childRecord } });
    return { status: 'paused', pending: { ...childRecord }, planStepIndex: stepIndex };
  }
  await ports.store.create(childRecord);
  notify(ports, { type: 'action.changed', action: { ...childRecord } });
  const executed = await runDirectRecord(
    childDefinition,
    childRecord,
    ports,
    runtime,
    role,
    signal,
  );
  if (executed.outcome.status !== 'done') {
    throw actionError(
      ACTION_EXECUTION_CODE,
      `Plan step '${step.action}' did not finish.`,
      'Check the step input and target, then run the action again.',
      { action: parent.name, step: step.action },
    );
  }
  progress.versions.push(...executed.versions);
  progress.steps.push({ action: step.action, actionId: childRecord.id, result: executed.result });
  return { status: 'done', result: executed.result };
}

/**
 * Persists the paused parent with the position and progress a person's
 * confirmation needs to resume it later.
 *
 * @param record - Parent agent action row.
 * @param pendingActionId - Proposed child action id.
 * @param planStepIndex - Index of the awaiting step.
 * @param progress - Steps finished before the pause.
 * @param role - Project role the plan runs under.
 * @param ports - Service ports.
 * @returns The awaiting outcome.
 */
async function pausePlan(
  record: ActionRecord,
  pendingActionId: string,
  planStepIndex: number,
  progress: PlanProgress,
  role: ActionContext['role'],
  ports: ActionServicePorts,
): Promise<Extract<ActionDispatchOutcome, { status: 'awaiting-confirmation' }>> {
  const pending: PendingPlanState = {
    awaitingActionId: pendingActionId,
    planStepIndex,
    projectRole: role,
    steps: progress.steps,
    versions: progress.versions,
  };
  record.state = 'proposed';
  record.result = pending;
  await persist(ports, record);
  return {
    status: 'awaiting-confirmation',
    action: { ...record },
    pendingActionId,
  };
}

/**
 * Finishes one agent action row after its plan ran to the end.
 *
 * @param record - Parent agent action row.
 * @param summary - Short summary for the result.
 * @param progress - Every finished step and version.
 * @param outcome - Runner tokens, when it reported any.
 * @param ports - Service ports.
 * @returns The done outcome.
 */
async function finishPlan(
  record: ActionRecord,
  summary: string,
  progress: PlanProgress,
  outcome: { tokensIn?: number; tokensOut?: number } | null,
  ports: ActionServicePorts,
): Promise<Extract<ActionDispatchOutcome, { status: 'done' }>> {
  const lastStep = progress.steps.at(-1);
  record.result = {
    summary,
    steps: progress.steps,
    versions: [...progress.versions],
    output: lastStep === undefined ? null : lastStep.result,
    ...(outcome?.tokensIn === undefined ? {} : { tokensIn: outcome.tokensIn }),
    ...(outcome?.tokensOut === undefined ? {} : { tokensOut: outcome.tokensOut }),
  };
  record.state = 'done';
  await persist(ports, record);
  return { status: 'done', action: { ...record } };
}

/**
 * Runs the remaining steps of a stored plan. Used both by the live run
 * (through `invokeAction`) and by the resume after a person confirms a
 * paused step; both paths share the same validation and result shape.
 *
 * @param record - Parent agent action row.
 * @param plan - Announced and validated plan.
 * @param startIndex - First step index to run.
 * @param progress - Accumulated plan progress.
 * @param role - Project role the steps run under.
 * @param agentActor - Actor string of the agent run.
 * @param ports - Service ports.
 * @param runtime - Id and clock factories.
 * @param signal - Caller cancellation.
 * @returns The awaiting outcome when a step needs a person, else null.
 */
async function runPlanSteps(
  record: ActionRecord,
  plan: ActionAgentPlan,
  startIndex: number,
  progress: PlanProgress,
  role: ActionContext['role'],
  agentActor: ActionActor,
  ports: ActionServicePorts,
  runtime: Runtime,
  signal: AbortSignal | undefined,
): Promise<Extract<ActionDispatchOutcome, { status: 'awaiting-confirmation' }> | null> {
  for (let index = startIndex; index < plan.steps.length; index += 1) {
    const step = plan.steps[index];
    if (step === undefined) {
      break;
    }
    const stepOutcome = await executePlanStep(
      record,
      step,
      index,
      progress,
      role,
      agentActor,
      ports,
      runtime,
      signal,
    );
    if (stepOutcome.status === 'paused') {
      return pausePlan(
        record,
        stepOutcome.pending.id,
        stepOutcome.planStepIndex,
        progress,
        role,
        ports,
      );
    }
  }
  return null;
}

/**
 * Reads one child step's versions from its stored result.
 *
 * @param result - Stored child result.
 * @returns The versions it wrote, or an empty list.
 */
function versionsOf(result: unknown): ActionVersionRef[] {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) {
    return [];
  }
  const versions = (result as { versions?: unknown }).versions;
  return Array.isArray(versions) ? (versions as ActionVersionRef[]) : [];
}

/**
 * Builds the queued agent payload from a resolved target.
 *
 * @param record - Queued parent action row.
 * @param definition - Parent registry definition.
 * @param runId - Agent run id.
 * @param role - Project role the agent inherits.
 * @param target - Resolved ladder target and sandbox.
 * @returns The payload to enqueue.
 */
function agentPayload(
  record: ActionRecord,
  definition: ActionDefinition,
  runId: string,
  role: ActionContext['role'],
  target: ActionAgentTarget,
): ActionAgentJobPayload {
  return {
    pool: 'agent',
    kind: 'action-agent',
    runId,
    actionId: record.id,
    action: definition.name,
    input: record.input,
    actor: record.actor,
    projectRole: role,
    ...(record.projectId === null ? {} : { projectId: record.projectId }),
    ...(record.editId === null ? {} : { editId: record.editId }),
    allowedActions: agentActionNames(),
    adapter: target.adapter,
    model: target.model,
    ...(target.account === undefined ? {} : { account: target.account }),
    maxSeconds: target.maxSeconds,
    jobRole: target.jobRole,
    sandboxDir: target.sandboxDir,
    bundle: target.bundle,
  };
}

/**
 * Creates and enqueues one agent action row. Dispatch only queues: it
 * returns as soon as the row exists, so the API can return the action id
 * while the plan and progress stream from the agent-pool worker.
 *
 * @param definition - Parent registry definition (`mode: 'agent'`).
 * @param request - Action request.
 * @param input - Parsed input.
 * @param actor - Parsed actor.
 * @param role - Parsed project role.
 * @param ports - Service ports.
 * @param runtime - Id and clock factories.
 * @param signal - Caller cancellation.
 * @returns The queued outcome with the action id and job id.
 */
async function enqueueAgentAction(
  definition: ActionDefinition,
  request: ActionRequest,
  input: Record<string, unknown>,
  actor: ActionRecord['actor'],
  role: ActionContext['role'],
  ports: ActionServicePorts,
  runtime: Runtime,
  signal: AbortSignal | undefined,
): Promise<Extract<ActionDispatchOutcome, { status: 'queued' }>> {
  const queue = ports.queue;
  const resolveTarget = ports.resolveAgentTarget;
  if (queue === undefined || resolveTarget === undefined) {
    throw actionError(
      ACTION_EXECUTION_CODE,
      `Agent action '${definition.name}' has no agent queue or target resolver wired.`,
      'Wire the agent pool queue and the ladder target resolver in the server composition root.',
      { action: definition.name },
    );
  }
  const runId = runtime.createId();
  const record = newRecord(
    definition,
    input,
    request,
    actor,
    runtime.createId(),
    runtime.now(),
    'queued',
  );
  record.agentRunId = runId;
  // Create the row before resolving the target so a resolver failure can
  // persist its failed state through the update path.
  await ports.store.create(record);
  notify(ports, { type: 'action.changed', action: { ...record } });
  let target: ActionAgentTarget;
  try {
    target = await resolveTarget({
      action: definition.name,
      actor,
      ...(record.projectId === null ? {} : { projectId: record.projectId }),
      ...(record.editId === null ? {} : { editId: record.editId }),
    });
  } catch (error: unknown) {
    return failAndThrow(ports, record, error, definition.name);
  }
  try {
    const payload = agentPayload(record, definition, runId, role, target);
    const queuedJob = await queue.enqueueAgentJob(payload, signal);
    return { status: 'queued', action: { ...record }, jobId: queuedJob.jobId };
  } catch (error: unknown) {
    return failAndThrow(ports, record, error, definition.name);
  }
}

/**
 * Claims and runs one queued agent action job, the agent-pool worker's
 * entry point. It updates the action row through running, done, failed,
 * cancelled or proposed, and builds the plan-first scoped invoker from
 * the payload's resolved target.
 *
 * @param job - Payload the queue carried.
 * @param ports - Service ports (store, backend and runner).
 * @param signal - Worker cancellation.
 * @returns The finished, awaiting-confirmation or cancelled outcome.
 */
export async function runActionAgentJob(
  job: ActionAgentJobPayload,
  ports: ActionServicePorts,
  signal?: AbortSignal,
): Promise<ActionDispatchOutcome> {
  const definition = requireDefinition(job.action);
  const record = await ports.store.get(job.actionId);
  if (record === undefined) {
    throw actionError(
      ACTION_EXECUTION_CODE,
      `Action '${job.actionId}' is not in the store.`,
      'Enqueue the agent action through dispatchAction before running its job.',
      { actionId: job.actionId },
    );
  }
  if (record.state !== 'queued') {
    throw actionError(
      ACTION_EXECUTION_CODE,
      `Action '${definition.name}' is ${record.state}, not queued.`,
      'Claim each queued agent job once.',
      { actionId: record.id, action: definition.name, state: record.state },
    );
  }
  const runner = ports.runAgentAction;
  if (runner === undefined) {
    return failAndThrow(
      ports,
      record,
      actionError(
        ACTION_EXECUTION_CODE,
        `Agent action '${definition.name}' has no agent runner wired.`,
        'Wire the agent action runner in the server composition root.',
        { action: definition.name },
      ),
      definition.name,
    );
  }
  record.state = 'running';
  await persist(ports, record);
  const runtime = runtimeOf(ports);
  const role = job.projectRole;
  const agentActor = `agent:${job.runId}` as const;
  const progress: PlanProgress = { steps: [], versions: [] };
  let plan: ActionAgentPlan | null = null;
  let nextIndex = 0;
  let pendingPause: { pending: ActionRecord; planStepIndex: number } | null = null;
  // Read through closures: the runner assigns `plan` and `pendingPause`
  // while running, so direct reads after the run would see the initial null type.
  const planIsShown = (): boolean => plan !== null;
  const planStepCount = (): number => plan?.steps.length ?? 0;
  const currentPause = (): { pending: ActionRecord; planStepIndex: number } | null => pendingPause;

  const announcePlan = async (candidate: ActionAgentPlan): Promise<void> => {
    if (plan !== null) {
      throw actionError(
        ACTION_EXECUTION_CODE,
        `Agent action '${definition.name}' showed its plan twice.`,
        'Call announcePlan once before running plan steps.',
        { action: definition.name },
      );
    }
    const validated = validatePlan(definition, candidate, role, agentActor);
    plan = validated;
    record.plan = validated;
    await persist(ports, record);
    notify(ports, {
      type: 'action.plan',
      actionId: record.id,
      action: definition.name,
      plan: validated,
    });
  };

  const invokeAction = async (name: string, rawInput: unknown): Promise<unknown> => {
    if (plan === null) {
      throw actionError(
        ACTION_EXECUTION_CODE,
        `Agent action '${definition.name}' called '${name}' before showing its plan.`,
        'Call announcePlan before invokeAction.',
        { action: definition.name, step: name },
      );
    }
    const waiting = currentPause();
    if (waiting !== null) {
      throw actionError(
        ACTION_CONFIRMATION_CODE,
        `Agent action '${definition.name}' is waiting for a person to confirm '${waiting.pending.name}'.`,
        'Ask a person to confirm the proposed action; the plan resumes after confirmation.',
        {
          action: definition.name,
          step: name,
          pendingActionId: waiting.pending.id,
        },
      );
    }
    if (isAborted(signal)) {
      throw actionError(
        ACTION_EXECUTION_CODE,
        `Agent action '${definition.name}' was cancelled before '${name}'.`,
        'Start the action again when you want it to run.',
        { action: definition.name, step: name },
      );
    }
    const expected = plan.steps[nextIndex];
    if (expected === undefined) {
      throw actionError(
        ACTION_EXECUTION_CODE,
        `Agent action '${definition.name}' called '${name}' but its plan has no more steps.`,
        'Call only the steps of the announced plan, in order.',
        { action: definition.name, step: name },
      );
    }
    if (expected.action !== name) {
      throw actionError(
        ACTION_EXECUTION_CODE,
        `Agent action '${definition.name}' called '${name}' out of plan order.`,
        `Run the announced step '${expected.action}' next.`,
        { action: definition.name, step: name, expected: expected.action },
      );
    }
    const child = requireDefinition(name);
    const input = parseActionInput(child, rawInput);
    if (canonicalJson(input) !== canonicalJson(expected.input)) {
      throw actionError(
        ACTION_EXECUTION_CODE,
        `Agent action '${definition.name}' called '${name}' with input that differs from its announced plan.`,
        'Call the announced step with exactly its announced input.',
        { action: definition.name, step: name },
      );
    }
    const stepOutcome = await executePlanStep(
      record,
      expected,
      nextIndex,
      progress,
      role,
      agentActor,
      ports,
      runtime,
      signal,
    );
    if (stepOutcome.status === 'paused') {
      pendingPause = {
        pending: stepOutcome.pending,
        planStepIndex: stepOutcome.planStepIndex,
      };
      throw actionError(
        ACTION_CONFIRMATION_CODE,
        `Agent action '${definition.name}' step '${name}' needs a person to confirm it.`,
        'Ask a person to confirm the proposed action; the plan resumes after confirmation.',
        {
          action: definition.name,
          step: name,
          pendingActionId: stepOutcome.pending.id,
        },
      );
    }
    nextIndex += 1;
    return stepOutcome.result;
  };

  const request: ActionAgentRunnerRequest = {
    job,
    action: definition.name,
    input: record.input,
    description: definition.description,
    announcePlan,
    invokeAction,
    progress: (update) => {
      notify(ports, {
        type: 'action.progress',
        actionId: record.id,
        action: definition.name,
        stage: update.stage,
        ...(update.message === undefined ? {} : { message: update.message }),
        ...(update.done === undefined ? {} : { done: update.done }),
        ...(update.total === undefined ? {} : { total: update.total }),
      });
    },
    ...(signal === undefined ? {} : { signal }),
  };

  try {
    const outcome = await runner(request, signal);
    // Check the tracked pause before completion: a runner that catches the
    // confirmation error must still leave the parent waiting for a person,
    // never finish done without the destructive step.
    const pause = currentPause();
    if (pause !== null) {
      return await pausePlan(record, pause.pending.id, pause.planStepIndex, progress, role, ports);
    }
    if (isAborted(signal)) {
      record.state = 'cancelled';
      await persist(ports, record);
      return { status: 'cancelled', action: { ...record } };
    }
    if (!planIsShown()) {
      throw actionError(
        ACTION_EXECUTION_CODE,
        `Agent action '${definition.name}' did not show its plan.`,
        'Call announcePlan before returning from the action run.',
        { action: definition.name },
      );
    }
    const plannedSteps = planStepCount();
    if (progress.steps.length !== plannedSteps) {
      throw actionError(
        ACTION_EXECUTION_CODE,
        `Agent action '${definition.name}' finished after ${String(progress.steps.length)} of ${String(plannedSteps)} planned steps.`,
        'Run every announced plan step in order before returning from the action run.',
        {
          action: definition.name,
          planned: plannedSteps,
          completed: progress.steps.length,
        },
      );
    }
    return await finishPlan(record, outcome.summary, progress, outcome, ports);
  } catch (error: unknown) {
    const pause = currentPause();
    if (pause !== null) {
      return pausePlan(record, pause.pending.id, pause.planStepIndex, progress, role, ports);
    }
    if (isAborted(signal)) {
      record.state = 'cancelled';
      await persist(ports, record);
      return { status: 'cancelled', action: { ...record } };
    }
    return failAndThrow(ports, record, error, definition.name);
  }
}

/**
 * Executes one existing direct action row according to its registry mode.
 *
 * @param definition - Registry definition.
 * @param record - Existing row.
 * @param ports - Service ports.
 * @param runtime - Id and clock factories.
 * @param role - Role used for gates.
 * @param signal - Caller cancellation.
 * @returns The outcome.
 */
async function executeExisting(
  definition: ActionDefinition,
  record: ActionRecord,
  ports: ActionServicePorts,
  runtime: Runtime,
  role: ActionContext['role'],
  signal: AbortSignal | undefined,
): Promise<ActionDispatchOutcome> {
  return (await runDirectRecord(definition, record, ports, runtime, role, signal)).outcome;
}

/**
 * Dispatches one registry action: validates the request at the boundary,
 * creates an `actions` row, runs a direct action at once or queues an
 * `agent` action job, and returns its outcome. Destructive and publish
 * actions from a person need `confirmed: true`; from an agent they always
 * stop at `proposed` until a person confirms.
 *
 * @param request - Action request from the API, MCP or CLI.
 * @param ports - Service ports (store, backend, agent queue and runner).
 * @param signal - Caller cancellation.
 * @returns The action outcome.
 */
export async function dispatchAction(
  request: ActionRequest,
  ports: ActionServicePorts,
  signal?: AbortSignal,
): Promise<ActionDispatchOutcome> {
  const definition = requireDefinition(request.name);
  const actor = parseActionActor(request.actor);
  const role = parseActionRole(request.role);
  enforceAgentAllowed(definition, actor);
  const input = parseActionInput(definition, request.input);
  enforceMinimumRole(definition, role);
  const runtime = runtimeOf(ports);
  const needsPerson = requiresPersonConfirmation(definition);
  const mustWait = needsPerson && (isAgentActor(actor) || request.confirmed !== true);
  if (definition.mode === 'agent' && !mustWait) {
    return enqueueAgentAction(definition, request, input, actor, role, ports, runtime, signal);
  }
  const record = newRecord(
    definition,
    input,
    request,
    actor,
    runtime.createId(),
    runtime.now(),
    mustWait ? 'proposed' : 'queued',
  );
  await ports.store.create(record);
  notify(ports, { type: 'action.changed', action: { ...record } });
  if (mustWait) {
    return { status: 'awaiting-confirmation', action: { ...record } };
  }
  return executeExisting(definition, record, ports, runtime, role, signal);
}

/**
 * Resumes a parent plan after one of its confirmable steps finished, and
 * finishes the parent when no step remains. This is what makes a
 * multi-step plan survive the person's confirmation instead of leaving
 * the parent in `proposed` forever.
 *
 * @param child - The confirmed child action row.
 * @param childOutcome - Its finished outcome.
 * @param ports - Service ports.
 * @param signal - Caller cancellation.
 * @returns The resumed parent outcome, or undefined when no parent waits.
 */
async function resumeParentPlan(
  child: ActionRecord,
  childOutcome: Extract<ActionDispatchOutcome, { status: 'done' }>,
  ports: ActionServicePorts,
  signal: AbortSignal | undefined,
): Promise<ActionDispatchOutcome | undefined> {
  if (child.agentRunId === null) {
    return undefined;
  }
  const parent = await ports.store.findByAgentRunId(child.agentRunId);
  if (parent?.state !== 'proposed') {
    return undefined;
  }
  const plan = parent.plan;
  if (plan === null) {
    return undefined;
  }
  const parsed = PendingPlanStateSchema.safeParse(parent.result);
  if (!parsed.success || parsed.data.awaitingActionId !== child.id) {
    return undefined;
  }
  const pending = parsed.data;
  const runtime = runtimeOf(ports);
  const progress: PlanProgress = {
    steps: [
      ...pending.steps,
      { action: child.name, actionId: child.id, result: childOutcome.action.result },
    ],
    versions: [...pending.versions, ...versionsOf(childOutcome.action.result)],
  };
  parent.state = 'running';
  await persist(ports, parent);
  try {
    const paused = await runPlanSteps(
      parent,
      plan,
      pending.planStepIndex + 1,
      progress,
      pending.projectRole,
      `agent:${child.agentRunId}` as const,
      ports,
      runtime,
      signal,
    );
    if (paused !== null) {
      return paused;
    }
    return await finishPlan(parent, plan.summary, progress, null, ports);
  } catch (error: unknown) {
    return failAndThrow(ports, parent, error, parent.name);
  }
}

/**
 * Marks the paused parent failed when its confirmed child step failed
 * before resuming, so the parent never stays `proposed` with an awaiting
 * id that cannot be confirmed again. Completed earlier steps stay in the
 * failed result for audit.
 *
 * @param child - The confirmed child action row that failed.
 * @param error - Failure the child threw.
 * @param ports - Service ports.
 */
async function failPausedParentAfterChildFailure(
  child: ActionRecord,
  error: unknown,
  ports: ActionServicePorts,
): Promise<void> {
  if (child.agentRunId === null) {
    return;
  }
  const parent = await ports.store.findByAgentRunId(child.agentRunId);
  if (parent?.state !== 'proposed' || parent.plan === null) {
    return;
  }
  const parsed = PendingPlanStateSchema.safeParse(parent.result);
  if (!parsed.success || parsed.data.awaitingActionId !== child.id) {
    return;
  }
  const failure = failureOf(error, parent.name);
  parent.state = 'failed';
  parent.result = {
    ...failure.result,
    failedActionId: child.id,
    failedAction: child.name,
    steps: parsed.data.steps,
    versions: parsed.data.versions,
  };
  await persist(ports, parent);
}

/**
 * Wraps a failure from resuming the parent plan so the confirming caller
 * still receives the completed child action outcome and parent id in the
 * finding data.
 *
 * @param error - Failure thrown while resuming the parent.
 * @param child - The confirmed child action row that completed.
 * @param parentActionId - Paused parent id, when found.
 * @returns A typed error preserving the original finding and outcome.
 */
function confirmationResumeFailure(
  error: unknown,
  child: ActionRecord,
  parentActionId: string | undefined,
): CutroomError {
  const failure = failureOf(error, child.name);
  const source = failure.error.finding;
  return new CutroomError(
    finding(source.code, {
      severity: source.severity,
      message: source.message,
      hint: source.hint,
      ...(source.location === undefined ? {} : { location: source.location }),
      data: {
        ...(source.data ?? {}),
        confirmedActionId: child.id,
        confirmedAction: child.name,
        confirmedActionState: child.state,
        confirmedResult: child.result,
        ...(parentActionId === undefined ? {} : { parentActionId }),
      },
    }),
    { cause: error },
  );
}

/**
 * Confirms one proposed destructive or publish action as a person and
 * runs it. Agents are refused; the confirming person's role must meet
 * the action minimum and the action must still be `proposed`. When the
 * confirmed action was a step of a paused agent plan, the rest of that
 * plan resumes and the parent reaches a result. A failed child marks the
 * paused parent failed, and a later resumed-step failure is reported
 * with the completed child outcome in the finding data.
 *
 * @param request - Confirmation request naming the proposed action.
 * @param ports - Service ports.
 * @param signal - Caller cancellation.
 * @returns The finished outcome with the confirmation actor recorded.
 */
export async function confirmAction(
  request: ActionConfirmRequest,
  ports: ActionServicePorts,
  signal?: AbortSignal,
): Promise<ActionDispatchOutcome> {
  const actor = parseActionActor(request.actor);
  if (isAgentActor(actor)) {
    throw actionError(
      ACTION_CONFIRMATION_CODE,
      'Only a person can confirm a destructive or publish action.',
      'Ask a person with the needed project role to confirm the action.',
    );
  }
  const role = parseActionRole(request.role);
  const record = await ports.store.get(request.actionId);
  if (record === undefined) {
    throw actionError(
      ACTION_CONFIRMATION_STATE_CODE,
      `Action '${request.actionId}' is not waiting for confirmation.`,
      'Dispatch the action first, then confirm the proposed action id it returns.',
      { actionId: request.actionId },
    );
  }
  const definition = requireDefinition(record.name);
  if (!requiresPersonConfirmation(definition)) {
    throw actionError(
      ACTION_CONFIRMATION_STATE_CODE,
      `Action '${record.name}' does not need a person's confirmation.`,
      'Dispatch it directly.',
      { actionId: record.id, action: record.name },
    );
  }
  if (record.state !== 'proposed') {
    throw actionError(
      ACTION_CONFIRMATION_STATE_CODE,
      `Action '${record.name}' is ${record.state}, not waiting for confirmation.`,
      'Confirm only a proposed action that has not run yet.',
      { actionId: record.id, action: record.name, state: record.state },
    );
  }
  enforceMinimumRole(definition, role);
  const runtime = runtimeOf(ports);
  let outcome: ActionDispatchOutcome;
  try {
    outcome = await executeExisting(definition, record, ports, runtime, role, signal);
  } catch (error: unknown) {
    await failPausedParentAfterChildFailure(record, error, ports);
    throw error;
  }
  if (
    outcome.status === 'done' &&
    record.result !== null &&
    typeof record.result === 'object' &&
    !Array.isArray(record.result)
  ) {
    record.result = {
      ...(record.result as Record<string, unknown>),
      confirmedBy: actor,
    };
    await persist(ports, record);
    const finished: Extract<ActionDispatchOutcome, { status: 'done' }> = {
      status: 'done',
      action: { ...record },
    };
    const parent =
      record.agentRunId === null
        ? undefined
        : await ports.store.findByAgentRunId(record.agentRunId);
    try {
      await resumeParentPlan(record, finished, ports, signal);
    } catch (error: unknown) {
      throw confirmationResumeFailure(error, record, parent?.id);
    }
    return finished;
  }
  return outcome;
}
