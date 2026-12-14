/**
 * Intake (P9.07): a finished upload queues ingest, proxy and transcribe
 * jobs at the edit's project priority, and starts the edit's first
 * station without another call. `plan/factory.md` section 1.
 */
export { INTAKE_REFUSED_CODE, IntakeService } from './service.js';
export { InMemoryIntakeStore, IntakeUploadStore } from './store.js';
export { ALIGN_AFTER_PICKS, INTAKE_JOB_KINDS, INTAKE_JOB_POOLS } from './types.js';
export type {
  CompletedUpload,
  IntakeEditPlan,
  IntakeFailureOutcome,
  IntakeJob,
  IntakeJobFailure,
  IntakeJobKind,
  IntakeJobPayload,
  IntakeNotification,
  IntakeQueued,
  IntakeStore,
} from './types.js';
export type { InMemoryStation } from './store.js';
