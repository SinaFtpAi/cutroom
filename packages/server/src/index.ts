/**
 * Stable name of the `@cutroom/server` package: the factory's HTTP API,
 * accounts and roles, scheduler and pools, workers, event stream, media
 * store, and export and import (P9; `plan/architecture.md` sections 12,
 * 13, 17 and 18).
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutroom/server' as const;

export {
  DEFAULT_PRESSURE_THRESHOLDS,
  PressureGate,
  SCHEDULER_CONFIG_CODE,
  Scheduler,
  compareQueueJobs,
  computeFairShareDebts,
  computeQueueEtas,
  deriveHeavySlots,
  derivePoolSlots,
  estimateCorrectionFactor,
  estimateJobSeconds,
  isClaimBlockedByPressure,
  isLeaseExpired,
  median,
  parsePressureSomeAvg10,
  pressureBlockReason,
  queueEtaSeconds,
  readPressureSnapshot,
  selectNextQueuedJob,
  sortQueueJobs,
  throwSchedulerConfigError,
} from './scheduler/index.js';
export type {
  BenchEstimateInput,
  EstimateSample,
  JobPool,
  JobState,
  MachineCapacity,
  PressureSnapshot,
  PressureThresholds,
  QueueJobView,
  SchedulerEvent,
  SchedulerOptions,
} from './scheduler/index.js';

export {
  HOLD_IDLE_TIMEOUT_SECONDS,
  MAX_AUTO_FIX_ROUNDS,
  NOTE_SCOPES,
  NOTE_TOPICS,
  NoteInputSchema,
  NoteSchema,
  STATION_EVENT_KINDS,
  STATION_NAMES,
  STATION_STATES,
  STATION_TRANSITIONS,
  StationEventKindSchema,
  StationNameSchema,
  StationStateSchema,
  changedOutputKeys,
  directChangeTarget,
  nextStationState,
} from './contracts/index.js';
export type {
  Actor,
  DirectChange,
  DirectChangeKind,
  Note,
  NoteInput,
  NoteScope,
  NoteTopic,
  StationEvent,
  StationEventKind,
  StationHold,
  StationName,
  StationOutputHashes,
  StationState,
  StationStreamEvent,
} from './contracts/index.js';
