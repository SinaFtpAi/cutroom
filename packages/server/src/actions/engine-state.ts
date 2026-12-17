import { randomUUID } from 'node:crypto';

import { CutwrightError } from '@cutwright/core';
import { ProjectRoleSchema } from '@cutwright/schema';
import { z } from 'zod';

import { ACTION_EXECUTION_CODE } from './codes.js';
import type { ActionServicePorts } from './ports.js';
import type {
  ActionContext,
  ActionDefinition,
  ActionDispatchOutcome,
  ActionHandlerOutcome,
  ActionRecord,
  ActionRequest,
  ActionStreamEvent,
  ActionVersionRef,
} from './types.js';
import { actionError } from './validation.js';

/** Runtime id and clock factories every execution shares. */
export interface Runtime {
  /** Id factory, deterministic in tests. */
  createId: () => string;
  /** ISO clock, fixed in tests. */
  now: () => string;
}

/** Outcome of one plan step: its result or the pause it created. */
export type PlanStepOutcome =
  | { status: 'done'; result: unknown }
  | { status: 'paused'; pending: ActionRecord; planStepIndex: number };

/** One executed plan step as the parent result records it. */
export interface PlanStepRecord {
  /** Registry action the step called. */
  action: string;
  /** Child action row id. */
  actionId: string;
  /** Child handler result. */
  result: unknown;
}

/** Accumulated progress of one plan run. */
export interface PlanProgress {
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
export const PendingPlanStateSchema = z.strictObject({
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
export type PendingPlanState = z.infer<typeof PendingPlanStateSchema>;

/**
 * Builds the default runtime factories for production.
 *
 * @param ports - Service ports that may override id or clock.
 * @returns Id and clock factories.
 */
export function runtimeOf(ports: ActionServicePorts): Runtime {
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
export function notify(ports: ActionServicePorts, event: ActionStreamEvent): void {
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
export function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Persists one updated record and emits its `action.changed` event.
 *
 * @param ports - Service ports.
 * @param record - Record to store.
 */
export async function persist(ports: ActionServicePorts, record: ActionRecord): Promise<void> {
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
export function newRecord(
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
export function contextFor(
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
 * Normalises a thrown handler or runner error into a `CutwrightError`
 * carrying its code and message for the persisted failed result.
 *
 * @param error - Whatever the handler or runner threw.
 * @param action - Action name for the message.
 * @returns The error to rethrow and its result payload.
 */
export function failureOf(
  error: unknown,
  action: string,
): { error: CutwrightError; result: Record<string, unknown> } {
  if (error instanceof CutwrightError) {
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
export async function failAndThrow(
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
export interface DirectExecution {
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
export async function runDirectRecord(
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
