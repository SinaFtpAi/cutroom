import { normalizeTimelineItems } from '../../timeline/timeline.js';
import type { TimelineItem } from '../../timeline/types.js';
import type { StationDirectChange } from './api.js';
import type { CutPoint } from './types.js';

/**
 * The pure rough-cut rules (task P10.08, split a): cut points
 * derived from shot starts, a nudge clamped between the
 * neighbouring cuts so no shot can invert or vanish, the shot list
 * after a nudge, and the frozen `cut-nudge` direct change a nudge
 * sends. The React station (`./RoughCutStation.tsx`) renders this
 * state above the P10.04 player and timeline; the station frame
 * (P10.03) owns holds, notes and approval around it.
 */

/**
 * The cut points of a shot list: every shot start after frame zero,
 * in timeline order. Shots are normalized first, so a stale caller
 * list with fractions or out-of-range spans cannot put a cut
 * outside the edit.
 *
 * @param shots - The candidate shots.
 * @param totalFrames - Frames in the timeline.
 * @returns The cut points, earliest first.
 */
export function cutsFromShots(shots: readonly TimelineItem[], totalFrames: number): CutPoint[] {
  return normalizeTimelineItems(shots, totalFrames)
    .filter((shot) => shot.startFrame > 0)
    .map((shot) => ({ id: shot.id, frame: shot.startFrame }));
}

/**
 * Clamps a nudged cut frame between the neighbouring cuts: the
 * previous cut (or the timeline start) plus one frame is the
 * earliest a cut may sit, and the next cut (or the timeline end)
 * minus one frame is the latest, so both adjacent shots keep at
 * least one frame. Fractions truncate (frames are integers, C3);
 * when the neighbours leave no room at all, the frame only clamps
 * into the timeline itself. A timeline with no frames reads 0.
 *
 * @param frame - The requested cut frame.
 * @param previousFrame - The cut before this one, or 0 at the start.
 * @param nextFrame - The cut after this one, or totalFrames at the end.
 * @param totalFrames - Frames in the timeline.
 * @returns The clamped cut frame.
 */
export function clampNudgeFrame(
  frame: number,
  previousFrame: number,
  nextFrame: number,
  totalFrames: number,
): number {
  const total = Number.isFinite(totalFrames) ? Math.trunc(totalFrames) : 0;
  if (total <= 0 || !Number.isFinite(frame)) {
    return 0;
  }
  const truncOr = (value: number, fallback: number): number =>
    Number.isFinite(value) ? Math.trunc(value) : fallback;
  const low = Math.max(1, truncOr(previousFrame, 0) + 1);
  const high = Math.min(total - 1, truncOr(nextFrame, total) - 1);
  const requested = Math.trunc(frame);
  if (high < low) {
    return Math.min(Math.max(requested, 1), Math.max(1, total - 1));
  }
  return Math.min(Math.max(requested, low), high);
}

/**
 * The shots after the cut named by its starting shot id moves to
 * `newFrame`: the shot starting there takes the new start and the
 * shot before it takes the new end, so the strip stays a partition
 * of the timeline. Other shots keep their exact frames (labels and
 * order included); an unknown cut id returns the normalized list
 * unchanged in content.
 *
 * @param shots - The current shots.
 * @param cutId - The starting shot id naming the cut.
 * @param newFrame - The frame the cut moves to.
 * @param totalFrames - Frames in the timeline.
 * @returns The shots after the nudge, in timeline order.
 */
export function applyCutNudge(
  shots: readonly TimelineItem[],
  cutId: string,
  newFrame: number,
  totalFrames?: number,
): TimelineItem[] {
  // Without an explicit length the shots themselves bound the
  // timeline at their latest end frame.
  const total = totalFrames ?? shots.reduce((latest, shot) => Math.max(latest, shot.endFrame), 0);
  const normalized = normalizeTimelineItems(shots, total);
  const moved: TimelineItem[] = [];
  for (const shot of normalized) {
    moved.push({
      id: shot.id,
      ...(shot.label === undefined ? {} : { label: shot.label }),
      startFrame: shot.id === cutId ? newFrame : shot.startFrame,
      endFrame: shot.endFrame,
    });
  }
  // The previous shot ends where the nudged shot now starts.
  const cutIndex = moved.findIndex((shot) => shot.id === cutId);
  if (cutIndex > 0) {
    const before = moved[cutIndex - 1];
    const atCut = moved[cutIndex];
    if (before !== undefined && atCut !== undefined) {
      before.endFrame = atCut.startFrame;
    }
  }
  return moved;
}

/**
 * Builds the frozen `cut-nudge` direct change for an applied move,
 * or undefined when nothing actually moved (a nudge clamped to the
 * current frame sends nothing, so the server never re-renders an
 * unchanged range).
 *
 * @param cutId - The starting shot id naming the cut.
 * @param appliedFrames - The signed frames the cut actually moved.
 * @returns The direct change, or undefined for a zero move.
 */
export function buildCutNudgeChange(
  cutId: string,
  appliedFrames: number,
): StationDirectChange | undefined {
  if (!Number.isFinite(appliedFrames)) {
    return undefined;
  }
  const frames = Math.trunc(appliedFrames);
  return frames === 0 ? undefined : { kind: 'cut-nudge', cut: cutId, frames };
}
