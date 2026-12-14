/**
 * Finding codes of the station line (P9.09, `CR-E962x` beside the P9.06
 * media codes in the core registry). HTTP handlers map them to status
 * codes: not-found codes are 404, state and hold conflicts are 409, and
 * everything else is a plain 400 the client can fix from the hint.
 */

/** No station with the given id exists. */
export const STATION_NOT_FOUND_CODE = 'CR-E9620';
/** The event is not allowed in the station's current state. */
export const STATION_TRANSITION_CODE = 'CR-E9621';
/** Another person holds the station, or the caller does not hold it. */
export const STATION_HOLD_CONFLICT_CODE = 'CR-E9622';
/** A second person changed the same direct-change target unconfirmed. */
export const DIRECT_CHANGE_CONFLICT_CODE = 'CR-E9623';
/** No edit with the given id has entered the station line. */
export const EDIT_NOT_FOUND_CODE = 'CR-E9624';
/** A station request is malformed or names a target the spec lacks. */
export const DIRECT_CHANGE_INVALID_CODE = 'CR-E9625';
