import type { Finding } from '@cutwright/core';
import type { StationName } from '@cutwright/schema';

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
 * `jobs.priority` (`PROJECT_PRIORITY_RANK` in `@cutwright/db`, 3 urgent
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
 * The scheduler outcome (`failJob`, P9.04) a worker reports for one
 * intake attempt: `failed` is terminal (the job exhausted its retries),
 * `retry` means the scheduler will run the job again, so intake must
 * change nothing for it.
 */
export type IntakeFailureOutcome = 'failed' | 'retry';

/**
 * A failure a worker reports for one intake job: the scheduler outcome
 * plus the worker's core {@link Finding}. The service validates the
 * finding code through `finding()` and stores the code, message, hint
 * and location in the notification text, so the uploader sees the same
 * actionable report the worker saw (quality section 2.2, C4).
 */
export interface IntakeJobFailure {
  /** Terminal `failed`, or `retry` when the scheduler runs the job again. */
  outcome: IntakeFailureOutcome;
  /** The worker's finding: code, message, hint and location. */
  finding: Finding;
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
   * Queues one upload's intake jobs and starts the edit's line in one
   * transaction: inserts the jobs (skipping a job an earlier attempt
   * already queued for the same upload and kind, so a retried completion
   * queues nothing twice), creates the format's station rows when the
   * edit has none, queues the first station and moves the edit to
   * `in-line`. A failure rolls the whole intake back, so no queued job
   * is ever visible without its station; calling it again for the same
   * upload resumes and completes what the failed attempt missed.
   */
  queueIntake(
    jobs: readonly IntakeJob[],
    editId: string,
    stations: readonly StationName[],
  ): Promise<void>;
  /**
   * Marks the one job `failed` and cancels the other queued intake jobs
   * of the same upload. Jobs of other uploads on the edit stay queued:
   * one upload's failure must not silently kill another uploader's work.
   */
  failIntake(failedJobId: string): Promise<void>;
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
