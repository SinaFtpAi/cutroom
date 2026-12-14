/**
 * The timeline module (task P10.04, splits b and c): lane items,
 * layer toggles, note marks and the pointer drag that selects a
 * frame range, plus the range note form that turns the selection
 * into a stored note. Integration re-exports these from the
 * package entry when the station routes are wired.
 */
export { Timeline } from './Timeline.js';
export type { TimelineProps } from './Timeline.js';
export { RangeNoteForm } from './RangeNoteForm.js';
export type { RangeNoteFormProps } from './RangeNoteForm.js';
export {
  buildRangeNoteInput,
  dragSelection,
  frameAtPointer,
  frameToPercent,
  normalizeTimelineItems,
  noteMarksForTimeline,
  percentToFrame,
  spanPercent,
  toggleTimelineLane,
} from './timeline.js';
export {
  findMissingTimelineKeys,
  timelineCatalogues,
  timelineEnglishMessages,
  timelineLaneMessageKey,
  timelinePersianMessages,
  translateTimeline,
} from './messages.js';
export type { TimelineMessageKey } from './messages.js';
export { DEFAULT_TIMELINE_VISIBLE_LANES, TIMELINE_LANE_KINDS } from './types.js';
export type {
  FrameSelection,
  NoteMark,
  TimelineItem,
  TimelineLaneKind,
  TimelineLanesData,
  TimelineVisibleLanes,
} from './types.js';
