/**
 * The captions station module (task P10.07): the pure caption
 * rules, display runs, Persian lint, the direct-change API client
 * and the React station every captions page mounts in the station
 * frame. Integration re-exports these from the package entry when
 * the station routes are wired.
 */
export { CaptionsStation } from './CaptionsStation.js';
export type { CaptionsStationProps } from './CaptionsStation.js';
export {
  captionAtFrame,
  captionBidiRuns,
  captionHighlightSpans,
  editCaptionText,
  lintCaptionText,
  mergeCaptionChunks,
  normalizeCaptionChunks,
  normalizeCaptionText,
  resolveCaptionHighlightSpans,
  setCaptionHighlights,
  setCaptionStyle,
  splitCaptionChunk,
} from './captions.js';
export type {
  CaptionBidiRun,
  CaptionEditOutcome,
  CaptionHighlightSpan,
  CaptionTextFinding,
} from './captions.js';
export { createCaptionsApiClient, toWireCaptionChange } from './api.js';
export type { CaptionWireChange, CaptionsApi, CaptionsApiClientOptions } from './api.js';
export {
  captionKindMessageKey,
  captionsCatalogues,
  captionsEnglishMessages,
  captionsPersianMessages,
  findMissingCaptionsKeys,
  translateCaptions,
} from './messages.js';
export type { CaptionMessageKey } from './messages.js';
export { DEFAULT_CAPTION_HIGHLIGHT_TONES } from './types.js';
export type {
  CaptionChunkView,
  CaptionDirectChange,
  CaptionDirectChangeResult,
  CaptionHighlightView,
  CaptionJobEntry,
  StationFrameRange,
} from './types.js';
