import type { StationName, StationState } from '@cutwright/schema';

import type { UploadRecord, UploadStore } from '../uploads/index.js';
import type { IntakeService } from './service.js';
import type { IntakeEditPlan, IntakeJob, IntakeNotification, IntakeStore } from './types.js';

/**
 * One station row as the in-memory store holds it (`stations`).
 */
export interface InMemoryStation {
  /** Station name from the format. */
  name: StationName;
  /** Position in the line, from 0. */
  ordinal: number;
  /** Current state; the line starts at `queued`. */
  state: StationState;
}

/**
 * Process-local {@link IntakeStore} for tests and the dev server without
 * a database: seeded edits, queued jobs, stations and notifications die
 * with the process.
 */
export class InMemoryIntakeStore implements IntakeStore {
  /** Seeded edit plans by edit id. */
  readonly #plans = new Map<string, IntakeEditPlan>();

  /** Queued and finished intake jobs, in insertion order. */
  readonly #jobs: IntakeJob[] = [];

  /** Station rows by edit id, created on intake completion. */
  readonly #stations = new Map<string, InMemoryStation[]>();

  /** Edit state (`intake` until its first station queues). */
  readonly #editStates = new Map<string, 'intake' | 'in-line'>();

  /** Notifications written for uploaders. */
  readonly #notifications: IntakeNotification[] = [];

  /**
   * Registers one edit's project priority, deadline and format stations.
   *
   * @param plan - The edit plan intake reads when an upload completes.
   */
  seedEdit(plan: IntakeEditPlan): void {
    this.#plans.set(plan.editId, plan);
    this.#editStates.set(plan.editId, 'intake');
  }

  /** Queued jobs in insertion order. */
  jobs(): readonly IntakeJob[] {
    return this.#jobs;
  }

  /**
   * Station rows of one edit, in line order.
   *
   * @param editId - The edit to read.
   * @returns Copied rows, so a test cannot mutate the store through them.
   */
  stationsFor(editId: string): InMemoryStation[] {
    return (this.#stations.get(editId) ?? []).map((row) => ({ ...row }));
  }

  /**
   * Current edit state.
   *
   * @param editId - The edit to read.
   * @returns `intake` before the first station queues, then `in-line`.
   */
  editState(editId: string): 'intake' | 'in-line' | undefined {
    return this.#editStates.get(editId);
  }

  /** Notifications in write order. */
  notifications(): readonly IntakeNotification[] {
    return this.#notifications;
  }

  /** Reads one seeded plan. */
  loadPlan(editId: string): Promise<IntakeEditPlan | undefined> {
    return Promise.resolve(this.#plans.get(editId));
  }

  /**
   * Queues the jobs and starts the edit's line in one step, skipping a
   * job an earlier attempt already queued for the same upload and kind.
   * A PostgreSQL adapter wraps this in one transaction, so a failed
   * station write leaves no job row behind.
   */
  queueIntake(
    jobs: readonly IntakeJob[],
    editId: string,
    stations: readonly StationName[],
  ): Promise<void> {
    for (const job of jobs) {
      const duplicate = this.#jobs.some(
        (existing) =>
          existing.payload.uploadId === job.payload.uploadId && existing.kind === job.kind,
      );
      if (!duplicate) {
        this.#jobs.push(job);
      }
    }
    if (!this.#stations.has(editId)) {
      this.#stations.set(
        editId,
        stations.map((name, ordinal) => ({ name, ordinal, state: 'queued' })),
      );
    }
    const rows = this.#stations.get(editId) ?? [];
    const first = rows.find((row) => row.ordinal === 0);
    if (first !== undefined) {
      first.state = 'queued';
    }
    this.#editStates.set(editId, 'in-line');
    return Promise.resolve();
  }

  /**
   * Fails the one job and cancels that upload's other queued intake
   * jobs. Other uploads on the same edit keep their queued jobs, so
   * their uploads are not silently dropped by this failure.
   */
  failIntake(failedJobId: string): Promise<void> {
    const failed = this.#jobs.find((job) => job.id === failedJobId);
    if (failed === undefined) {
      return Promise.resolve();
    }
    for (const job of this.#jobs) {
      if (job.id === failedJobId) {
        job.state = 'failed';
      } else if (job.payload.uploadId === failed.payload.uploadId && job.state === 'queued') {
        job.state = 'cancelled';
      }
    }
    return Promise.resolve();
  }

  /** Stores one uploader notification. */
  notifyUploader(notification: IntakeNotification): Promise<void> {
    this.#notifications.push(notification);
    return Promise.resolve();
  }
}

/**
 * Wraps an upload store so the update that completes an upload also
 * runs intake (P9.07). `UploadService` already routes finalization
 * through `update`, so an uploaded original alone queues the work with
 * no second call from the route or the client.
 */
export class IntakeUploadStore implements UploadStore {
  /** The real store the upload service reads and writes. */
  readonly #inner: UploadStore;

  /** The intake run on completion. */
  readonly #intake: IntakeService;

  /**
   * @param inner - Upload persistence to delegate to.
   * @param intake - Intake service to run when an upload completes.
   */
  constructor(inner: UploadStore, intake: IntakeService) {
    this.#inner = inner;
    this.#intake = intake;
  }

  /** Stores one declared upload. */
  create(record: UploadRecord): Promise<UploadRecord> {
    return this.#inner.create(record);
  }

  /** Finds one upload by its tus session id. */
  getByTusId(tusId: string): Promise<UploadRecord | undefined> {
    return this.#inner.getByTusId(tusId);
  }

  /** Finds one upload by its id. */
  getById(id: string): Promise<UploadRecord | undefined> {
    return this.#inner.getById(id);
  }

  /** Lists the uploads declared for one edit. */
  listForEdit(editId: string): Promise<UploadRecord[]> {
    return this.#inner.listForEdit(editId);
  }

  /** Lists every upload still receiving, for admission (P9.06). */
  listReceiving(): Promise<UploadRecord[]> {
    return this.#inner.listReceiving();
  }

  /**
   * Applies one progress patch, then runs intake when the patch
   * completes the upload. Re-applying completion for an upload that is
   * already complete runs intake again, which is how a failed first
   * attempt resumes: the intake run itself is idempotent per upload.
   *
   * @param tusId - The session id the patch belongs to.
   * @param patch - Bytes, hash or state to apply.
   * @returns The updated record, after intake has queued its work.
   */
  async update(
    tusId: string,
    patch: Partial<Pick<UploadRecord, 'bytesReceived' | 'mediaSha256' | 'state'>>,
  ): Promise<UploadRecord | undefined> {
    const updated = await this.#inner.update(tusId, patch);
    if (updated?.state === 'complete') {
      await this.#intake.completeUpload(updated);
    }
    return updated;
  }
}
