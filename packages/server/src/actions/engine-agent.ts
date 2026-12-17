import { canonicalJson } from '@cutwright/core';

import { ACTION_CONFIRMATION_CODE, ACTION_EXECUTION_CODE } from './codes.js';
import type { ActionServicePorts } from './ports.js';
import { agentActionNames } from './registry.js';
import type {
  ActionAgentJobPayload,
  ActionAgentPlan,
  ActionAgentRunnerRequest,
  ActionAgentTarget,
  ActionContext,
  ActionDefinition,
  ActionDispatchOutcome,
  ActionRecord,
  ActionRequest,
} from './types.js';
import { actionError, parseActionInput, requireDefinition } from './validation.js';
import { executePlanStep, finishPlan, pausePlan, validatePlan } from './engine-plan.js';
import { failAndThrow, isAborted, newRecord, notify, persist, runtimeOf } from './engine-state.js';
import type { PlanProgress, Runtime } from './engine-state.js';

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
export function agentPayload(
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
export async function enqueueAgentAction(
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
