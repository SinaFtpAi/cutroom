/**
 * The graphics and sound station module (task P10.08, split c):
 * the cue list with shown toggles, the music and SFX lanes with
 * mute and solo, and the direct-change client. Integration mounts
 * `GraphicsSoundStation` inside the station frame (P10.03) and
 * re-exports these names from the package entry when it wires
 * the route.
 */
export { GraphicsSoundStation } from './GraphicsSoundStation.js';
export type { GraphicsSoundStationProps } from './GraphicsSoundStation.js';
export { createGraphicsSoundApiClient } from './api.js';
export type {
  DirectChangeResult,
  GraphicsSoundApi,
  GraphicsSoundApiClientOptions,
  StationDirectChange,
} from './api.js';
export {
  buildCueToggleChange,
  cuesInRanges,
  laneAudible,
  normalizeCues,
  toggleLaneMute,
  toggleLaneSolo,
} from './graphics-sound.js';
export {
  findMissingGraphicsSoundKeys,
  graphicsSoundCatalogues,
  graphicsSoundEnglishMessages,
  graphicsSoundPersianMessages,
  soundLaneMessageKey,
  translateGraphicsSound,
} from './messages.js';
export type { GraphicsSoundMessageKey } from './messages.js';
export { DEFAULT_LANE_MIX, SOUND_LANE_KINDS } from './types.js';
export type { CueDraft, CueView, LaneMixState, SoundLaneItem, SoundLaneKind } from './types.js';
