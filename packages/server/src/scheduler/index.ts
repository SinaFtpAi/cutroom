/**
 * The scheduler and pools of `@cutwright/server` (P9.04, section 13):
 * host-pressure gating, pool slot derivation, job estimates and queue
 * ETAs, and the {@link Scheduler} that ties them to the `@cutwright/db`
 * queue. Pure ordering and fairness rules are re-exported from
 * `@cutwright/db` so simulations and the SQL claim share one definition.
 */
export {
  compareQueueJobs,
  computeFairShareDebts,
  isLeaseExpired,
  selectNextQueuedJob,
  sortQueueJobs,
} from '@cutwright/db';
export type {
  DailyLimitSnapshot,
  DailyLimitWaitingJob,
  JobPool,
  JobState,
  NextQueuedJobSelection,
  ProjectDailySlotLimit,
  QueueJobView,
  SelectNextOptions,
} from '@cutwright/db';
export {
  DEFAULT_PRESSURE_THRESHOLDS,
  PressureGate,
  isClaimBlockedByPressure,
  parsePressureSomeAvg10,
  parsePressureThresholds,
  pressureBlockReason,
  readPressureSnapshot,
} from './pressure.js';
export type { PressureSnapshot, PressureThresholds } from './pressure.js';
export {
  SCHEDULER_CONFIG_CODE,
  deriveHeavySlots,
  derivePoolSlots,
  throwSchedulerConfigError,
} from './slots.js';
export type { MachineCapacity } from './slots.js';
export {
  computeQueueEtas,
  estimateCorrectionFactor,
  estimateJobSeconds,
  median,
  queueEtaSeconds,
} from './eta.js';
export type { BenchEstimateInput, EstimateSample } from './eta.js';
export { createDatabaseDailyLimits } from './daily-limits.js';
export type { SchedulerDailyLimits } from './daily-limits.js';
export { Scheduler } from './scheduler.js';
export type { SchedulerEvent, SchedulerOptions } from './scheduler.js';
