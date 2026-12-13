/**
 * Stable name of the `@cutroom/takes` package.
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutroom/takes' as const;

export { PICKS_FEEDBACK_STATION, recordPicksChange, recordPicksNote } from './picks-note.js';
export type { PicksChangeInput, PicksFeedbackOptions, PicksNoteInput } from './picks-note.js';
