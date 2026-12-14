import { normalizeTimelineItems } from '../../timeline/timeline.js';
import type { StationFrameRange } from '../../station/types.js';
import type { StationDirectChange } from '../rough-cut/api.js';
import type { CueDraft, CueView, LaneMixState, SoundLaneKind } from './types.js';

/**
 * The pure graphics and sound rules (task P10.08, split c): cues
 * normalized into the timeline, the cues a revised draft changed,
 * the frozen `cue-toggle` direct change, and the music and SFX
 * mute and solo preview mix. The React station
 * (`./GraphicsSoundStation.tsx`) renders this state above the
 * P10.04 player and timeline; the station frame (P10.03) owns
 * holds, notes and approval around it.
 */

/**
 * Normalizes cues for one timeline by the timeline rule (clamp,
 * drop empty spans, sort by start), keeping each cue's shown flag
 * and defaulting a missing flag to shown, because a cue the draft
 * carries without a flag is on the picture.
 *
 * @param cues - The candidate cues.
 * @param totalFrames - Frames in the timeline.
 * @returns The normalized cues in timeline order.
 */
export function normalizeCues(cues: readonly CueDraft[], totalFrames: number): CueView[] {
  const items = normalizeTimelineItems(cues, totalFrames);
  const enabledById = new Map<string, boolean>();
  for (const cue of cues) {
    enabledById.set(cue.id, cue.enabled !== false);
  }
  return items.map((item) => ({
    id: item.id,
    ...(item.label === undefined ? {} : { label: item.label }),
    startFrame: item.startFrame,
    endFrame: item.endFrame,
    enabled: enabledById.get(item.id) ?? true,
  }));
}

/**
 * Builds the frozen `cue-toggle` direct change for one cue.
 *
 * @param cueId - The cue to show or hide.
 * @param enabled - Whether the cue ends up shown.
 * @returns The direct change.
 */
export function buildCueToggleChange(cueId: string, enabled: boolean): StationDirectChange {
  return { kind: 'cue-toggle', cue: cueId, enabled };
}

/**
 * The cues overlapping any changed range, end-exclusive on both
 * sides: a cue ending exactly where a range starts is not in it.
 * These are the cues the station marks changed after a revision,
 * so the approver sees the revised draft at the range they asked
 * about. Invalid ranges (end at or before start) match nothing.
 *
 * @param cues - The draft's cues, in any order.
 * @param ranges - The changed ranges of the revised draft.
 * @returns The overlapping cues, in input order.
 */
export function cuesInRanges(
  cues: readonly CueView[],
  ranges: readonly StationFrameRange[],
): CueView[] {
  const valid = ranges.filter(
    (range) =>
      Number.isFinite(range.start) && Number.isFinite(range.end) && range.end > range.start,
  );
  if (valid.length === 0) {
    return [];
  }
  return cues.filter((cue) =>
    valid.some((range) => cue.startFrame < range.end && range.start < cue.endFrame),
  );
}

/**
 * Whether one sound lane is audible in the preview mix: when any
 * lane is soloed, only soloed lanes sound (solo wins over mute, so
 * a soloed lane sounds even while muted); with no solo, a lane
 * sounds unless it is muted.
 *
 * @param lane - The sound lane to test.
 * @param mix - The current mute and solo state.
 * @returns True when the lane can be heard.
 */
export function laneAudible(lane: SoundLaneKind, mix: LaneMixState): boolean {
  if (mix.solo.music || mix.solo.sfx) {
    return mix.solo[lane];
  }
  return !mix.muted[lane];
}

/**
 * Flips one lane's mute flag, leaving solo untouched and the given
 * mix unmodified.
 *
 * @param mix - The current mix.
 * @param lane - The sound lane to mute or unmute.
 * @returns The next mix.
 */
export function toggleLaneMute(mix: LaneMixState, lane: SoundLaneKind): LaneMixState {
  return { ...mix, muted: { ...mix.muted, [lane]: !mix.muted[lane] } };
}

/**
 * Flips one lane's solo flag, leaving mute untouched and the given
 * mix unmodified. Soloing a lane while another is soloed keeps
 * both soloed; soloing off the last soloed lane returns to the
 * plain mute rule.
 *
 * @param mix - The current mix.
 * @param lane - The sound lane to solo or unsolo.
 * @returns The next mix.
 */
export function toggleLaneSolo(mix: LaneMixState, lane: SoundLaneKind): LaneMixState {
  return { ...mix, solo: { ...mix.solo, [lane]: !mix.solo[lane] } };
}
