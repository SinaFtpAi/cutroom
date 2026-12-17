/**
 * App-side shapes for the graphics and sound station (task P10.08,
 * split c). Cues are the graphic blocks of the draft (title cards,
 * lower-thirds) as frame spans with a shown flag, Translated by
 * the frozen `cue-toggle` direct change; music and SFX ride their
 * own lanes with mute and solo preview state. Ranges are plain
 * frame numbers because the app may import only `@cutwright/schema`
 * among Cutwright packages.
 */

/**
 * One graphic cue as the draft carries it: an end-exclusive frame
 * span and, when the draft names it, whether the cue is shown. A
 * missing flag means shown, so an older draft that never stored the
 * flag still shows its cues.
 */
export interface CueDraft {
  id: string;
  label?: string | undefined;
  startFrame: number;
  endFrame: number;
  /** True when the cue is shown; a missing flag means shown. */
  enabled?: boolean | undefined;
}

/**
 * One graphic cue of the draft after normalization: an end-exclusive
 * frame span and whether the cue is currently shown.
 */
export interface CueView extends CueDraft {
  /** True when the cue is shown in the draft. */
  enabled: boolean;
}

/**
 * One sound lane of the mix: `music` is the bed, `sfx` the effects.
 */
export type SoundLaneKind = 'music' | 'sfx';

/**
 * The sound lanes in display order.
 */
export const SOUND_LANE_KINDS: readonly SoundLaneKind[] = ['music', 'sfx'];

/**
 * One item on a sound lane (a music section or a sound effect) as
 * an end-exclusive frame span.
 */
export interface SoundLaneItem {
  id: string;
  label?: string | undefined;
  startFrame: number;
  endFrame: number;
}

/**
 * Which sound lanes are muted or soloed in the preview mix. This
 * is local listening state, not a direct change: the frozen direct
 * change kinds carry no lane mute (factory section 3.1 names the
 * cue toggle), so muting here never writes to the draft.
 */
export interface LaneMixState {
  muted: Record<SoundLaneKind, boolean>;
  solo: Record<SoundLaneKind, boolean>;
}

/**
 * Every lane audible and unsoloed, the default mix.
 */
export const DEFAULT_LANE_MIX: LaneMixState = {
  muted: { music: false, sfx: false },
  solo: { music: false, sfx: false },
};
