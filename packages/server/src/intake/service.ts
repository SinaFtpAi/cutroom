import { randomUUID } from 'node:crypto';

import { CutwrightError, finding } from '@cutwright/core';
import type { Finding, Location } from '@cutwright/core';

import type {
  CompletedUpload,
  IntakeEditPlan,
  IntakeJob,
  IntakeJobFailure,
  IntakeJobKind,
  IntakeQueued,
  IntakeStore,
} from './types.js';
import { ALIGN_AFTER_PICKS, INTAKE_JOB_KINDS, INTAKE_JOB_POOLS } from './types.js';

/**
 * Finding code for an upload that cannot enter intake: it is not
 * complete, or its edit has no readable plan. `CR-E9505` is the
 * server's invalid-request code, which is what a client would see for
 * the same problem at a route boundary.
 */
export const INTAKE_REFUSED_CODE = 'CR-E9505';

/**
 * Builds the refusal finding for one upload.
 *
 * @param message - One-line reason shown to the caller.
 * @param data - Structured details for the envelope.
 * @returns The error to throw at the service boundary.
 */
function intakeRefused(message: string, data: Record<string, unknown>): CutwrightError {
  return new CutwrightError(finding(INTAKE_REFUSED_CODE, { message, data }));
}

/**
 * Renders one finding location for a notification text: `file:line:column`
 * when a file position exists, then the key path, frame, seconds, node
 * and selector that are set. Every set field is rendered, so no part of
 * the worker's location is dropped on its way to the uploader.
 *
 * @param location - The finding's location.
 * @returns The one-line location text.
 */
function formatLocation(location: Location): string {
  const parts: string[] = [];
  if (location.file !== undefined) {
    const linePart = location.line === undefined ? '' : `:${String(location.line)}`;
    const columnPart = location.column === undefined ? '' : `:${String(location.column)}`;
    parts.push(`${location.file}${linePart}${columnPart}`);
  }
  if (location.keyPath !== undefined) {
    parts.push(`[${location.keyPath}]`);
  }
  if (location.frame !== undefined) {
    parts.push(`frame ${String(location.frame)}`);
  }
  if (location.seconds !== undefined) {
    parts.push(`${String(location.seconds)} seconds`);
  }
  if (location.node !== undefined) {
    parts.push(`node ${location.node}`);
  }
  if (location.selector !== undefined) {
    parts.push(`selector ${location.selector}`);
  }
  return parts.join(' ');
}

/**
 * Validates a worker-reported finding through the registry, keeping its
 * message, hint, location and data. An unregistered code throws
 * `CR-E0002`, so a worker can never notify an uploader with a code that
 * has no registered hint or docs page.
 *
 * @param workerFinding - The finding as the worker reported it.
 * @returns The registry-checked finding, with the worker's own text.
 * @throws {CutwrightError} `CR-E0002` when the code is not registered.
 */
function checkedFinding(workerFinding: Finding): Finding {
  return finding(workerFinding.code, {
    severity: workerFinding.severity,
    message: workerFinding.message,
    hint: workerFinding.hint,
    ...(workerFinding.location !== undefined ? { location: workerFinding.location } : {}),
    ...(workerFinding.docs !== undefined ? { docs: workerFinding.docs } : {}),
    ...(workerFinding.data !== undefined ? { data: workerFinding.data } : {}),
  });
}

/**
 * Turns one finished upload into intake work (P9.07): ingest, proxy
 * and transcribe jobs at the edit's project priority, then the edit's
 * first station queued with the edit moved to `in-line`.
 *
 * The service is idempotent per upload: a retried completion inserts no
 * second job and does not move the station twice, which is what lets
 * the tus finalize path retry safely.
 */
export class IntakeService {
  /** Persistence for plans, jobs, stations and notifications. */
  readonly #store: IntakeStore;

  /**
   * @param store - Persistence for plans, jobs, stations and notifications.
   */
  constructor(store: IntakeStore) {
    this.#store = store;
  }

  /**
   * Queues intake for a completed upload and starts the edit's line.
   *
   * @param upload - The upload record that just became complete.
   * @returns The queued jobs, in ingest, proxy, transcribe order.
   * @throws {CutwrightError} `CR-E9505` when the upload is not complete or
   *   the edit has no readable plan.
   */
  async completeUpload(upload: CompletedUpload): Promise<IntakeQueued> {
    if (upload.state !== 'complete' || upload.mediaSha256 === null) {
      throw intakeRefused(`Upload ${upload.id} is ${upload.state}, not complete.`, {
        uploadId: upload.id,
        state: upload.state,
      });
    }
    const plan = await this.#store.loadPlan(upload.editId);
    if (plan === undefined) {
      throw intakeRefused(`Edit ${upload.editId} has no intake plan.`, {
        editId: upload.editId,
        uploadId: upload.id,
      });
    }
    if (plan.stations.length === 0) {
      throw intakeRefused(`Edit ${upload.editId} has no stations to start.`, {
        editId: upload.editId,
      });
    }
    const jobs = this.#buildJobs(plan, upload, upload.mediaSha256);
    // Jobs and the first station land in one store transaction: if the
    // station write fails, no job row survives without it, and the
    // retry below (finalizeUpload re-applying completion) resumes the
    // whole intake instead of stranding the edit in `intake`.
    await this.#store.queueIntake(jobs, plan.editId, plan.stations);
    return { jobs };
  }

  /**
   * Re-runs intake for an upload that is already complete, for example
   * when the first attempt failed after the upload store marked it
   * complete. The run is the same idempotent one as
   * {@link completeUpload}: jobs an earlier attempt queued are skipped
   * and the station is not moved twice.
   *
   * @param upload - The completed upload whose intake to resume.
   * @returns The queued jobs, in ingest, proxy, transcribe order.
   * @throws {CutwrightError} `CR-E9505` when the upload is not complete or
   *   the edit has no readable plan.
   */
  async resumeIntake(upload: CompletedUpload): Promise<IntakeQueued> {
    return this.completeUpload(upload);
  }

  /**
   * Records one failed intake job: its same-upload siblings stop and
   * the uploader receives the worker's finding, so a failed proxy or
   * transcript is visible in the app instead of only in the worker log.
   *
   * The worker passes the scheduler's `failJob` outcome (P9.04): the
   * scheduler retries a job three times before `failed`, so this is
   * called with the terminal outcome, and a `retry` outcome changes
   * nothing here: no job fails, no sibling cancels, no notification.
   *
   * @param job - The job the worker reports failed.
   * @param failure - Scheduler outcome and finding from the worker.
   * @throws {CutwrightError} `CR-E0002` when the finding code is not
   *   registered; nothing is recorded in that case.
   */
  async jobFailed(job: IntakeJob, failure: IntakeJobFailure): Promise<void> {
    const checked = checkedFinding(failure.finding);
    if (failure.outcome !== 'failed') {
      return;
    }
    await this.#store.failIntake(job.id);
    const locationPart =
      checked.location === undefined ? '' : ` Location: ${formatLocation(checked.location)}`;
    await this.#store.notifyUploader({
      userId: job.payload.uploaderId,
      editId: job.editId,
      kind: 'intake-failed',
      ref: `edit:${job.editId}`,
      text: `Intake ${job.kind} failed: ${checked.code} ${checked.message} Hint: ${checked.hint}${locationPart}`,
    });
  }

  /**
   * Builds one edit's three job rows. Every row copies the project's
   * priority rank and deadline so the scheduler orders intake exactly
   * like any other work for that project.
   *
   * @param plan - The edit plan read from persistence.
   * @param upload - The completed upload.
   * @param mediaSha256 - Its non-null content address, narrowed by the caller.
   * @returns The jobs in {@link INTAKE_JOB_KINDS} order.
   */
  #buildJobs(plan: IntakeEditPlan, upload: CompletedUpload, mediaSha256: string): IntakeJob[] {
    return INTAKE_JOB_KINDS.map((kind: IntakeJobKind) => ({
      id: randomUUID(),
      editId: plan.editId,
      projectId: plan.projectId,
      pool: INTAKE_JOB_POOLS[kind],
      kind,
      priorityRank: plan.priorityRank,
      deadline: plan.deadline,
      state: 'queued' as const,
      payload: {
        uploadId: upload.id,
        uploaderId: upload.userId,
        mediaSha256,
        // Align needs the Takes picks, so the transcribe job only marks
        // it for later; no align job is queued during intake.
        ...(kind === 'transcribe' ? { align: ALIGN_AFTER_PICKS } : {}),
      },
    }));
  }
}
