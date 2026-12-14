/**
 * The rough-cut station module (task P10.08, split a): the
 * segments and shots strip with frame nudges for cut points, and
 * the shared station direct-change client. Integration mounts
 * `RoughCutStation` inside the station frame (P10.03) and
 * re-exports these names from the package entry when it wires
 * the route.
 */
export { RoughCutStation } from './RoughCutStation.js';
export type { RoughCutStationProps } from './RoughCutStation.js';
export { createStationDirectChangeClient } from './api.js';
export type {
  DirectChangeResult,
  StationDirectChange,
  StationDirectChangeClient,
  StationDirectChangeClientOptions,
} from './api.js';
export {
  findMissingRoughCutKeys,
  roughCutCatalogues,
  roughCutEnglishMessages,
  roughCutPersianMessages,
  translateRoughCut,
} from './messages.js';
export type { RoughCutMessageKey } from './messages.js';
export { applyCutNudge, buildCutNudgeChange, clampNudgeFrame, cutsFromShots } from './rough-cut.js';
export type { CutPoint } from './types.js';
