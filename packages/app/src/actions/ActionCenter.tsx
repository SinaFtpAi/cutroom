import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
} from 'react';
import type { ReactNode } from 'react';

import type {
  ActionApi,
  CommandPageContext,
  CommandProposal,
  DispatchActionOptions,
} from './api.js';
import { parseActionStreamEvent, parseActionStreamText } from './stream.js';
import type { ActionStreamEventView } from './stream.js';
import {
  applyActionConfirmation,
  applyActionStreamEvent,
  createActionTrackerState,
  markActionVersionUndone,
  trackDispatchedAction,
} from './store.js';
import type { ActionTrackerState, TrackedAction } from './store.js';
import type { ActionSubmission } from './types.js';

/**
 * Action center (task P12.09): one provider keeps every dispatched
 * action and every live action stream event for the command box and
 * agent buttons, so plan, progress, result and undo stay in step
 * without each card opening its own stream.
 */

/** What the components call on the action center. */
export interface ActionCenterValue {
  /** Every tracked action in dispatch order. */
  actions: readonly TrackedAction[];
  /** Sends command-box text and page context to `POST /api/command`. */
  propose(text: string, context: CommandPageContext): Promise<CommandProposal[]>;
  /** Dispatches one registry action and tracks its card. */
  runAction(
    name: string,
    input: Record<string, unknown>,
    options?: DispatchActionOptions,
  ): Promise<ActionSubmission>;
  /** Confirms one proposed action and applies its reply to the tracker. */
  confirmAction(pendingActionId: string): Promise<ActionSubmission>;
  /** Runs `undo-version` for one version and marks it undone on its card. */
  undoVersion(actionId: string, versionId: string): Promise<ActionSubmission>;
}

const ActionCenterContext = createContext<ActionCenterValue | undefined>(undefined);

/** Reducer actions of the tracker. */
type CenterReducerAction =
  | { type: 'dispatched'; submission: ActionSubmission }
  | {
      type: 'confirmed';
      pendingActionId: string;
      submission: ActionSubmission;
    }
  | { type: 'streamEvent'; event: ActionStreamEventView }
  | { type: 'versionUndone'; actionId: string; versionId: string };

/**
 * Applies one center action to the tracker state.
 *
 * @param state - Current tracker state.
 * @param action - Action to apply.
 * @returns The next tracker state.
 */
function centerReducer(state: ActionTrackerState, action: CenterReducerAction): ActionTrackerState {
  switch (action.type) {
    case 'dispatched':
      return trackDispatchedAction(state, action.submission);
    case 'confirmed':
      return applyActionConfirmation(state, action.pendingActionId, action.submission);
    case 'streamEvent':
      return applyActionStreamEvent(state, action.event);
    case 'versionUndone':
      return markActionVersionUndone(state, action.actionId, action.versionId);
  }
}

/**
 * Parses one stream payload prop, raw text or decoded JSON.
 *
 * @param value - Stream payload.
 * @returns The typed event, or undefined when it is not an action event.
 */
function toStreamEvent(value: unknown): ActionStreamEventView | undefined {
  return typeof value === 'string' ? parseActionStreamText(value) : parseActionStreamEvent(value);
}

/**
 * Builds the initial tracker state and applies stream payloads the
 * caller already collected before this provider mounted.
 *
 * @param props - Provider props.
 * @returns The initial tracker state.
 */
function initialCenterState(props: ActionCenterProviderProps): ActionTrackerState {
  let state = createActionTrackerState();
  for (const value of props.streamEvents ?? []) {
    const event = toStreamEvent(value);
    if (event !== undefined) {
      state = applyActionStreamEvent(state, event);
    }
  }
  return state;
}

/**
 * Props of {@link ActionCenterProvider}.
 */
export interface ActionCenterProviderProps {
  /** The command and action API client. */
  api: ActionApi;
  /** Action stream payloads from the shell's one event stream. */
  streamEvents?: readonly unknown[] | undefined;
  /** The page content that reads the center. */
  children?: ReactNode | undefined;
}

/**
 * Provides the action tracker to the command box and agent buttons.
 *
 * @param props - API client, stream payloads and children.
 * @returns The provider element.
 */
export function ActionCenterProvider(props: ActionCenterProviderProps) {
  const { api } = props;
  const [state, dispatch] = useReducer(centerReducer, props, initialCenterState);
  const appliedStreamCountRef = useRef((props.streamEvents ?? []).length);

  // Apply stream payloads the shell appends after the first paint.
  const streamEvents = props.streamEvents ?? [];
  useEffect(() => {
    const fromIndex = appliedStreamCountRef.current;
    for (let index = fromIndex; index < streamEvents.length; index += 1) {
      const event = toStreamEvent(streamEvents[index]);
      if (event !== undefined) {
        dispatch({ type: 'streamEvent', event });
      }
    }
    appliedStreamCountRef.current = streamEvents.length;
  }, [streamEvents]);

  /**
   * Sends command text with the page context and returns the proposals.
   *
   * @param text - Command text as typed.
   * @param context - Current page context.
   * @returns Proposed actions in server order.
   */
  const propose = useCallback(
    (text: string, context: CommandPageContext): Promise<CommandProposal[]> =>
      api.proposeCommand(text, context),
    [api],
  );

  /**
   * Dispatches one action and tracks the returned card.
   *
   * @param name - Registry action name.
   * @param input - Validated action input.
   * @param options - Confirmation flag for destructive or publish actions.
   * @returns The normalised dispatch submission.
   */
  const runAction = useCallback(
    async (
      name: string,
      input: Record<string, unknown>,
      options?: DispatchActionOptions,
    ): Promise<ActionSubmission> => {
      const submission = await api.dispatchAction(name, input, options);
      dispatch({ type: 'dispatched', submission });
      return submission;
    },
    [api],
  );

  /**
   * Confirms one proposed action through the server action and folds
   * its reply into the tracker.
   *
   * @param pendingActionId - Proposed action row id waiting for confirmation.
   * @returns The confirmation reply.
   */
  const confirmAction = useCallback(
    async (pendingActionId: string): Promise<ActionSubmission> => {
      const submission = await api.confirmAction(pendingActionId);
      dispatch({ type: 'confirmed', pendingActionId, submission });
      return submission;
    },
    [api],
  );

  /**
   * Runs `undo-version` for one version and marks it undone on its card.
   *
   * @param actionId - Action card that wrote the version.
   * @param versionId - Version to undo.
   * @returns The undo action's dispatch submission.
   */
  const undoVersion = useCallback(
    async (actionId: string, versionId: string): Promise<ActionSubmission> => {
      const submission = await api.dispatchAction('undo-version', { versionId });
      dispatch({ type: 'versionUndone', actionId, versionId });
      return submission;
    },
    [api],
  );

  const value = useMemo<ActionCenterValue>(
    () => ({ actions: state.actions, propose, runAction, confirmAction, undoVersion }),
    [confirmAction, propose, runAction, state.actions, undoVersion],
  );

  return (
    <ActionCenterContext.Provider value={value}>{props.children}</ActionCenterContext.Provider>
  );
}

/**
 * Reads the action center; throws when a component is mounted outside
 * {@link ActionCenterProvider}.
 *
 * @returns The center value.
 */
export function useActionCenter(): ActionCenterValue {
  const value = useContext(ActionCenterContext);
  if (value === undefined) {
    throw new Error('useActionCenter must be used inside ActionCenterProvider.');
  }
  return value;
}
