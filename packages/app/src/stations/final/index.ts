/**
 * The final station module (task P10.09, F-116): the full-resolution
 * player, stills at cuts, frame-linked export QA, cue QA and judge
 * results, the cover, the reopen note form and the final API client
 * that reads the edit done with its final version. Integration
 * mounts `FinalStation` inside the station frame (P10.03) and
 * re-exports these names from the package entry when it wires the
 * route.
 */
export { FinalStation } from './FinalStation.js';
export type { FinalStationProps } from './FinalStation.js';
export { ReopenNoteForm } from './ReopenNoteForm.js';
export type { ReopenNoteFormProps } from './ReopenNoteForm.js';
export { ReviewChecks } from './ReviewChecks.js';
export type { ReviewChecksProps } from './ReviewChecks.js';
export { FinalThumbnail } from './thumbnail.js';
export type { FinalThumbnailProps } from './thumbnail.js';
export { createFinalStationApiClient } from './api.js';
export type {
  FinalApprovalOutcome,
  FinalEditState,
  FinalEditVersionView,
  FinalReopenNoteApi,
  FinalStationApi,
  FinalStationApiClientOptions,
} from './api.js';
export {
  buildFinalReopenNoteInput,
  finalQaStatus,
  finalStillsAtCuts,
  formatLoudness,
  normalizeFinalStills,
  reopenStationTargets,
} from './final.js';
export {
  finalCatalogues,
  finalEnglishMessages,
  finalPersianMessages,
  findMissingFinalKeys,
  translateFinal,
} from './messages.js';
export type { FinalMessageKey } from './messages.js';
export type {
  FinalCover,
  FinalJudgeReport,
  FinalQaReport,
  FinalQaStatus,
  FinalStationTarget,
  FinalStill,
} from './types.js';
