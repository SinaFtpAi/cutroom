import { versionsFromActionResult } from './types.js';
import type {
  ActionMode,
  ActionPlan,
  ActionProgressUpdate,
  ActionRecordView,
  ActionState,
  ActionSubmission,
  ActionVersionRef,
} from './types.js';
import type { ActionStreamEventView } from './stream.js';

export { versionsFromActionResult } from './types.js';

/**
 * Pure action tracker (task P12.09): folds dispatched actions and live
 * action stream events into the cards the command box and agent
 * buttons show. It keeps plan, progress, versions and the final
 * result per action in dispatch order, and records which versions the
 * person already undid without rewriting history.
 */

/** One action card's folded state. */
export interface TrackedAction {
  /** Action row id. */
  id: string;
  /** Registry action name. */
  name: string;
  /** Direct or agent mode, when known. */
  mode?: ActionMode | undefined;
  /** Current lifecycle state. */
  state: ActionState;
  /** Validated input sent. */
  input: Record<string, unknown>;
  /** Announced plan, or null until it arrives. */
  plan: ActionPlan | null;
  /** Progress updates in arrival order. */
  progress: ActionProgressUpdate[];
  /** Versions written by this action, newest last. */
  versions: ActionVersionRef[];
  /** Version ids already undone from this card. */
  undoneVersionIds: string[];
  /** Final result payload, or null while running. */
  result: unknown;
  /** Proposed action id waiting for a person's confirmation, when any. */
  pendingActionId?: string | undefined;
  /** Agent run id, or null when none. */
  agentRunId: string | null;
  /** Creation time, ISO 8601, when the server named one. */
  createdAt?: string | undefined;
}

/** All tracked actions in dispatch order. */
export interface ActionTrackerState {
  /** One card per action. */
  actions: TrackedAction[];
}

/**
 * Builds an empty tracker state.
 *
 * @returns A state with no actions.
 */
export function createActionTrackerState(): ActionTrackerState {
  return { actions: [] };
}

/**
 * Finds one tracked action by id.
 *
 * @param state - Tracker state.
 * @param actionId - Action row id.
 * @returns The action card, or undefined when not tracked.
 */
export function actionById(state: ActionTrackerState, actionId: string): TrackedAction | undefined {
  return state.actions.find((action) => action.id === actionId);
}

/** States after which an action never moves again. */
const TERMINAL_STATES: ReadonlySet<ActionState> = new Set(['done', 'failed', 'cancelled']);

/**
 * Keeps the later lifecycle state when an older reply or a replay
 * arrives out of order, so a finished card never returns to queued.
 * The lifecycle is not monotonic: a running agent plan pauses for a
 * person's confirmation as `proposed`, so `proposed` wins over
 * queued/running while a later `running` after confirmation resumes
 * the card.
 *
 * @param current - State already held, when any.
 * @param incoming - State from the newer payload.
 * @returns The state to keep.
 */
function preferState(
  current: ActionState | undefined,
  incoming: ActionState | undefined,
): ActionState {
  if (incoming === undefined) {
    return current ?? 'queued';
  }
  if (current === undefined) {
    return incoming;
  }
  if (TERMINAL_STATES.has(current)) {
    return current;
  }
  if (incoming === 'proposed') {
    return 'proposed';
  }
  if (current === 'proposed' && incoming === 'queued') {
    return 'proposed';
  }
  const rank: Readonly<Record<ActionState, number>> = {
    proposed: 0,
    queued: 1,
    running: 2,
    done: 3,
    failed: 3,
    cancelled: 3,
  };
  return rank[incoming] >= rank[current] ? incoming : current;
}

/**
 * Reads the proposed child action id a paused plan stores in its
 * result (`awaitingActionId`), the token P12.08 resumes the plan by.
 *
 * @param result - Stored action result payload.
 * @returns The pending action id, or undefined when the result has none.
 */
function awaitingActionIdFromResult(result: unknown): string | undefined {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) {
    return undefined;
  }
  const value = (result as { awaitingActionId?: unknown }).awaitingActionId;
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * The proposed action id a proposed row waits on: the child action
 * named in a paused plan result, else the row itself for a direct
 * destructive action.
 *
 * @param record - Server action row.
 * @returns The pending action id when the row is proposed, else undefined.
 */
function pendingActionIdFromRecord(record: ActionRecordView): string | undefined {
  if (record.state !== 'proposed') {
    return undefined;
  }
  return awaitingActionIdFromResult(record.result) ?? record.id;
}

/**
 * Merges two version lists by version id, keeping first-seen order and
 * the latest fields for a repeat.
 *
 * @param existing - Versions already held.
 * @param incoming - New versions.
 * @returns The merged list.
 */
function mergeVersions(
  existing: readonly ActionVersionRef[],
  incoming: readonly ActionVersionRef[],
): ActionVersionRef[] {
  const byId = new Map<string, ActionVersionRef>();
  for (const version of existing) {
    byId.set(version.versionId, version);
  }
  for (const version of incoming) {
    byId.set(version.versionId, version);
  }
  return [...byId.values()];
}

/**
 * Builds the state for an action the stream named before this page
 * dispatched it.
 *
 * @param id - Action row id.
 * @param name - Registry action name, or a fallback.
 * @returns A running placeholder card.
 */
function placeholderAction(id: string, name: string): TrackedAction {
  return {
    id,
    name: name === '' ? 'action' : name,
    state: 'running',
    input: {},
    plan: null,
    progress: [],
    versions: [],
    undoneVersionIds: [],
    result: null,
    agentRunId: null,
  };
}

/**
 * Sets or clears the pending confirmation id that belongs to one state.
 *
 * @param state - State the merged card now holds.
 * @param candidate - Pending id from the payload, when any.
 * @returns The pending id only while the card is proposed.
 */
function pendingForState(state: ActionState, candidate: string | undefined): string | undefined {
  return state === 'proposed' ? candidate : undefined;
}

/**
 * Replaces or appends one action card in dispatch order.
 *
 * @param actions - Existing cards.
 * @param next - The updated card.
 * @returns The new card list.
 */
function upsertAction(actions: readonly TrackedAction[], next: TrackedAction): TrackedAction[] {
  const index = actions.findIndex((action) => action.id === next.id);
  if (index < 0) {
    return [...actions, next];
  }
  return actions.map((action, position) => (position === index ? next : action));
}

/**
 * Merges one server action row into a card, keeping plan, progress and
 * versions that arrived earlier on the stream.
 *
 * @param existing - Card already held, when any.
 * @param record - Server row after the change.
 * @param fallbackName - Registry name to use when the row omits one.
 * @param fallbackInput - Input to use when the row omits one.
 * @returns The merged card.
 */
function mergeRecordIntoAction(
  existing: TrackedAction | undefined,
  record: ActionRecordView,
  fallbackName: string,
  fallbackInput: Record<string, unknown>,
): TrackedAction {
  const base = existing ?? placeholderAction(record.id, fallbackName);
  const name = record.name !== '' ? record.name : base.name !== '' ? base.name : fallbackName;
  const recordHasInput = Object.keys(record.input).length > 0;
  const hasResult = record.result !== null && record.result !== undefined;
  const nextState = preferState(existing?.state, record.state);
  const recordPending = pendingActionIdFromRecord(record);
  const nextPending = pendingForState(
    nextState,
    recordPending ?? base.pendingActionId ?? (record.state === 'proposed' ? record.id : undefined),
  );
  return {
    ...base,
    name,
    state: nextState,
    input: recordHasInput
      ? record.input
      : Object.keys(base.input).length > 0
        ? base.input
        : fallbackInput,
    plan: record.plan ?? base.plan,
    versions: mergeVersions(base.versions, versionsFromActionResult(record.result)),
    result: hasResult ? record.result : base.result,
    pendingActionId: nextPending,
    ...(record.mode === undefined
      ? base.mode === undefined
        ? {}
        : { mode: base.mode }
      : { mode: record.mode }),
    ...(record.agentRunId === undefined || record.agentRunId === null
      ? base.agentRunId === null
        ? {}
        : { agentRunId: base.agentRunId }
      : { agentRunId: record.agentRunId }),
    ...(record.createdAt === undefined
      ? base.createdAt === undefined
        ? {}
        : { createdAt: base.createdAt }
      : { createdAt: record.createdAt }),
  };
}

/**
 * Derives the incoming state of a dispatch reply, ignoring an unknown
 * status so an existing running card never drops back to queued.
 *
 * @param submission - Normalised dispatch reply.
 * @returns The state to prefer, or undefined when the reply names none.
 */
function submissionState(submission: ActionSubmission): ActionState | undefined {
  if (submission.state !== undefined) {
    return submission.state;
  }
  if (submission.status === undefined || submission.status === 'unknown') {
    return undefined;
  }
  return deriveStateFromStatus(submission.status);
}

/**
 * Records a dispatch reply in the tracker, creating the card when the
 * action was not already announced by the stream.
 *
 * @param state - Current tracker state.
 * @param submission - Normalised dispatch reply.
 * @returns The next tracker state.
 */
export function trackDispatchedAction(
  state: ActionTrackerState,
  submission: ActionSubmission,
): ActionTrackerState {
  const existing = actionById(state, submission.actionId);
  const incomingState = submissionState(submission);
  let next: TrackedAction;
  if (submission.record !== undefined) {
    next = mergeRecordIntoAction(existing, submission.record, submission.name, submission.input);
    if (incomingState !== undefined) {
      next = { ...next, state: preferState(existing?.state, incomingState) };
    }
  } else if (existing !== undefined) {
    next = {
      ...existing,
      name: existing.name !== '' ? existing.name : submission.name,
      input: Object.keys(existing.input).length > 0 ? existing.input : submission.input,
      state: preferState(existing.state, incomingState),
    };
  } else {
    const base = placeholderAction(submission.actionId, submission.name);
    next = {
      ...base,
      name: submission.name,
      input: submission.input,
      state: preferState(undefined, incomingState ?? deriveStateFromStatus(submission.status)),
    };
  }
  const pendingCandidate =
    submission.pendingActionId ?? next.pendingActionId ?? submission.actionId;
  next = {
    ...next,
    pendingActionId: pendingForState(next.state, pendingCandidate),
  };
  return { actions: upsertAction(state.actions, next) };
}

/**
 * Records a successful confirmation reply and clears the pending
 * marker from any parent card whose paused plan waited on that action,
 * so its confirm button cannot be clicked a second time before the
 * stream catches up.
 *
 * @param state - Current tracker state.
 * @param pendingActionId - Proposed action id that was confirmed.
 * @param submission - Confirmation dispatch reply.
 * @returns The next tracker state.
 */
export function applyActionConfirmation(
  state: ActionTrackerState,
  pendingActionId: string,
  submission: ActionSubmission,
): ActionTrackerState {
  const tracked = trackDispatchedAction(state, submission);
  const actions = tracked.actions.map((action) => {
    if (action.id === submission.actionId || action.pendingActionId !== pendingActionId) {
      return action;
    }
    return {
      ...action,
      state: action.state === 'proposed' ? 'running' : action.state,
      pendingActionId: undefined,
    };
  });
  return { actions };
}

/**
 * Maps a dispatch outcome status to the card's lifecycle state.
 *
 * @param status - Dispatch outcome status.
 * @returns The initial state for a card with no server row.
 */
function deriveStateFromStatus(status: ActionSubmission['status']): ActionState {
  switch (status) {
    case 'done':
      return 'done';
    case 'awaiting-confirmation':
      return 'proposed';
    case 'cancelled':
      return 'cancelled';
    case 'queued':
    case 'unknown':
    case undefined:
      return 'queued';
  }
}

/**
 * Applies one parsed action stream event to the tracker.
 *
 * @param state - Current tracker state.
 * @param event - Parsed stream event.
 * @returns The next tracker state.
 */
export function applyActionStreamEvent(
  state: ActionTrackerState,
  event: ActionStreamEventView,
): ActionTrackerState {
  switch (event.type) {
    case 'action.changed': {
      const existing = actionById(state, event.action.id);
      const next = mergeRecordIntoAction(existing, event.action, event.action.name, {});
      return { actions: upsertAction(state.actions, next) };
    }
    case 'action.plan': {
      const existing =
        actionById(state, event.actionId) ?? placeholderAction(event.actionId, event.action ?? '');
      const next: TrackedAction = {
        ...existing,
        name: event.action !== undefined && event.action !== '' ? event.action : existing.name,
        plan: event.plan,
        state: preferState(existing.state, 'running'),
      };
      return { actions: upsertAction(state.actions, next) };
    }
    case 'action.progress': {
      const existing =
        actionById(state, event.actionId) ?? placeholderAction(event.actionId, event.action ?? '');
      const update: ActionProgressUpdate = {
        stage: event.stage,
        ...(event.message === undefined ? {} : { message: event.message }),
        ...(event.done === undefined ? {} : { done: event.done }),
        ...(event.total === undefined ? {} : { total: event.total }),
      };
      const next: TrackedAction = {
        ...existing,
        name: event.action !== undefined && event.action !== '' ? event.action : existing.name,
        progress: [...existing.progress, update],
        state: preferState(existing.state, 'running'),
      };
      return { actions: upsertAction(state.actions, next) };
    }
    case 'action.version': {
      const existing =
        actionById(state, event.actionId) ?? placeholderAction(event.actionId, event.action ?? '');
      const next: TrackedAction = {
        ...existing,
        name: event.action !== undefined && event.action !== '' ? event.action : existing.name,
        versions: mergeVersions(existing.versions, [event.version]),
      };
      return { actions: upsertAction(state.actions, next) };
    }
  }
}

/**
 * Marks one version as undone on its action card, keeping the order and
 * ignoring a repeat.
 *
 * @param state - Current tracker state.
 * @param actionId - Action that wrote the version.
 * @param versionId - Version the person undid.
 * @returns The next tracker state.
 */
export function markActionVersionUndone(
  state: ActionTrackerState,
  actionId: string,
  versionId: string,
): ActionTrackerState {
  const existing = actionById(state, actionId);
  if (existing === undefined || existing.undoneVersionIds.includes(versionId)) {
    return state;
  }
  const next: TrackedAction = {
    ...existing,
    undoneVersionIds: [...existing.undoneVersionIds, versionId],
  };
  return { actions: upsertAction(state.actions, next) };
}
