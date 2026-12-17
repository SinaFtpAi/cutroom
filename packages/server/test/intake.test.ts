import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CutwrightError, finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';

import { InMemoryUploadStore, LocalDiskMediaStore, UploadService } from '../src/index.js';
import { InMemoryIntakeStore, IntakeService, IntakeUploadStore } from '../src/intake/index.js';
import type { IntakeEditPlan, IntakeJob } from '../src/intake/index.js';

/** The edit the story upload is attached to. */
const EDIT_ID = '00000000-0000-4000-8000-0000000000a7';

/** The project that owns the edit. */
const PROJECT_ID = '00000000-0000-4000-8000-0000000000b7';

/** The uploader the failure notification goes to. */
const USER_ID = '00000000-0000-4000-8000-0000000000c7';

/** A second uploader on the same edit, for the two-upload failure test. */
const OTHER_USER_ID = '00000000-0000-4000-8000-0000000000e7';

/** The story format's stations: no Takes or Look station (`factory.md` section 3). */
const STORY_STATIONS: IntakeEditPlan['stations'] = [
  'rough-cut',
  'captions',
  'graphics-sound',
  'final',
];

/** The project deadline copied onto every intake job. */
const DEADLINE = new Date('2026-12-20T12:00:00.000Z');

/** The high-priority rank (2) the project's jobs carry. */
const HIGH_PRIORITY_RANK = 2;

/** The SHA-256 hex of `content`, computed independently of the upload store. */
function sha256Of(content: Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}

/** Deterministic bytes standing in for the story fixture's original. */
function storyFixture(length = 640): Buffer {
  const bytes = Buffer.alloc(length);
  for (let index = 0; index < length; index += 1) {
    bytes[index] = (index * 37 + 11) % 251;
  }
  return bytes;
}

/**
 * Intake store whose next `queueIntake` throws before anything lands:
 * it stands in for the station write failing inside the intake
 * transaction, so the test can prove no job or station survives it.
 */
class FailingOnceIntakeStore extends InMemoryIntakeStore {
  /** Whether the next `queueIntake` call must fail. */
  #failNextQueueIntake = false;

  /** Arms one failure for the next `queueIntake` call. */
  failNextQueueIntake(): void {
    this.#failNextQueueIntake = true;
  }

  /**
   * Throws the armed failure, or delegates to the real store.
   *
   * @param jobs - Intake jobs to queue in the transaction.
   * @param editId - Edit whose intake is queued.
   * @param stations - Format stations to create and start.
   * @returns Resolves once the delegate has queued the intake.
   */
  override queueIntake(
    jobs: readonly IntakeJob[],
    editId: string,
    stations: IntakeEditPlan['stations'],
  ): Promise<void> {
    if (this.#failNextQueueIntake) {
      this.#failNextQueueIntake = false;
      throw new Error('station write failed');
    }
    return super.queueIntake(jobs, editId, stations);
  }
}

/** Runs `action` and returns the thrown finding, failing when nothing is thrown. */
async function thrownFinding(action: () => Promise<unknown>): Promise<{
  code: string;
  data: Record<string, unknown> | undefined;
}> {
  try {
    await action();
  } catch (error) {
    if (error instanceof CutwrightError) {
      return { code: error.finding.code, data: error.finding.data };
    }
    throw error;
  }
  throw new Error('Expected the action to throw, but it resolved.');
}

describe('IntakeService', () => {
  let mediaRoot: string;
  let stagingDir: string;
  let uploads: InMemoryUploadStore;
  let intakeStore: InMemoryIntakeStore;
  let intake: IntakeService;
  let service: UploadService;

  beforeEach(async () => {
    mediaRoot = await mkdtemp(join(tmpdir(), 'cutwright-intake-media-'));
    stagingDir = await mkdtemp(join(tmpdir(), 'cutwright-intake-staging-'));
    uploads = new InMemoryUploadStore();
    intakeStore = new InMemoryIntakeStore();
    intakeStore.seedEdit({
      editId: EDIT_ID,
      projectId: PROJECT_ID,
      priorityRank: HIGH_PRIORITY_RANK,
      deadline: DEADLINE,
      stations: STORY_STATIONS,
    });
    intake = new IntakeService(intakeStore);
    // The only wiring: UploadService finishes through this store, so the
    // upload alone must queue intake (no direct intake call in the test).
    service = new UploadService(
      new LocalDiskMediaStore(mediaRoot),
      new IntakeUploadStore(uploads, intake),
      { stagingDir },
    );
  });

  afterEach(async () => {
    await rm(mediaRoot, { recursive: true, force: true });
    await rm(stagingDir, { recursive: true, force: true });
  });

  it('turns one uploaded story fixture into queued intake and station 1', async () => {
    const content = storyFixture();
    const upload = await service.createUpload({
      editId: EDIT_ID,
      userId: USER_ID,
      bytesExpected: content.length,
      mime: 'video/quicktime',
    });

    const finished = await service.appendChunk(upload.tusId, 0, content);

    expect(finished.state).toBe('complete');
    expect(finished.mediaSha256).toBe(sha256Of(content));

    const jobs = intakeStore.jobs();
    expect(jobs.map((job) => job.kind)).toEqual(['ingest', 'proxy', 'transcribe']);
    expect(jobs.map((job) => job.pool)).toEqual(['light', 'render', 'heavy']);
    for (const job of jobs) {
      expect(job.editId).toBe(EDIT_ID);
      expect(job.projectId).toBe(PROJECT_ID);
      expect(job.priorityRank).toBe(HIGH_PRIORITY_RANK);
      expect(job.deadline).toEqual(DEADLINE);
      expect(job.state).toBe('queued');
      expect(job.payload.uploadId).toBe(upload.id);
      expect(job.payload.uploaderId).toBe(USER_ID);
      expect(job.payload.mediaSha256).toBe(sha256Of(content));
    }
    // Align waits for the Takes picks; no align job exists at intake.
    expect(jobs.map((job) => job.kind)).not.toContain('align');
    expect(jobs.find((job) => job.kind === 'transcribe')?.payload.align).toBe('after-picks');

    const stations = intakeStore.stationsFor(EDIT_ID);
    expect(stations.map((station) => station.name)).toEqual(STORY_STATIONS);
    expect(stations[0]).toEqual({ name: 'rough-cut', ordinal: 0, state: 'queued' });
    expect(intakeStore.editState(EDIT_ID)).toBe('in-line');
  });

  it('keeps a retried completion to one set of jobs and one station state', async () => {
    const content = storyFixture(320);
    const upload = await service.createUpload({
      editId: EDIT_ID,
      userId: USER_ID,
      bytesExpected: content.length,
    });
    const finished = await service.appendChunk(upload.tusId, 0, content);

    // A client retry after a lost response replays the completion.
    await intake.completeUpload(finished);

    expect(intakeStore.jobs()).toHaveLength(3);
    expect(intakeStore.stationsFor(EDIT_ID)).toEqual([
      { name: 'rough-cut', ordinal: 0, state: 'queued' },
      { name: 'captions', ordinal: 1, state: 'queued' },
      { name: 'graphics-sound', ordinal: 2, state: 'queued' },
      { name: 'final', ordinal: 3, state: 'queued' },
    ]);
  });

  it('notifies the uploader with the finding when an intake job fails', async () => {
    const content = storyFixture(200);
    const upload = await service.createUpload({
      editId: EDIT_ID,
      userId: USER_ID,
      bytesExpected: content.length,
    });
    await service.appendChunk(upload.tusId, 0, content);
    const proxy = intakeStore.jobs().find((job) => job.kind === 'proxy');
    if (proxy === undefined) {
      throw new Error('The completed upload must queue a proxy job.');
    }

    await intake.jobFailed(proxy, {
      outcome: 'failed',
      finding: finding('CR-E9618', {
        message: 'Media storage failed on the proxy output.',
        hint: 'Free disk space on the media disk, then upload the original again.',
        location: {
          file: 'originals/story.MOV',
          line: 12,
          column: 3,
          keyPath: 'proxy.output',
          node: 'proxy',
        },
      }),
    });

    // The failed job stops and its siblings stop waiting for a result.
    expect(proxy.state).toBe('failed');
    expect(
      intakeStore
        .jobs()
        .filter((job) => job.kind !== 'proxy')
        .every((job) => job.state === 'cancelled'),
    ).toBe(true);

    const notifications = intakeStore.notifications();
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      userId: USER_ID,
      editId: EDIT_ID,
      kind: 'intake-failed',
      ref: `edit:${EDIT_ID}`,
    });
    expect(notifications[0]?.text).toContain('CR-E9618');
    expect(notifications[0]?.text).toContain('Media storage failed on the proxy output.');
    // Quality section 2.2 and C4: the notification carries the finding's
    // hint and location, not only its code and message.
    expect(notifications[0]?.text).toContain(
      'Free disk space on the media disk, then upload the original again.',
    );
    expect(notifications[0]?.text).toContain('originals/story.MOV:12:3');
    expect(notifications[0]?.text).toContain('proxy.output');
  });

  it('changes nothing when the scheduler outcome is retry, not terminal', async () => {
    const content = storyFixture(200);
    const upload = await service.createUpload({
      editId: EDIT_ID,
      userId: USER_ID,
      bytesExpected: content.length,
    });
    await service.appendChunk(upload.tusId, 0, content);
    const proxy = intakeStore.jobs().find((job) => job.kind === 'proxy');
    if (proxy === undefined) {
      throw new Error('The completed upload must queue a proxy job.');
    }

    // A first-attempt error is retried by the scheduler (P9.04 retries
    // three times before `failed`), so intake must not fail the job,
    // cancel its siblings or notify the uploader yet.
    await intake.jobFailed(proxy, {
      outcome: 'retry',
      finding: finding('CR-E9618', {
        message: 'Media storage failed on the proxy output.',
      }),
    });

    expect(intakeStore.jobs().every((job) => job.state === 'queued')).toBe(true);
    expect(intakeStore.notifications()).toHaveLength(0);
  });

  it('refuses a failure whose finding code is not registered and changes nothing', async () => {
    const content = storyFixture(200);
    const upload = await service.createUpload({
      editId: EDIT_ID,
      userId: USER_ID,
      bytesExpected: content.length,
    });
    await service.appendChunk(upload.tusId, 0, content);
    const proxy = intakeStore.jobs().find((job) => job.kind === 'proxy');
    if (proxy === undefined) {
      throw new Error('The completed upload must queue a proxy job.');
    }
    const unregistered = {
      code: 'CR-E9999',
      severity: 'error',
      message: 'A failure with a code nobody registered.',
      hint: 'Register the code before reporting it.',
    } as Finding;

    const failure = await thrownFinding(() =>
      intake.jobFailed(proxy, { outcome: 'failed', finding: unregistered }),
    );

    expect(failure.code).toBe('CR-E0002');
    expect(intakeStore.jobs().every((job) => job.state === 'queued')).toBe(true);
    expect(intakeStore.notifications()).toHaveLength(0);
  });

  it('fails only the failed upload jobs when two uploads share one edit', async () => {
    const firstContent = storyFixture(200);
    const firstUpload = await service.createUpload({
      editId: EDIT_ID,
      userId: USER_ID,
      bytesExpected: firstContent.length,
    });
    await service.appendChunk(firstUpload.tusId, 0, firstContent);
    const secondContent = storyFixture(240);
    const secondUpload = await service.createUpload({
      editId: EDIT_ID,
      userId: OTHER_USER_ID,
      bytesExpected: secondContent.length,
    });
    await service.appendChunk(secondUpload.tusId, 0, secondContent);
    const proxy = intakeStore
      .jobs()
      .find((job) => job.payload.uploadId === firstUpload.id && job.kind === 'proxy');
    if (proxy === undefined) {
      throw new Error('The first upload must queue a proxy job.');
    }

    await intake.jobFailed(proxy, {
      outcome: 'failed',
      finding: finding('CR-E9618', {
        message: 'Media storage failed on the proxy output.',
      }),
    });

    // The first upload stops; the second upload's work is untouched.
    const firstJobs = intakeStore.jobs().filter((job) => job.payload.uploadId === firstUpload.id);
    expect(firstJobs.find((job) => job.kind === 'proxy')?.state).toBe('failed');
    expect(
      firstJobs.filter((job) => job.kind !== 'proxy').every((job) => job.state === 'cancelled'),
    ).toBe(true);
    const secondJobs = intakeStore.jobs().filter((job) => job.payload.uploadId === secondUpload.id);
    expect(secondJobs).toHaveLength(3);
    expect(secondJobs.every((job) => job.state === 'queued')).toBe(true);

    // Only the first uploader is notified.
    const notifications = intakeStore.notifications();
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.userId).toBe(USER_ID);
  });

  it('resumes intake on finalizeUpload when the first station write fails', async () => {
    const failingStore = new FailingOnceIntakeStore();
    failingStore.seedEdit({
      editId: EDIT_ID,
      projectId: PROJECT_ID,
      priorityRank: HIGH_PRIORITY_RANK,
      deadline: DEADLINE,
      stations: STORY_STATIONS,
    });
    const failingIntake = new IntakeService(failingStore);
    const failingService = new UploadService(
      new LocalDiskMediaStore(mediaRoot),
      new IntakeUploadStore(uploads, failingIntake),
      { stagingDir },
    );
    const content = storyFixture(200);
    const upload = await failingService.createUpload({
      editId: EDIT_ID,
      userId: USER_ID,
      bytesExpected: content.length,
    });
    failingStore.failNextQueueIntake();

    await expect(failingService.appendChunk(upload.tusId, 0, content)).rejects.toThrow(
      'station write failed',
    );

    // The upload itself completed, but the failed intake transaction
    // landed nothing: no jobs, no stations, edit still in intake.
    expect((await failingService.getUpload(upload.tusId)).state).toBe('complete');
    expect(failingStore.jobs()).toHaveLength(0);
    expect(failingStore.stationsFor(EDIT_ID)).toEqual([]);
    expect(failingStore.editState(EDIT_ID)).toBe('intake');

    // Retrying through the real upload path resumes the intake instead
    // of returning early on the already-complete record.
    const finished = await failingService.finalizeUpload(upload.tusId);
    expect(finished.state).toBe('complete');
    expect(failingStore.jobs().map((job) => job.kind)).toEqual(['ingest', 'proxy', 'transcribe']);
    expect(failingStore.jobs().every((job) => job.state === 'queued')).toBe(true);
    expect(failingStore.stationsFor(EDIT_ID)[0]).toEqual({
      name: 'rough-cut',
      ordinal: 0,
      state: 'queued',
    });
    expect(failingStore.editState(EDIT_ID)).toBe('in-line');

    // A repeated finalize stays idempotent: one set of jobs, one station.
    await failingService.finalizeUpload(upload.tusId);
    expect(failingStore.jobs()).toHaveLength(3);
  });

  it('refuses an upload that is not complete as CR-E9505', async () => {
    const failure = await thrownFinding(() =>
      intake.completeUpload({
        id: 'upload-1',
        editId: EDIT_ID,
        userId: USER_ID,
        mediaSha256: null,
        state: 'receiving',
      }),
    );

    expect(failure.code).toBe('CR-E9505');
    expect(intakeStore.jobs()).toHaveLength(0);
    expect(intakeStore.editState(EDIT_ID)).toBe('intake');
  });

  it('refuses a completed upload whose edit has no plan as CR-E9505', async () => {
    const failure = await thrownFinding(() =>
      intake.completeUpload({
        id: 'upload-2',
        editId: '00000000-0000-4000-8000-0000000000ff',
        userId: USER_ID,
        mediaSha256: sha256Of(storyFixture(4)),
        state: 'complete',
      }),
    );

    expect(failure.code).toBe('CR-E9505');
    expect(failure.data?.editId).toBe('00000000-0000-4000-8000-0000000000ff');
    expect(intakeStore.jobs()).toHaveLength(0);
  });

  it('refuses a format with no stations as CR-E9505 and queues no jobs', async () => {
    intakeStore.seedEdit({
      editId: '00000000-0000-4000-8000-0000000000d7',
      projectId: PROJECT_ID,
      priorityRank: HIGH_PRIORITY_RANK,
      deadline: null,
      stations: [],
    });

    const failure = await thrownFinding(() =>
      intake.completeUpload({
        id: 'upload-3',
        editId: '00000000-0000-4000-8000-0000000000d7',
        userId: USER_ID,
        mediaSha256: sha256Of(storyFixture(5)),
        state: 'complete',
      }),
    );

    expect(failure.code).toBe('CR-E9505');
    expect(intakeStore.jobs()).toHaveLength(0);
  });
});
