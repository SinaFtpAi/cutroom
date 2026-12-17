import { CutwrightError, finding } from '@cutwright/core';

import { ACTION_CONFIRMATION_CODE, ACTION_CONFIRMATION_STATE_CODE } from './codes.js';
import type { ActionServicePorts } from './ports.js';
import { requiresPersonConfirmation } from './registry.js';
import type {
  ActionConfirmRequest,
  ActionContext,
  ActionDefinition,
  ActionDispatchOutcome,
  ActionRecord,
  ActionRequest,
} from './types.js';
import {
  actionError,
  enforceAgentAllowed,
  enforceMinimumRole,
  isAgentActor,
  parseActionActor,
  parseActionRole,
  parseActionInput,
  requireDefinition,
} from './validation.js';
import { enqueueAgentAction } from './engine-agent.js';
import { failPausedParentAfterChildFailure, resumeParentPlan } from './engine-plan.js';
import {
  failureOf,
  newRecord,
  notify,
  persist,
  runDirectRecord,
  runtimeOf,
} from './engine-state.js';
import type { Runtime } from './engine-state.js';

export { runActionAgentJob } from './engine-agent.js';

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
): CutwrightError {
  const failure = failureOf(error, child.name);
  const source = failure.error.finding;
  return new CutwrightError(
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
