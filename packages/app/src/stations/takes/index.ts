/**
 * The takes station module (task P10.06): the pure pick rules, the
 * takes station API client, its messages and the React station
 * every takes page mounts inside the station frame. Integration
 * re-exports these from the package entry when it wires the takes
 * route.
 */
export { TakesStation } from './TakesStation.js';
export type { TakesStationProps } from './TakesStation.js';
export { createTakesStationApiClient } from './api.js';
export type { TakesStationApi, TakesStationApiClientOptions } from './api.js';
export {
  findMissingTakesKeys,
  takesCatalogues,
  takesEnglishMessages,
  takesPersianMessages,
  translateTakes,
} from './messages.js';
export type { TakesMessageKey } from './messages.js';
export {
  agentPickForLine,
  applyTakeSelection,
  buildTakeLineNoteInput,
  changedRangesForTakeChange,
  selectedTakeForLine,
  takeById,
  takeDirectChange,
} from './takes.js';
export type {
  TakeCandidateView,
  TakeChangeOutcome,
  TakeDirectChange,
  TakeDirectChangeResult,
  TakeLineView,
} from './types.js';
