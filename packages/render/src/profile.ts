/**
 * Draft and final render profiles (task P8.08, architecture section
 * 3.2 `render` key): one edit renders two ways from the same spec.
 *
 * - `draft` renders from proxies at proxy scale: the picture height
 *   is the preset draft height (720 px when unset, never upscaled
 *   past the preset format), layer renders use the same proxy scale,
 *   the encode is x264 `veryfast` unless the preset names another,
 *   and no night-quality engine runs, because a draft exists to
 *   judge timing and framing quickly, not to spend the expensive
 *   quality passes.
 * - `final` renders at the full preset size with the preset encode
 *   (`slow` when unset, the architecture section 3.2 example) and
 *   quality engines allowed.
 *
 * Both profiles share the preset frame timing exactly: cut points,
 * caption in and out frames and cue frames are frame numbers, so
 * they are identical in both profiles; only pixel positions scale.
 * {@link mapTimelineMarksAtProfile} spells that rule in one place.
 *
 * This module is pure and dependency-free on purpose: `@cutwright/render`
 * declares no workspace dependencies yet, so the preset shapes below
 * mirror `RenderPresetSchema` in `@cutwright/schema` structurally (keep
 * in step with it, the same pattern the grade skin region types use
 * across packages); the zod schema at the preset boundary is what
 * guarantees these values, and every function here trusts its typed
 * inputs instead of re-validating them (plan/quality.md section 1).
 */

/**
 * Render profile names a run may choose with `--profile` (task
 * P8.08): `draft` for a fast proxy-scale preview of the final cut,
 * `final` for the deliverable render.
 */
export const RENDER_PROFILE_NAMES = ['draft', 'final'] as const;

/**
 * One render profile name.
 */
export type RenderProfileName = (typeof RENDER_PROFILE_NAMES)[number];

/**
 * x264 encode preset names, fastest first. Keep in step with
 * `X264PresetNameSchema` in `packages/schema/src/preset.ts` and
 * `X264_PRESET_NAMES` in `packages/nodes/src/encode.ts`.
 */
export const X264_PRESET_NAMES = [
  'ultrafast',
  'superfast',
  'veryfast',
  'faster',
  'fast',
  'medium',
  'slow',
  'slower',
  'veryslow',
] as const;

/**
 * One x264 encode preset name, such as `veryfast` for drafts.
 */
export type X264PresetName = (typeof X264_PRESET_NAMES)[number];

/**
 * Draft height in pixels when the preset sets none: the 720p proxy
 * scale a draft renders at (task P8.08).
 */
export const DRAFT_DEFAULT_HEIGHT_PX = 720;

/**
 * Draft x264 encode preset when the preset sets none: fast enough
 * that the encode never dominates a draft render (task P8.08).
 */
export const DRAFT_DEFAULT_ENCODE_PRESET: X264PresetName = 'veryfast';

/**
 * Final x264 encode preset when the preset sets none: the `slow`
 * the architecture section 3.2 `render` example shows for `final`.
 */
export const FINAL_DEFAULT_ENCODE_PRESET: X264PresetName = 'slow';

/**
 * Output picture size of a preset format, in pixels. Mirrors the
 * preset `format.width` and `format.height` keys.
 */
export interface RenderFormatSize {
  /** Picture width in pixels. */
  width: number;
  /** Picture height in pixels. */
  height: number;
}

/**
 * The `render.draft:` section of a preset, structurally: every key
 * optional, filled from the draft defaults by
 * {@link resolveRenderProfile}. Mirrors `DraftRenderPreset` in
 * `@cutwright/schema`; keep in step with it.
 */
export interface DraftRenderProfilePreset {
  /** Draft height in pixels; unset means {@link DRAFT_DEFAULT_HEIGHT_PX}. */
  height?: number | undefined;
  /** Draft x264 encode preset; unset means {@link DRAFT_DEFAULT_ENCODE_PRESET}. */
  encode?: X264PresetName | undefined;
}

/**
 * The `render.final:` section of a preset, structurally: only the
 * encode preset, because the final picture always keeps the preset
 * format size. Mirrors `FinalRenderPreset` in `@cutwright/schema`;
 * keep in step with it.
 */
export interface FinalRenderProfilePreset {
  /** Final x264 encode preset; unset means {@link FINAL_DEFAULT_ENCODE_PRESET}. */
  encode?: X264PresetName | undefined;
}

/**
 * The `render:` section of a preset, structurally. Mirrors
 * `RenderPreset` in `@cutwright/schema`; keep in step with it.
 */
export interface RenderProfilePreset {
  /** Draft profile settings; unset means the draft defaults. */
  draft?: DraftRenderProfilePreset | undefined;
  /** Final profile settings; unset means the final defaults. */
  final?: FinalRenderProfilePreset | undefined;
}

/**
 * One render profile resolved against a preset format: everything a
 * render step needs to know about picture size, encode speed and
 * which engines may run, with every preset default already applied.
 */
export interface ResolvedRenderProfile {
  /** Profile name this resolution is for. */
  name: RenderProfileName;
  /** Target picture width in pixels (even, for yuv420p encodes). */
  width: number;
  /** Target picture height in pixels (even, for yuv420p encodes). */
  height: number;
  /** x264 encode preset for this profile. */
  encodePreset: X264PresetName;
  /**
   * True when layer and base renders use the proxy (draft) scale
   * instead of the preset size: the draft profile only.
   */
  useProxyScale: boolean;
  /**
   * True when expensive night-quality engines may run: the final
   * profile only. A draft never runs them (task P8.08), whatever
   * engine the preset names for the node.
   */
  allowNightQualityEngines: boolean;
}

/**
 * Tests whether a value names a render profile.
 *
 * @param value - Value to test, usually a CLI flag or preset string.
 * @returns True when the value is `draft` or `final`.
 */
export function isRenderProfileName(value: unknown): value is RenderProfileName {
  return value === 'draft' || value === 'final';
}

/**
 * Rounds a pixel count to the nearest even number, at least 2:
 * yuv420p pictures need even sides, and the draft width of a
 * portrait format (1080 scaled to 720 high is 405) must not stay odd.
 *
 * @param pixels - Pixel count to round.
 * @returns The nearest even pixel count.
 */
function roundToEvenPixels(pixels: number): number {
  return Math.max(2, Math.round(pixels / 2) * 2);
}

/**
 * Computes the draft picture size for one preset format: the format
 * scaled down so its height is the draft height (720 px unless the
 * preset overrides it), preserving aspect within even rounding. A
 * format already at or below the draft height keeps its exact size:
 * a draft never upscales, because upscaling buys no speed.
 *
 * @param format - Full-size preset format picture.
 * @param draftHeightPx - Draft height in pixels; defaults to
 *   {@link DRAFT_DEFAULT_HEIGHT_PX}.
 * @returns The draft picture size in pixels.
 */
export function draftSizeForFormat(
  format: RenderFormatSize,
  draftHeightPx: number = DRAFT_DEFAULT_HEIGHT_PX,
): RenderFormatSize {
  if (format.height <= draftHeightPx) {
    return { width: format.width, height: format.height };
  }
  const scale = draftHeightPx / format.height;
  return {
    width: roundToEvenPixels(format.width * scale),
    height: roundToEvenPixels(format.height * scale),
  };
}

/**
 * Resolves one render profile against a preset format and the
 * preset `render` section: draft (proxy scale, fast encode, no
 * night-quality engines) or final (preset size and encode,
 * quality engines allowed), with every unset preset key filled
 * from the profile defaults above.
 *
 * @param name - Profile to resolve.
 * @param format - Full-size preset format picture.
 * @param preset - Preset `render` section, or undefined for defaults.
 * @returns The resolved profile: size, encode preset and engine rule.
 */
export function resolveRenderProfile(
  name: RenderProfileName,
  format: RenderFormatSize,
  preset?: RenderProfilePreset,
): ResolvedRenderProfile {
  if (name === 'draft') {
    const draftSize = draftSizeForFormat(format, preset?.draft?.height);
    return {
      name,
      width: draftSize.width,
      height: draftSize.height,
      encodePreset: preset?.draft?.encode ?? DRAFT_DEFAULT_ENCODE_PRESET,
      useProxyScale: true,
      allowNightQualityEngines: false,
    };
  }
  return {
    name,
    width: format.width,
    height: format.height,
    encodePreset: preset?.final?.encode ?? FINAL_DEFAULT_ENCODE_PRESET,
    useProxyScale: false,
    allowNightQualityEngines: true,
  };
}

/**
 * One frame-timed mark on the timeline: a cut point, a caption in
 * or out frame, a cue frame, or any other moment a profile must
 * place identically. `frame` is the timeline frame number;
 * `xPx` and `yPx` are pixel positions in the full-size format.
 */
export interface TimelineMark {
  /** Mark name, such as `caption-in-L02` or `cue-counter`. */
  id: string;
  /** Timeline frame number; identical in every profile. */
  frame: number;
  /** Horizontal pixel position in the source format size. */
  xPx: number;
  /** Vertical pixel position in the source format size. */
  yPx: number;
}

/**
 * Maps timeline marks from the full-size format into one resolved
 * profile: frame numbers pass through unchanged (both profiles
 * share the preset frame timing, task P8.08), pixel positions
 * scale by the profile-to-format ratio and round to whole pixels.
 * At final size the mapping is the identity. Pure: the input marks
 * are not mutated.
 *
 * @param marks - Marks in full-size format pixels.
 * @param format - Full-size preset format the marks were made in.
 * @param profile - Resolved profile to map into.
 * @returns New marks with identical frames and profile-scaled pixels.
 */
export function mapTimelineMarksAtProfile(
  marks: readonly TimelineMark[],
  format: RenderFormatSize,
  profile: ResolvedRenderProfile,
): TimelineMark[] {
  const scaleX = profile.width / format.width;
  const scaleY = profile.height / format.height;
  return marks.map((mark) => ({
    id: mark.id,
    frame: mark.frame,
    xPx: Math.round(mark.xPx * scaleX),
    yPx: Math.round(mark.yPx * scaleY),
  }));
}
