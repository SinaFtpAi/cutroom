import type { NoteInput } from '@cutwright/schema';

import { ApiError } from '../api/client.js';
import type { ApproveResult, StationApi } from './api.js';
import { buildStationScopeNoteInput, validateRedoReason } from './frame.js';
import type { StationFrameAction } from './frame.js';

/**
 * Async station actions (task P10.03): one helper per frame control,
 * each calling the station API and dispatching the outcome into the
 * frame reducer. A refused call dispatches its findings (the frame
 * shows code, message and hint, never a stack) and returns false, so
 * the component never needs its own try/catch. A non-API error still
 * propagates: it is a programming error, not a server refusal.
 */

/**
 * The dispatch the frame reducer accepts.
 */
export type StationActionDispatch = (action: StationFrameAction) => void;

/**
 * Dispatches the findings of a refused call.
 *
 * @param caught - The caught failure.
 * @param dispatch - The frame dispatch.
 * @returns True when the failure was an {@link ApiError} and has been
 * shown; false when the caller must handle the failure itself.
 */
function dispatchApiFailure(caught: unknown, dispatch: StationActionDispatch): boolean {
  if (caught instanceof ApiError) {
    dispatch({ type: 'actionFailed', findings: caught.findings });
    return true;
  }
  return false;
}

/**
 * Takes (or, after expiry, takes over) the station hold.
 *
 * @param api - The station API.
 * @param stationId - The station to hold.
 * @param dispatch - The frame dispatch.
 * @returns True on success.
 */
export async function takeStationHold(
  api: StationApi,
  stationId: string,
  dispatch: StationActionDispatch,
): Promise<boolean> {
  try {
    const hold = await api.hold(stationId);
    dispatch({ type: 'holdAcquired', hold });
    dispatch({ type: 'actionSucceeded' });
    return true;
  } catch (caught) {
    if (dispatchApiFailure(caught, dispatch)) {
      return false;
    }
    throw caught;
  }
}

/**
 * Releases the viewer's station hold.
 *
 * @param api - The station API.
 * @param stationId - The station to release.
 * @param userId - The viewer's user id, for the released notice.
 * @param dispatch - The frame dispatch.
 * @returns True on success.
 */
export async function releaseStationHold(
  api: StationApi,
  stationId: string,
  userId: string,
  dispatch: StationActionDispatch,
): Promise<boolean> {
  try {
    await api.release(stationId);
    dispatch({ type: 'holdReleased', stationId, userId });
    dispatch({ type: 'actionSucceeded' });
    return true;
  } catch (caught) {
    if (dispatchApiFailure(caught, dispatch)) {
      return false;
    }
    throw caught;
  }
}

/**
 * Approves the station in one call (no confirmation here; the
 * component handles the final-station confirmation before calling).
 *
 * @param api - The station API.
 * @param stationId - The station to approve.
 * @param dispatch - The frame dispatch.
 * @returns The approve result (its next station, when the server
 * named one), or undefined when the call was refused.
 */
export async function approveStation(
  api: StationApi,
  stationId: string,
  dispatch: StationActionDispatch,
): Promise<ApproveResult | undefined> {
  try {
    const result = await api.approve(stationId);
    dispatch({
      type: 'approveSucceeded',
      ...(result.state === undefined ? {} : { stationState: result.state }),
    });
    return result;
  } catch (caught) {
    if (dispatchApiFailure(caught, dispatch)) {
      return undefined;
    }
    throw caught;
  }
}

/**
 * Requests changes, first adding the note that carries the request
 * when one is given (factory section 3.1: request changes with one
 * or more notes). A refused note stops the request, so the station
 * never moves to changes-requested without its reason on record.
 *
 * @param api - The station API.
 * @param stationId - The station to request changes on.
 * @param dispatch - The frame dispatch.
 * @param noteInput - The note to add first, if any.
 * @returns True on success.
 */
export async function requestStationChanges(
  api: StationApi,
  stationId: string,
  dispatch: StationActionDispatch,
  noteInput?: NoteInput,
): Promise<boolean> {
  try {
    if (noteInput !== undefined) {
      const note = await api.addNote(stationId, noteInput);
      dispatch({ type: 'noteAdded', note });
    }
    await api.requestChanges(stationId, noteInput?.text);
    dispatch({ type: 'changesRequestedSucceeded' });
    return true;
  } catch (caught) {
    if (dispatchApiFailure(caught, dispatch)) {
      return false;
    }
    throw caught;
  }
}

/**
 * Redoes the station with its one-line reason. An empty or two-line
 * reason refuses locally without calling the API.
 *
 * @param api - The station API.
 * @param stationId - The station to redo.
 * @param reason - The reason as typed.
 * @param dispatch - The frame dispatch.
 * @returns True on success.
 */
export async function redoStation(
  api: StationApi,
  stationId: string,
  reason: string,
  dispatch: StationActionDispatch,
): Promise<boolean> {
  const validated = validateRedoReason(reason);
  if (!validated.ok) {
    return false;
  }
  try {
    await api.redo(stationId, validated.reason);
    dispatch({ type: 'redoSucceeded' });
    return true;
  } catch (caught) {
    if (dispatchApiFailure(caught, dispatch)) {
      return false;
    }
    throw caught;
  }
}

/**
 * Adds one note to the station.
 *
 * @param api - The station API.
 * @param stationId - The station to note.
 * @param input - The note fields.
 * @param dispatch - The frame dispatch.
 * @returns True on success.
 */
export async function addStationNote(
  api: StationApi,
  stationId: string,
  input: NoteInput,
  dispatch: StationActionDispatch,
): Promise<boolean> {
  try {
    const note = await api.addNote(stationId, input);
    dispatch({ type: 'noteAdded', note });
    return true;
  } catch (caught) {
    if (dispatchApiFailure(caught, dispatch)) {
      return false;
    }
    throw caught;
  }
}

/**
 * Builds the whole-station note the rail form sends from its text;
 * re-exported here so the component imports every action input from
 * its actions module.
 *
 * @param text - The note text.
 * @returns The note input, or undefined for blank text.
 */
export function stationNoteInputFromText(text: string): NoteInput | undefined {
  if (text.trim() === '') {
    return undefined;
  }
  return buildStationScopeNoteInput(text);
}
