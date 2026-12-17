import { ScriptFileSchema, normalizeScriptEntries } from '@cutwright/schema';
import type { ScriptLine } from '@cutwright/schema';

import type { KeyValueStorage } from '../../session/session.js';

/**
 * The read sheet's paging rules and offline cache (task P10.05):
 * one line per screen, large type, space or a swipe to advance,
 * phone first. The component in `./ReadSheet.js` is a thin shell
 * over these pure transitions, so paging, direction handling and
 * the cache are unit-tested without a browser.
 *
 * "Works offline once loaded" is this cache: every saved (or
 * locally edited) script is written to browser storage, and the
 * read sheet renders from it when no lines arrive from the server,
 * so a creator who opened the sheet on set can keep reading with
 * the network down. The cache key is versioned because the stored
 * shape follows the script schema; a bumped key reads as empty.
 * The key is also namespaced by edit, so opening one edit can
 * never show another edit's cached lines.
 * Paging clamps at both ends instead of wrapping: a reader who
 * reaches the last line is done, not back at the top.
 */

/**
 * Storage key prefix of the cached read-sheet lines. The full key
 * appends the edit id (see {@link readSheetCacheKey}), so caches
 * stay per edit instead of one global value.
 */
export const READ_SHEET_CACHE_KEY = 'cutwright.script.readSheet.v1';

/**
 * The full cache key for one edit's read-sheet lines. The edit id
 * is URI-encoded so ids containing the separator cannot collide
 * with another edit's key.
 *
 * @param editId - The edit whose cached lines are addressed.
 * @returns The namespaced storage key.
 */
export function readSheetCacheKey(editId: string): string {
  return `${READ_SHEET_CACHE_KEY}:${encodeURIComponent(editId)}`;
}

/**
 * How far a touch must travel, in CSS pixels, to count as a swipe
 * rather than a tap. 40 px sits above accidental brushes and below
 * a deliberate page swipe on a phone screen.
 */
const SWIPE_THRESHOLD_PX = 40;

/**
 * The read sheet's paging state: which line is on screen and how
 * many lines there are.
 */
export interface ReadSheetState {
  /** Zero-based index of the line on screen. */
  index: number;
  /** How many lines the sheet holds (0 when empty). */
  total: number;
}

/**
 * One paging advance: forward to the next line, back to the
 * previous, or no advance.
 */
export type ReadSheetAdvance = 'next' | 'previous';

/**
 * Clamps an index into the sheet's range.
 *
 * @param index - The wanted zero-based index.
 * @param total - How many lines the sheet holds.
 * @returns The clamped index (0 for an empty sheet).
 */
function clampIndex(index: number, total: number): number {
  if (total <= 0) {
    return 0;
  }
  return Math.min(Math.max(index, 0), total - 1);
}

/**
 * Creates the paging state for a sheet of `total` lines, starting
 * at `index` (0 by default), clamped into range.
 *
 * @param total - How many lines the sheet holds.
 * @param index - The starting line index.
 * @returns The initial state.
 */
export function createReadSheetState(total: number, index = 0): ReadSheetState {
  return { index: clampIndex(index, total), total };
}

/**
 * Moves to an explicit line index, clamped into range.
 *
 * @param state - The current paging state.
 * @param index - The wanted zero-based index.
 * @returns The next state.
 */
export function readSheetGoTo(state: ReadSheetState, index: number): ReadSheetState {
  return { index: clampIndex(index, state.total), total: state.total };
}

/**
 * Moves one line forward, stopping at the last line.
 *
 * @param state - The current paging state.
 * @returns The next state.
 */
export function readSheetNext(state: ReadSheetState): ReadSheetState {
  return readSheetGoTo(state, state.index + 1);
}

/**
 * Moves one line back, stopping at the first line.
 *
 * @param state - The current paging state.
 * @returns The next state.
 */
export function readSheetPrevious(state: ReadSheetState): ReadSheetState {
  return readSheetGoTo(state, state.index - 1);
}

/**
 * The paging advance a keyboard key asks for, or undefined when
 * the key is not a paging key. Space always moves forward; the
 * arrow keys follow the reading direction, because in a
 * right-to-left sheet the next line sits to the left.
 *
 * @param key - The `KeyboardEvent.key` value.
 * @param direction - The interface direction (`ltr` or `rtl`).
 * @returns The advance, or undefined.
 */
export function readSheetAdvanceForKey(
  key: string,
  direction: 'ltr' | 'rtl',
): ReadSheetAdvance | undefined {
  if (key === ' ' || key === 'Spacebar') {
    return 'next';
  }
  if (key === 'ArrowRight') {
    return direction === 'rtl' ? 'previous' : 'next';
  }
  if (key === 'ArrowLeft') {
    return direction === 'rtl' ? 'next' : 'previous';
  }
  return undefined;
}

/**
 * The paging advance a completed swipe asks for, or undefined when
 * the touch moved less than the swipe threshold. In a left-to-right
 * sheet swiping left (the finger travels toward the next page)
 * moves forward; in a right-to-left sheet the reading direction,
 * and therefore the swipe, reverses.
 *
 * @param startX - Client X where the touch began.
 * @param endX - Client X where the touch ended.
 * @param direction - The interface direction (`ltr` or `rtl`).
 * @returns The advance, or undefined.
 */
export function readSheetAdvanceForSwipe(
  startX: number,
  endX: number,
  direction: 'ltr' | 'rtl',
): ReadSheetAdvance | undefined {
  const travel = endX - startX;
  if (Math.abs(travel) < SWIPE_THRESHOLD_PX) {
    return undefined;
  }
  const forward = travel < 0;
  if (direction === 'rtl') {
    return forward ? 'previous' : 'next';
  }
  return forward ? 'next' : 'previous';
}

/**
 * Parses one cached value into script lines at the storage
 * boundary: the JSON must parse and follow the script schema, and
 * plain-string entries receive their positional ids like a script
 * file. Anything else reads as no cache, never as an error, because
 * a stale or corrupt cache must not block reading.
 *
 * @param value - The raw stored string.
 * @returns The cached lines, or undefined when unreadable.
 */
function parseCachedLines(value: string): ScriptLine[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
  const result = ScriptFileSchema.safeParse(parsed);
  if (!result.success) {
    return undefined;
  }
  return normalizeScriptEntries(result.data);
}

/**
 * Writes one edit's script lines to its read-sheet cache, so the
 * sheet keeps working offline once loaded. An empty script clears
 * that edit's cache instead of storing a value the schema would
 * refuse; other edits' caches are untouched.
 *
 * @param storage - Browser or in-memory storage.
 * @param editId - The edit whose lines are cached.
 * @param lines - The lines to cache.
 */
export function saveReadSheetLines(
  storage: KeyValueStorage,
  editId: string,
  lines: readonly ScriptLine[],
): void {
  const key = readSheetCacheKey(editId);
  if (lines.length === 0) {
    storage.removeItem(key);
    return;
  }
  storage.setItem(key, JSON.stringify(lines));
}

/**
 * Reads one edit's cached read-sheet lines, or undefined when that
 * edit's cache is empty, corrupt or from an older shape. Another
 * edit's cache is never returned.
 *
 * @param storage - Browser or in-memory storage.
 * @param editId - The edit whose cached lines are read.
 * @returns The cached lines, if any.
 */
export function loadReadSheetLines(
  storage: KeyValueStorage,
  editId: string,
): ScriptLine[] | undefined {
  const value = storage.getItem(readSheetCacheKey(editId));
  if (value === null) {
    return undefined;
  }
  return parseCachedLines(value);
}
