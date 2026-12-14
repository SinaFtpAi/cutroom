import { randomUUID } from 'node:crypto';

import { CutroomError } from '@cutroom/core';

import {
  ACTION_CONFIRMATION_CODE,
  ACTION_CONFIRMATION_STATE_CODE,
  ACTION_EXECUTION_CODE,
} from './codes.js';
import type { ActionServicePorts } from './ports.js';
import { agentActionNames, requiresPersonConfirmation } from './registry.js';
import type {
  ActionAgentPlan,
  ActionAgentRunnerRequest,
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
 * confirmation entry point. Direct handlers and agent steps both go
 * through the same role and agent-allowed gates.
 */

/** Runtime id and clock factories every execution shares. */
interface Runtime {
  /** Id factory, deterministic in tests. */
  createId: () => string;
  /** ISO clock, fixed in tests. */
  now: () => string;
}

/** Internal pause signal thrown when an agent plan hits a destructive step. */
class ConfirmationPending extends Error {
  /**
   * @param pending - The proposed child action waiting for a person.
   */
  constructor(readonly pending: ActionRecord) {
    super(`Action ${pending.name} needs a person's confirmation.`);
    this.name = 'ConfirmationPending';
  }
}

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
 * Runs one agent action row: enqueues an `agent` pool job, exposes a
 * plan-first scoped invoker to the runner, streams progress and stores
 * the aggregated result with versions. A destructive or publish step
 * pauses the parent action as `proposed` until a person confirms the
 * child action.
 *
 * @param definition - Registry definition (`mode: 'agent'`).
 * @param record - Existing row in `queued` state.
 * @param ports - Service ports.
 * @param runtime - Id and clock factories.
 * @param role - Role inherited by plan steps.
 * @param signal - Caller cancellation.
 * @returns The finished, awaiting-confirmation or cancelled outcome.
 */
async function runAgentRecord(
  definition: ActionDefinition,
  record: ActionRecord,
  ports: ActionServicePorts,
  runtime: Runtime,
  role: ActionContext['role'],
  signal: AbortSignal | undefined,
): Promise<ActionDispatchOutcome> {
  const queue = ports.queue;
  const runner = ports.runAgentAction;
  if (queue === undefined || runner === undefined) {
    const failure = failureOf(
      actionError(
        ACTION_EXECUTION_CODE,
        `Agent action '${definition.name}' has no agent runner wired.`,
        'Wire the agent pool queue and runner in the server composition root.',
        { action: definition.name },
      ),
      definition.name,
    );
    record.state = 'failed';
    record.result = failure.result;
    await persist(ports, record);
    throw failure.error;
  }
  const runId = runtime.createId();
  record.agentRunId = runId;
  const payload = {
    pool: 'agent' as const,
    kind: 'action-agent' as const,
    runId,
    actionId: record.id,
    action: definition.name,
    input: record.input,
    actor: record.actor,
    role,
    ...(record.projectId === null ? {} : { projectId: record.projectId }),
    ...(record.editId === null ? {} : { editId: record.editId }),
    allowedActions: agentActionNames(),
  };
  try {
    await queue.enqueueAgentJob(payload, signal);
  } catch (error: unknown) {
    return failAndThrow(ports, record, error, definition.name);
  }
  record.state = 'running';
  await persist(ports, record);
  let planShown = false;
  let plan: ActionAgentPlan | null = null;
  const steps: { action: string; actionId: string; result: unknown }[] = [];
  const versions: ActionVersionRef[] = [];
  const agentActor = `agent:${runId}` as const;
  const planIsShown = (): boolean => planShown;

  const announcePlan = async (candidate: ActionAgentPlan): Promise<void> => {
    if (planIsShown()) {
      throw actionError(
        ACTION_EXECUTION_CODE,
        `Agent action '${definition.name}' showed its plan twice.`,
        'Call announcePlan once before running plan steps.',
      );
    }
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
    planShown = true;
    plan = parsed.data;
    record.plan = plan;
    await persist(ports, record);
    notify(ports, {
      type: 'action.plan',
      actionId: record.id,
      action: definition.name,
      plan,
    });
  };

  const invokeAction = async (name: string, rawInput: unknown): Promise<unknown> => {
    if (!planIsShown()) {
      throw actionError(
        ACTION_EXECUTION_CODE,
        `Agent action '${definition.name}' called '${name}' before showing its plan.`,
        'Call announcePlan before invokeAction.',
        { action: definition.name, step: name },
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
    const childDefinition = requireDefinition(name);
    enforceAgentAllowed(childDefinition, agentActor);
    if (childDefinition.mode !== 'direct') {
      throw actionError(
        ACTION_EXECUTION_CODE,
        `Agent plan step '${name}' is not a direct action.`,
        'Agent plans call direct registry actions only.',
        { action: definition.name, step: name },
      );
    }
    const childInput = parseActionInput(childDefinition, rawInput);
    enforceMinimumRole(childDefinition, role);
    const childId = runtime.createId();
    const childRecord: ActionRecord = {
      id: childId,
      name: childDefinition.name,
      actor: agentActor,
      projectId: record.projectId,
      editId: record.editId,
      input: childInput,
      mode: 'direct',
      state: 'queued',
      plan: null,
      result: null,
      agentRunId: null,
      createdAt: runtime.now(),
    };
    if (requiresPersonConfirmation(childDefinition)) {
      childRecord.state = 'proposed';
      await ports.store.create(childRecord);
      notify(ports, { type: 'action.changed', action: { ...childRecord } });
      throw new ConfirmationPending({ ...childRecord });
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
        `Plan step '${name}' did not finish.`,
        'Check the step input and target, then run the action again.',
        { action: definition.name, step: name },
      );
    }
    versions.push(...executed.versions);
    steps.push({ action: name, actionId: childId, result: executed.result });
    return executed.result;
  };

  const request: ActionAgentRunnerRequest = {
    job: payload,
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
    if (!planIsShown()) {
      throw actionError(
        ACTION_EXECUTION_CODE,
        `Agent action '${definition.name}' did not show its plan.`,
        'Call announcePlan before returning from the action run.',
        { action: definition.name },
      );
    }
    const lastStep = steps.at(-1);
    record.result = {
      summary: outcome.summary,
      steps,
      versions: [...versions],
      output: lastStep === undefined ? null : lastStep.result,
      ...(outcome.tokensIn === undefined ? {} : { tokensIn: outcome.tokensIn }),
      ...(outcome.tokensOut === undefined ? {} : { tokensOut: outcome.tokensOut }),
    };
    record.state = 'done';
    await persist(ports, record);
    return { status: 'done', action: { ...record } };
  } catch (error: unknown) {
    if (error instanceof ConfirmationPending) {
      record.state = 'proposed';
      record.result = { awaitingActionId: error.pending.id };
      await persist(ports, record);
      return {
        status: 'awaiting-confirmation',
        action: { ...record },
        pendingActionId: error.pending.id,
      };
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
 * Executes one existing action row according to its registry mode.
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
  if (definition.mode === 'agent') {
    return runAgentRecord(definition, record, ports, runtime, role, signal);
  }
  return (await runDirectRecord(definition, record, ports, runtime, role, signal)).outcome;
}

/**
 * Dispatches one registry action: validates the request at the boundary,
 * creates an `actions` row, runs or queues it, and returns its outcome.
 * Destructive and publish actions from a person need `confirmed: true`;
 * from an agent they always stop at `proposed` until a person confirms.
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
 * Confirms one proposed destructive or publish action as a person and
 * runs it. Agents are refused; the confirming person's role must meet
 * the action minimum and the action must still be `proposed`.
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
  const outcome = await executeExisting(definition, record, ports, runtime, role, signal);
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
    return { status: 'done', action: { ...record } };
  }
  return outcome;
}
