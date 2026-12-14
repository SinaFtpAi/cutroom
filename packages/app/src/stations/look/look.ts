import { clampFrame } from '../../player/rate.js';
import { normalizeTimelineItems } from '../../timeline/timeline.js';
import type { TimelineItem } from '../../timeline/types.js';
import type { GradeView, LookStill } from './types.js';

/**
 * The pure look rules (task P10.08, split b): stills derived at
 * every shot start, stills normalized into the timeline, and the
 * before or after image a still shows for the grade toggle. The
 * React station (`./LookStation.tsx`) renders these above the
 * P10.04 player; the station frame (P10.03) owns holds, notes and
 * approval around it.
 */

/**
 * The stills at every cut of a shot list: one still per shot start,
 * including frame zero, ordered by frame. Shots normalize first, so
 * a stale list cannot put a still outside the edit; two shots
 * starting on the same frame keep only the first still.
 *
 * @param shots - The draft's shots.
 * @param totalFrames - Frames in the timeline.
 * @returns The stills in frame order.
 */
export function stillsAtCuts(shots: readonly TimelineItem[], totalFrames: number): LookStill[] {
  const stills: LookStill[] = [];
  const seenFrames = new Set<number>();
  for (const shot of normalizeTimelineItems(shots, totalFrames)) {
    if (seenFrames.has(shot.startFrame)) {
      continue;
    }
    seenFrames.add(shot.startFrame);
    stills.push({ id: `still-${shot.id}`, frame: shot.startFrame });
  }
  return stills;
}

/**
 * Normalizes stills into one timeline: frames truncate and clamp
 * to the last frame, a timeline with no frames yields no stills,
 * the rest sort by frame (then id), and duplicate frames keep the
 * first still only, so the strip never shows the same moment twice.
 *
 * @param stills - The candidate stills.
 * @param totalFrames - Frames in the timeline.
 * @returns The normalized stills in frame order.
 */
export function normalizeStills(stills: readonly LookStill[], totalFrames: number): LookStill[] {
  const total = Number.isFinite(totalFrames) ? Math.trunc(totalFrames) : 0;
  if (total <= 0) {
    return [];
  }
  const normalized: LookStill[] = [];
  const seenFrames = new Set<number>();
  for (const still of stills) {
    if (!Number.isFinite(still.frame)) {
      continue;
    }
    const frame = clampFrame(still.frame, total);
    if (seenFrames.has(frame)) {
      continue;
    }
    seenFrames.add(frame);
    normalized.push({
      id: still.id,
      frame,
      ...(still.label === undefined || still.label === '' ? {} : { label: still.label }),
      ...(still.beforeSrc === undefined ? {} : { beforeSrc: still.beforeSrc }),
      ...(still.afterSrc === undefined ? {} : { afterSrc: still.afterSrc }),
    });
  }
  normalized.sort(
    (first, second) =>
      first.frame - second.frame || (first.id < second.id ? -1 : first.id > second.id ? 1 : 0),
  );
  return normalized;
}

/**
 * The image a still shows for one grade view: the matching side
 * when the draft carries it, else the other side (a draft with only
 * graded stills still previews before grade), else undefined when
 * the still carries no image at all.
 *
 * @param still - The still to show.
 * @param view - Before or after the grade.
 * @returns The image source, or undefined when there is none.
 */
export function stillImageSrc(still: LookStill, view: GradeView): string | undefined {
  return view === 'before'
    ? (still.beforeSrc ?? still.afterSrc)
    : (still.afterSrc ?? still.beforeSrc);
}
