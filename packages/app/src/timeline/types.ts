import type { FrameSelection } from '../player/types.js';

/**
 * App-side shapes for the timeline (task P10.04, split b). Lanes
 * carry segments, shots, captions and cues as frame spans at the
 * edit rate; notes arrive as stored `@cutwright/schema` notes and are
 * reduced to marks here. The app may import only `@cutwright/schema`,
 * so timeline spans are plain frame numbers, parsed and clamped at
 * the boundary in `./timeline.js`.
 */

/**
 * The timeline lanes in display order: the edit structure first
 * (segments, shots), then the caption and cue overlays, then the
 * people's note marks.
 */
export const TIMELINE_LANE_KINDS = ['segments', 'shots', 'captions', 'cues', 'notes'] as const;

/**
 * One timeline lane kind.
 */
export type TimelineLaneKind = (typeof TIMELINE_LANE_KINDS)[number];

/**
 * One item on a lane: a segment, a shot, a caption chunk or a cue,
 * as an end-exclusive frame span with an optional spoken label.
 */
export interface TimelineItem {
  id: string;
  label?: string | undefined;
  startFrame: number;
  endFrame: number;
}

/**
 * The lane data the timeline renders, before the notes lane (which
 * derives from stored notes).
 */
export interface TimelineLanesData {
  segments?: readonly TimelineItem[] | undefined;
  shots?: readonly TimelineItem[] | undefined;
  captions?: readonly TimelineItem[] | undefined;
  cues?: readonly TimelineItem[] | undefined;
}

/**
 * Which lanes are shown, by kind. Toggling a lane hides its row
 * without touching the data, so a hidden layer comes back intact.
 */
export type TimelineVisibleLanes = Record<TimelineLaneKind, boolean>;

/**
 * Every lane visible, the default the timeline starts from.
 */
export const DEFAULT_TIMELINE_VISIBLE_LANES: TimelineVisibleLanes = {
  segments: true,
  shots: true,
  captions: true,
  cues: true,
  notes: true,
};

/**
 * One note placed on the notes lane: a range note keeps its stored
 * frames, a frame note occupies its single frame, and resolved
 * notes stay visible (dimmed by the renderer) so nobody mistakes a
 * silent lane for an empty one.
 */
export interface NoteMark {
  noteId: string;
  startFrame: number;
  endFrame: number;
  resolved: boolean;
  text: string;
}

/**
 * Re-exported so timeline callers name a selection once, matching
 * the player's own type.
 */
export type { FrameSelection };
