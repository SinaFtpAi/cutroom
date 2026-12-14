/**
 * The progress module (task P10.11): the stream boundary, the
 * pure snapshot fold and bar rules, the one progress bar, the
 * per-layer draft panel, the station and edit aggregate bars
 * and the upload bar. Integration re-exports these from the
 * package entry (`src/index.ts`) when it wires the routes.
 */
export { EditProgressBar, StationProgressBar } from './AggregateProgress.js';
export type { EditProgressBarProps, StationProgressBarProps } from './AggregateProgress.js';
export { LayerProgressPanel } from './DraftProgress.js';
export type { LayerProgressPanelProps } from './DraftProgress.js';
export {
  findMissingProgressKeys,
  progressCatalogues,
  progressEnglishMessages,
  progressPersianMessages,
  translateProgress,
} from './messages.js';
export type { ProgressMessageKey } from './messages.js';
export { ProgressBar } from './ProgressBar.js';
export type { ProgressBarProps } from './ProgressBar.js';
export {
  KNOWN_LAYER_ORDER,
  aggregateProgress,
  applyProgressStreamEvent,
  applyProgressStreamEvents,
  barModelFor,
  doneOfTotalText,
  editAggregate,
  elapsedSeconds,
  elapsedText,
  emptyProgressSnapshots,
  emptyProgressFoldState,
  etaText,
  foldNewProgressPayloads,
  layerLabelKey,
  orderedSnapshots,
  progressPercent,
  progressStateForJobState,
  snapshotKey,
  stateLabelKey,
  stationAggregate,
  unitLabelKey,
} from './progress.js';
export type { BarModel, ProgressAggregate, ProgressFoldState } from './progress.js';
export { parseProgressStreamEvent, parseProgressStreamText } from './stream.js';
export type {
  JobCancelledEvent,
  JobFinishedEvent,
  ProgressReportedEvent,
  ProgressStreamEventView,
} from './stream.js';
export type {
  ProgressSnapshot,
  ProgressSnapshotFilter,
  ProgressState,
  ProgressUnit,
} from './types.js';
export { UploadProgressBar, uploadStateLabelKey } from './UploadProgress.js';
export type { UploadBarState, UploadProgressBarProps } from './UploadProgress.js';
