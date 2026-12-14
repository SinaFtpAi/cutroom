/**
 * The shared station frame module (task P10.03): the pure frame
 * state and rules, the station API client, the stream boundary, the
 * async actions and the React frame every station page mounts.
 * Integration re-exports these from the package entry
 * (`src/index.ts`) when it wires the station routes.
 */
export { StationFrame } from './StationFrame.js';
export type { StationFrameProps } from './StationFrame.js';
export {
  addStationNote,
  approveStation,
  redoStation,
  releaseStationHold,
  requestStationChanges,
  stationNoteInputFromText,
  takeStationHold,
} from './actions.js';
export type { StationActionDispatch } from './actions.js';
export { createStationApiClient } from './api.js';
export type { ApproveResult, StationApi, StationApiClientOptions } from './api.js';
export {
  applyStationStreamEvent,
  approveNeedsConfirmation,
  buildStationScopeNoteInput,
  canApproveStation,
  canRedoStation,
  canRequestChangesStation,
  canTakeHold,
  createStationFrameState,
  deriveHold,
  framePositionLabel,
  frameRangeLabel,
  isNoteResolved,
  mergeFrameRanges,
  nextStationAfter,
  parseNoteInput,
  presenceForState,
  roundCountLabel,
  seekFrameForFinding,
  seekFrameForJudgeProblem,
  sortDraftFindings,
  sortJudgeProblems,
  sortNotesForPanel,
  stationFrameReducer,
  stationShortcutForKey,
  validateRedoReason,
} from './frame.js';
export type {
  CreateStationFrameStateInput,
  HoldDerivation,
  PresenceEntry,
  StationFrameAction,
  StationFrameNotice,
  StationFrameState,
  StationKeyEventLike,
  StationShortcut,
  StationShortcutContext,
} from './frame.js';
export {
  findMissingStationKeys,
  noteScopeMessageKey,
  noteTopicMessageKey,
  stationCatalogues,
  stationEnglishMessages,
  stationNameMessageKey,
  stationPersianMessages,
  stationStateMessageKey,
  translateStation,
} from './messages.js';
export type { StationMessageKey } from './messages.js';
export { parseStationStreamEvent, parseStationStreamText, streamRanges } from './stream.js';
export type { StationEventView, StationStreamEventView } from './stream.js';
export type {
  DraftFindingView,
  JudgeProblemView,
  StationFrameRange,
  StationHoldView,
  StationSummary,
} from './types.js';
