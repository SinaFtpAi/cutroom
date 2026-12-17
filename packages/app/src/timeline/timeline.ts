import type { Note, NoteInput, NoteTopic } from '@cutwright/schema';

import { parseNoteInput } from '../station/frame.js';
import {
  playerShortcutForKey,
  selectionWithEndAtPlayhead,
  selectionWithStartAtPlayhead,
} from '../player/player.js';
import { clampFrame, normalizeFrameRange } from '../player/rate.js';
import type { FrameSelection } from '../player/types.js';
import { DEFAULT_TIMELINE_VISIBLE_LANES } from './types.js';
import type { NoteMark, TimelineItem, TimelineLaneKind, TimelineVisibleLanes } from './types.js';

export { DEFAULT_TIMELINE_VISIBLE_LANES };

/**
 * The pure timeline rules (task P10.04, splits b and c): lane items
 * normalized into the timeline, percent placement for rendering,
 * pointer positions converted back to frames, note marks derived
 * from stored notes so a note reloads onto the same frames it was
 * written with, and the range note input a selection becomes. The
 * React timeline (`./Timeline.tsx`) renders this state; the player
 * and the station frame own seeking and note submission.
 */

/**
 * Normalizes lane items for one timeline: fractions truncate, both
 * edges clamp into the timeline, empty or invalid spans drop, and
 * the rest sort by start (then end, then id) so lane order never
 * depends on server row order.
 *
 * @param items - The candidate items.
 * @param totalFrames - Frames in the timeline.
 * @returns The normalized items in timeline order.
 */
export function normalizeTimelineItems(
  items: readonly TimelineItem[],
  totalFrames: number,
): TimelineItem[] {
  const total = Number.isFinite(totalFrames) ? Math.trunc(totalFrames) : 0;
  if (total <= 0) {
    return [];
  }
  const normalized: TimelineItem[] = [];
  for (const item of items) {
    const range = normalizeFrameRange(item.startFrame, item.endFrame, total);
    if (range === undefined) {
      continue;
    }
    normalized.push({
      id: item.id,
      ...(item.label === undefined || item.label === '' ? {} : { label: item.label }),
      startFrame: range.start,
      endFrame: range.end,
    });
  }
  normalized.sort(
    (first, second) =>
      first.startFrame - second.startFrame ||
      first.endFrame - second.endFrame ||
      (first.id < second.id ? -1 : first.id > second.id ? 1 : 0),
  );
  return normalized;
}

/**
 * The percent position of a frame along the timeline track, clamped
 * to 0 to 100; a timeline with no frames reads 0.
 *
 * @param frame - The frame.
 * @param totalFrames - Frames in the timeline.
 * @returns The percent.
 */
export function frameToPercent(frame: number, totalFrames: number): number {
  const total = Number.isFinite(totalFrames) ? Math.trunc(totalFrames) : 0;
  if (total <= 0 || !Number.isFinite(frame)) {
    return 0;
  }
  const clamped = Math.min(Math.max(0, frame), total);
  return (clamped / total) * 100;
}

/**
 * The percent span a frame range occupies on the track, for the
 * `left` and `width` styles of lane items, the selection and note
 * marks.
 *
 * @param range - The frame span.
 * @param totalFrames - Frames in the timeline.
 * @returns The left percent and width percent.
 */
export function spanPercent(
  range: FrameSelection,
  totalFrames: number,
): { left: number; width: number } {
  const left = frameToPercent(range.start, totalFrames);
  const right = frameToPercent(range.end, totalFrames);
  return { left, width: Math.max(0, right - left) };
}

/**
 * Converts a track percent back to a frame, clamped into the
 * timeline. The caller picks the edge rule: `floor` for a range
 * start, `ceil` for a range end.
 *
 * @param percent - The percent along the track.
 * @param totalFrames - Frames in the timeline.
 * @param roundMode - How a fractional frame rounds.
 * @returns The frame, between 0 and totalFrames inclusive.
 */
export function percentToFrame(
  percent: number,
  totalFrames: number,
  roundMode: 'floor' | 'ceil',
): number {
  const total = Number.isFinite(totalFrames) ? Math.trunc(totalFrames) : 0;
  if (total <= 0 || !Number.isFinite(percent)) {
    return 0;
  }
  const clampedPercent = Math.min(Math.max(0, percent), 100);
  const position = (clampedPercent / 100) * total;
  const frame = roundMode === 'floor' ? Math.floor(position) : Math.ceil(position);
  return Math.min(Math.max(0, frame), total);
}

/**
 * The frame under a pointer x position on the track.
 *
 * @param clientX - Pointer x in client coordinates.
 * @param rectLeft - Track left edge in client coordinates.
 * @param rectWidth - Track width in pixels.
 * @param totalFrames - Frames in the timeline.
 * @param roundMode - How a fractional frame rounds.
 * @returns The frame, clamped into the timeline.
 */
export function frameAtPointer(
  clientX: number,
  rectLeft: number,
  rectWidth: number,
  totalFrames: number,
  roundMode: 'floor' | 'ceil',
): number {
  if (!Number.isFinite(rectWidth) || rectWidth <= 0) {
    return 0;
  }
  const percent = ((clientX - rectLeft) / rectWidth) * 100;
  return percentToFrame(percent, totalFrames, roundMode);
}

/**
 * Builds the selection a pointer drag covers, from the float frame
 * positions where the press started and ended (a percent of the
 * track times the frame count). The low edge floors and the high
 * edge ceils so the selection covers every frame the drag touched,
 * in either direction, and a press-and-release in place still
 * selects its one frame.
 *
 * @param anchorPosition - Float frame position of the press.
 * @param currentPosition - Float frame position of the release.
 * @param totalFrames - Frames in the timeline.
 * @returns The selection, or undefined on an empty timeline.
 */
export function dragSelection(
  anchorPosition: number,
  currentPosition: number,
  totalFrames: number,
): FrameSelection | undefined {
  const total = Number.isFinite(totalFrames) ? Math.trunc(totalFrames) : 0;
  if (total <= 0 || !Number.isFinite(anchorPosition) || !Number.isFinite(currentPosition)) {
    return undefined;
  }
  const low = Math.min(anchorPosition, currentPosition);
  const high = Math.max(anchorPosition, currentPosition);
  let selection = normalizeFrameRange(Math.floor(low), Math.ceil(high), total);
  if (selection === undefined) {
    // A drag collapsed onto the very end edge still selects its frame.
    const lastFrame = clampFrame(Math.floor(low), total);
    selection = normalizeFrameRange(lastFrame, lastFrame + 1, total);
  }
  return selection;
}

/**
 * Derives the notes lane marks from stored notes: a range note
 * keeps its stored frames exactly (the reload guarantee), a frame
 * note marks its one frame, and station, caption and take notes
 * carry no timeline position so they never appear here. Marks sort
 * by start frame, then note id, and clamped-empty spans drop.
 *
 * @param notes - The stored notes.
 * @param totalFrames - Frames in the timeline.
 * @returns The marks in timeline order.
 */
export function noteMarksForTimeline(notes: readonly Note[], totalFrames: number): NoteMark[] {
  const marks: NoteMark[] = [];
  for (const note of notes) {
    let range: FrameSelection | undefined;
    if (note.scope === 'range' && note.startFrame !== undefined && note.endFrame !== undefined) {
      range = normalizeFrameRange(note.startFrame, note.endFrame, totalFrames);
    } else if (note.scope === 'frame' && note.startFrame !== undefined) {
      range = normalizeFrameRange(note.startFrame, note.startFrame + 1, totalFrames);
    }
    if (range === undefined) {
      continue;
    }
    marks.push({
      noteId: note.id,
      startFrame: range.start,
      endFrame: range.end,
      resolved: note.resolvedByVersionId !== null,
      text: note.text,
    });
  }
  marks.sort(
    (first, second) =>
      first.startFrame - second.startFrame ||
      first.endFrame - second.endFrame ||
      (first.noteId < second.noteId ? -1 : first.noteId > second.noteId ? 1 : 0),
  );
  return marks;
}

/**
 * One keyboard event as the timeline sees it (design spec section
 * 12: I sets the range start and O sets the range end at the
 * playhead while the timeline is focused).
 */
export interface TimelineKeyInput {
  key: string;
  altKey?: boolean | undefined;
  ctrlKey?: boolean | undefined;
  metaKey?: boolean | undefined;
  /** True while the key is held down and auto-repeating. */
  repeat?: boolean | undefined;
  targetIsField?: boolean | undefined;
}

/**
 * What the timeline key handler decides: handled with the next
 * selection, or not a timeline shortcut.
 */
export type TimelineKeyResult =
  { handled: true; selection: FrameSelection | undefined } | { handled: false };

/**
 * The selection after I or O at the playhead. The key map and the
 * set-in and set-out rules are the player's own
 * ({@link playerShortcutForKey}, {@link selectionWithStartAtPlayhead},
 * {@link selectionWithEndAtPlayhead}), so the timeline and the player
 * surfaces cannot drift apart: a held key repeats into nothing, a
 * field keeps the key, and an empty timeline clears the selection
 * instead of keeping a stale one.
 *
 * @param input - The keyboard event fields.
 * @param context - The playhead, length and current selection.
 * @returns Handled with the next selection, or not handled.
 */
export function timelineSelectionForKey(
  input: TimelineKeyInput,
  context: {
    currentFrame: number;
    totalFrames: number;
    selection?: FrameSelection | undefined;
  },
): TimelineKeyResult {
  const shortcut = playerShortcutForKey({
    key: input.key,
    altKey: input.altKey,
    ctrlKey: input.ctrlKey,
    metaKey: input.metaKey,
    repeat: input.repeat,
    targetIsField: input.targetIsField,
  });
  if (shortcut !== 'setIn' && shortcut !== 'setOut') {
    return { handled: false };
  }
  // The player state stores a truncated length (createPlayerState);
  // the playhead is clamped into it like every other surface does.
  const totalFrames = Number.isFinite(context.totalFrames) ? Math.trunc(context.totalFrames) : 0;
  const playhead = {
    currentFrame: clampFrame(context.currentFrame, totalFrames),
    totalFrames,
    selection: context.selection,
  };
  const selection =
    shortcut === 'setIn'
      ? selectionWithStartAtPlayhead(playhead)
      : selectionWithEndAtPlayhead(playhead);
  return { handled: true, selection };
}

/**
 * Flips one lane's visibility, leaving every other lane untouched.
 *
 * @param visible - The current visibility record.
 * @param lane - The lane to flip.
 * @returns The next record.
 */
export function toggleTimelineLane(
  visible: TimelineVisibleLanes,
  lane: TimelineLaneKind,
): TimelineVisibleLanes {
  return { ...visible, [lane]: !visible[lane] };
}

/**
 * Builds the range note a selection becomes, validated through the
 * same frozen note schema the station frame uses
 * (`parseNoteInput`), so the timeline and the server agree on what
 * a range note needs. Blank text, a missing selection and an empty
 * range all refuse.
 *
 * @param selection - The selected frames, if any.
 * @param topic - The optional topic.
 * @param text - The note text in Persian or English.
 * @returns The note input, or undefined when it is not valid.
 */
export function buildRangeNoteInput(
  selection: FrameSelection | undefined,
  topic: NoteTopic | undefined,
  text: string,
): NoteInput | undefined {
  if (selection === undefined) {
    return undefined;
  }
  const candidate: NoteInput = {
    scope: 'range',
    startFrame: selection.start,
    endFrame: selection.end,
    ...(topic === undefined ? {} : { topic }),
    text: text.trim(),
  };
  const parsed = parseNoteInput(candidate);
  return parsed.ok ? parsed.value : undefined;
}
