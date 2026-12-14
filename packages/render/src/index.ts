/**
 * Stable name of the `@cutroom/render` package.
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutroom/render' as const;

export * from './chunks/index.js';
export {
  DRAFT_DEFAULT_ENCODE_PRESET,
  DRAFT_DEFAULT_HEIGHT_PX,
  FINAL_DEFAULT_ENCODE_PRESET,
  RENDER_PROFILE_NAMES,
  X264_PRESET_NAMES,
  draftSizeForFormat,
  isRenderProfileName,
  mapTimelineMarksAtProfile,
  resolveRenderProfile,
} from './profile.js';
export type {
  DraftRenderProfilePreset,
  FinalRenderProfilePreset,
  RenderFormatSize,
  RenderProfileName,
  RenderProfilePreset,
  ResolvedRenderProfile,
  TimelineMark,
  X264PresetName,
} from './profile.js';
