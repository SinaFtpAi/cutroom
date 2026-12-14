import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CutroomError } from '@cutroom/core';

import { InMemoryUploadStore, LocalDiskMediaStore, UploadService } from '../src/index.js';
import { InMemoryIntakeStore, IntakeService, IntakeUploadStore } from '../src/intake/index.js';
import type { IntakeEditPlan } from '../src/intake/index.js';

/** The edit the story upload is attached to. */
const EDIT_ID = '00000000-0000-4000-8000-0000000000a7';

/** The project that owns the edit. */
const PROJECT_ID = '00000000-0000-4000-8000-0000000000b7';

/** The uploader the failure notification goes to. */
const USER_ID = '00000000-0000-4000-8000-0000000000c7';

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

/** Runs `action` and returns the thrown finding, failing when nothing is thrown. */
async function thrownFinding(action: () => Promise<unknown>): Promise<{
  code: string;
  data: Record<string, unknown> | undefined;
}> {
  try {
    await action();
  } catch (error) {
    if (error instanceof CutroomError) {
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
    mediaRoot = await mkdtemp(join(tmpdir(), 'cutroom-intake-media-'));
    stagingDir = await mkdtemp(join(tmpdir(), 'cutroom-intake-staging-'));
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
      code: 'CR-E9618',
      message: 'Media storage failed on the proxy output.',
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
