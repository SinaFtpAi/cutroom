import { ACTION_EXECUTION_CODE } from './codes.js';
import type { ActionServicePorts } from './ports.js';
import { requiresPersonConfirmation } from './registry.js';
import type {
  ActionActor,
  ActionAgentPlan,
  ActionAgentPlanStep,
  ActionContext,
  ActionDefinition,
  ActionDispatchOutcome,
  ActionRecord,
  ActionVersionRef,
} from './types.js';
import { ActionAgentPlanSchema } from './types.js';
import {
  actionError,
  enforceAgentAllowed,
  enforceMinimumRole,
  parseActionInput,
  requireDefinition,
} from './validation.js';
import {
  PendingPlanStateSchema,
  failAndThrow,
  failureOf,
  notify,
  persist,
  runDirectRecord,
  runtimeOf,
} from './engine-state.js';
import type { PendingPlanState, PlanProgress, PlanStepOutcome, Runtime } from './engine-state.js';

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
export function validatePlan(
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
export async function executePlanStep(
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
export async function pausePlan(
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
export async function finishPlan(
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
export async function runPlanSteps(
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
export function versionsOf(result: unknown): ActionVersionRef[] {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) {
    return [];
  }
  const versions = (result as { versions?: unknown }).versions;
  return Array.isArray(versions) ? (versions as ActionVersionRef[]) : [];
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
export async function resumeParentPlan(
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
export async function failPausedParentAfterChildFailure(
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
