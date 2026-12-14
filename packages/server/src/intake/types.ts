import type { StationName } from '@cutroom/schema';

import type { UploadRecord } from '../uploads/index.js';

/**
 * The node kinds intake queues for a finished upload (P9.07,
 * `plan/factory.md` section 1): probe the original, make the review
 * proxy, then transcribe the proxy audio. `align` is deliberately not
 * queued here: it runs after the Takes station picks the chosen takes,
 * so the transcribe job carries `align: 'after-picks'` for that later
 * step.
 */
export const INTAKE_JOB_KINDS = ['ingest', 'proxy', 'transcribe'] as const;

/**
 * One job kind intake queues.
 */
export type IntakeJobKind = (typeof INTAKE_JOB_KINDS)[number];

/**
 * The pool each intake job runs in (`plan/factory.md` section 4):
 * ingest probes are short light jobs, proxies are render jobs and
 * transcription is heavy work.
 */
export const INTAKE_JOB_POOLS: Readonly<Record<IntakeJobKind, 'light' | 'render' | 'heavy'>> = {
  ingest: 'light',
  proxy: 'render',
  transcribe: 'heavy',
};

/**
 * Payload marker that keeps `align` out of intake: it is queued by the
 * Takes station once picks exist, never before.
 */
export const ALIGN_AFTER_PICKS = 'after-picks' as const;

/**
 * The edit facts intake needs before it can queue work. A database
 * adapter reads them from `edits`, `projects` and the format version's
 * `stations` list; `priorityRank` is the project priority stored in
 * `jobs.priority` (`PROJECT_PRIORITY_RANK` in `@cutroom/db`, 3 urgent
 * to 0 low).
 */
export interface IntakeEditPlan {
  /** Edit the upload belongs to. */
  editId: string;
  /** Project that owns the edit. */
  projectId: string;
  /** Project priority rank, copied onto every intake job. */
  priorityRank: number;
  /** Project deadline copied onto every intake job, if any. */
  deadline: Date | null;
  /** Station names of the edit's format version, in line order. */
  stations: readonly StationName[];
}

/**
 * One queued intake job, ready for `jobs`. The id and payload are built
 * here so the persistence adapter only writes rows.
 */
export interface IntakeJob {
  /** Job id (UUID). */
  id: string;
  /** Edit the job works on. */
  editId: string;
  /** Project the edit belongs to. */
  projectId: string;
  /** Pool the job is claimed from. */
  pool: 'light' | 'render' | 'heavy';
  /** Node kind the worker runs. */
  kind: IntakeJobKind;
  /** {@link IntakeEditPlan.priorityRank}, stored in `jobs.priority`. */
  priorityRank: number;
  /** Project deadline, stored in `jobs.deadline`. */
  deadline: Date | null;
  /** Queue state; intake only ever creates `queued` rows. */
  state: 'queued' | 'failed' | 'cancelled';
  /** `jobs.payload`: the upload, its media hash and the user to notify. */
  payload: IntakeJobPayload;
}

/**
 * The JSON payload every intake job carries. `uploaderId` and
 * `mediaSha256` let a worker report a failure to the right person and
 * input without a second lookup.
 */
export interface IntakeJobPayload {
  /** `uploads.id` of the finished upload. */
  uploadId: string;
  /** Account that declared the upload (the notification target). */
  uploaderId: string;
  /** Content address of the stored original. */
  mediaSha256: string;
  /** `after-picks` on `transcribe`; absent on the others. */
  align?: typeof ALIGN_AFTER_PICKS;
}

/**
 * A failure a worker reports for one intake job. The finding is stored
 * in the notification text so the uploader sees the same code and
 * message the worker saw.
 */
export interface IntakeJobFailure {
  /** Finding code, for example `CR-E9611`. */
  code: string;
  /** One-line finding message. */
  message: string;
}

/**
 * One row intake writes to `notifications` for the uploader.
 */
export interface IntakeNotification {
  /** Account to notify. */
  userId: string;
  /** Edit the failed intake belongs to. */
  editId: string;
  /** Notification kind stored in `notifications.kind`. */
  kind: 'intake-failed';
  /** `notifications.ref`, pointing at the edit. */
  ref: string;
  /** Human text with the finding code and message. */
  text: string;
}

/**
 * Persistence intake needs. A PostgreSQL adapter writes `jobs`,
 * `stations`, `edits` and `notifications`; the in-memory implementation
 * pins the behaviour in tests until that adapter lands.
 */
export interface IntakeStore {
  /** Reads the edit's project priority, deadline and format stations. */
  loadPlan(editId: string): Promise<IntakeEditPlan | undefined>;
  /**
   * Inserts one edit's intake jobs, skipping a job an earlier attempt
   * already queued for the same upload and kind. That keeps a retried
   * upload completion from queueing ingest, proxy and transcribe twice.
   */
  queueJobs(jobs: readonly IntakeJob[]): Promise<void>;
  /**
   * Creates the format's station rows when the edit has none, queues the
   * first station and moves the edit to `in-line`. Calling it twice for
   * one edit changes nothing the second time.
   */
  completeIntake(editId: string, stations: readonly StationName[]): Promise<void>;
  /** Marks a job failed and cancels that edit's other queued intake jobs. */
  failIntake(editId: string, failingKind: IntakeJobKind): Promise<void>;
  /** Writes one uploader notification. */
  notifyUploader(notification: IntakeNotification): Promise<void>;
}

/**
 * The result of one upload completion: the jobs that were queued (all
 * of them, including ones an earlier attempt already inserted).
 */
export interface IntakeQueued {
  /** Queued job rows, in ingest, proxy, transcribe order. */
  jobs: IntakeJob[];
}

/**
 * The upload completion hook intake consumes. `UploadService` calls
 * {@link IntakeUploadStore} on the update that completes an upload, so
 * the intake runs from the upload alone.
 */
export type CompletedUpload = Pick<
  UploadRecord,
  'id' | 'editId' | 'userId' | 'mediaSha256' | 'state'
>;
