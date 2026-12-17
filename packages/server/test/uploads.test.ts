import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CutwrightError } from '@cutwright/core';

import {
  FileUploadStore,
  InMemoryUploadStore,
  LocalDiskMediaStore,
  UploadService,
} from '../src/index.js';
import type { DiskSpaceProvider, MediaMirror, UploadStore } from '../src/index.js';

/** One edit id; the service trusts the declared edit until P9.11 owns projects. */
const EDIT_ID = '00000000-0000-4000-8000-0000000000aa';

/** One user id, as the signed-in session would supply. */
const USER_ID = '00000000-0000-4000-8000-0000000000bb';

/** The SHA-256 hex of `content`, computed independently of the store. */
function sha256Of(content: Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}

/** The base64 SHA-1 digest `content`, as a tus Upload-Checksum header carries it. */
function sha1Base64Of(content: Uint8Array): string {
  return createHash('sha1').update(content).digest('base64');
}

/** Deterministic bytes of one length, so a resumed upload reassembles recognisably. */
function patternBytes(length: number, seed = 7): Buffer {
  const bytes = Buffer.alloc(length);
  for (let index = 0; index < length; index += 1) {
    bytes[index] = (index * 31 + seed) % 251;
  }
  return bytes;
}

/** Runs `action` and returns the finding it threw, failing when nothing is thrown. */
async function thrownFinding(action: () => Promise<unknown>): Promise<{
  code: string;
  data: Record<string, unknown> | undefined;
}> {
  try {
    await action();
  } catch (error) {
    return findingOf(error);
  }
  throw new Error('Expected the action to throw, but it resolved.');
}

/** Narrows one thrown value to its finding code and data, failing on anything else. */
function findingOf(error: unknown): { code: string; data: Record<string, unknown> | undefined } {
  if (!(error instanceof CutwrightError)) {
    throw new Error(`Expected a Cutwright finding, got ${String(error)}`);
  }
  return { code: error.finding.code, data: error.finding.data };
}

/** A disk provider whose free space the test sets by hand. */
class FakeDiskSpace implements DiskSpaceProvider {
  /** Free bytes the next admission check sees. */
  free = Number.MAX_SAFE_INTEGER;

  /** Reports the free space the test set. */
  freeBytes(): Promise<number> {
    return Promise.resolve(this.free);
  }
}

describe('UploadService', () => {
  let root: string;
  let stagingDir: string;
  let media: LocalDiskMediaStore;
  let disk: FakeDiskSpace;
  let service: UploadService;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'cutwright-upload-media-'));
    stagingDir = await mkdtemp(join(tmpdir(), 'cutwright-upload-staging-'));
    media = new LocalDiskMediaStore(root);
    disk = new FakeDiskSpace();
    service = new UploadService(media, new InMemoryUploadStore(), {
      stagingDir,
      diskSpace: disk,
    });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(stagingDir, { recursive: true, force: true });
  });

  it('declares an upload with its own tus session and an empty staging file', async () => {
    const content = patternBytes(300);
    const upload = await service.createUpload({
      editId: EDIT_ID,
      userId: USER_ID,
      bytesExpected: content.length,
      mime: 'video/quicktime',
    });

    expect(upload.editId).toBe(EDIT_ID);
    expect(upload.userId).toBe(USER_ID);
    expect(upload.bytesExpected).toBe(content.length);
    expect(upload.bytesReceived).toBe(0);
    expect(upload.state).toBe('receiving');
    expect(upload.mediaSha256).toBeNull();
    expect(upload.tusId).not.toBe(upload.id);
    expect((await stat(join(stagingDir, `${upload.tusId}.part`))).size).toBe(0);
    expect(await service.getOffset(upload.tusId)).toBe(0);
  });

  it('resumes an interrupted upload from the confirmed offset and stores it whole', async () => {
    const chunkA = patternBytes(1000);
    const chunkB = patternBytes(1500, 41);
    const chunkC = patternBytes(500, 97);
    const whole = Buffer.concat([chunkA, chunkB, chunkC]);
    const upload = await service.createUpload({
      editId: EDIT_ID,
      userId: USER_ID,
      bytesExpected: whole.length,
      mime: 'video/quicktime',
    });

    const afterA = await service.appendChunk(upload.tusId, 0, chunkA, {
      algorithm: 'sha1',
      digestBase64: sha1Base64Of(chunkA),
    });
    expect(afterA.bytesReceived).toBe(chunkA.length);
    expect(afterA.state).toBe('receiving');

    // The connection drops here; a fresh client asks HEAD for the offset.
    expect(await service.getOffset(upload.tusId)).toBe(chunkA.length);

    // The middle chunk arrives as a stream of two writes, as a socket sends it.
    async function* chunkBStream(): AsyncGenerator<Uint8Array> {
      // A later tick per piece, as a socket delivers them (no `await`
      // would make the generator a sync one the service cannot take).
      await Promise.resolve();
      yield chunkB.subarray(0, 700);
      await Promise.resolve();
      yield chunkB.subarray(700);
    }
    const afterB = await service.appendChunk(upload.tusId, chunkA.length, chunkBStream());
    expect(afterB.bytesReceived).toBe(chunkA.length + chunkB.length);
    expect(afterB.state).toBe('receiving');

    const finished = await service.appendChunk(upload.tusId, chunkA.length + chunkB.length, chunkC);
    expect(finished.state).toBe('complete');
    expect(finished.bytesReceived).toBe(whole.length);
    expect(finished.mediaSha256).toBe(sha256Of(whole));

    const object = await media.get(sha256Of(whole));
    expect(object?.bytes).toBe(whole.length);
    expect(object?.mime).toBe('video/quicktime');
    expect(object?.refCount).toBe(1);
    expect(Buffer.from(await media.readRange(sha256Of(whole), 0, whole.length)).equals(whole)).toBe(
      true,
    );
    // The staging file was promoted, not left behind.
    await expect(stat(join(stagingDir, `${upload.tusId}.part`))).rejects.toThrow();
  });

  it('stores a duplicate upload once and reference-counts both uploads', async () => {
    const content = patternBytes(800);
    const first = await service.createUpload({
      editId: EDIT_ID,
      userId: USER_ID,
      bytesExpected: content.length,
    });
    const second = await service.createUpload({
      editId: EDIT_ID,
      userId: USER_ID,
      bytesExpected: content.length,
    });
    await service.appendChunk(first.tusId, 0, content);
    const finishedSecond = await service.appendChunk(second.tusId, 0, content);

    expect(finishedSecond.mediaSha256).toBe(sha256Of(content));
    const object = await media.get(sha256Of(content));
    expect(object?.refCount).toBe(2);
    expect(await media.totalBytes()).toBe(content.length);

    await service.detachMedia(first.tusId);
    expect((await media.get(sha256Of(content)))?.refCount).toBe(1);
    await service.detachMedia(second.tusId);
    expect(await media.get(sha256Of(content))).toBeUndefined();
    // Detaching again is a no-op, never a second release.
    await service.detachMedia(second.tusId);
  });

  it('survives a mirror failure: the upload stays resumable and completes on a retry', async () => {
    let backupOffline = true;
    const mirrored: Buffer[] = [];
    const backup: MediaMirror = {
      name: 'backup-drive',
      mirror: async (_record, readBytes) => {
        if (backupOffline) {
          throw new Error('backup drive is offline');
        }
        mirrored.push(Buffer.from(await readBytes()));
      },
    };
    const mirroring = new LocalDiskMediaStore(join(root, 'mirrored'), { mirrors: [backup] });
    const mirrorService = new UploadService(mirroring, new InMemoryUploadStore(), {
      stagingDir,
      diskSpace: disk,
    });
    const content = patternBytes(700);
    const upload = await mirrorService.createUpload({
      editId: EDIT_ID,
      userId: USER_ID,
      bytesExpected: content.length,
    });

    // The last chunk lands, but the backup drive refuses the mirror copy.
    const failure = await thrownFinding(() => mirrorService.appendChunk(upload.tusId, 0, content));
    expect(failure.code).toBe('CR-E9618');

    // The primary copy is safe, the record keeps its bytes so a finalize can
    // be retried, and the staged file survives for that retry.
    const stuck = await mirrorService.getUpload(upload.tusId);
    expect(stuck.state).toBe('receiving');
    expect(stuck.bytesReceived).toBe(content.length);
    expect((await stat(join(stagingDir, `${upload.tusId}.part`))).size).toBe(content.length);
    // No reference was counted for the failed store, so a retry cannot leak.
    expect(await mirroring.get(sha256Of(content))).toBeUndefined();

    // A second failed attempt still counts nothing.
    expect((await thrownFinding(() => mirrorService.finalizeUpload(upload.tusId))).code).toBe(
      'CR-E9618',
    );
    expect(await mirroring.get(sha256Of(content))).toBeUndefined();

    // Once the backup is back, the same finalize mirrors and completes.
    backupOffline = false;
    const completed = await mirrorService.finalizeUpload(upload.tusId);
    expect(completed.state).toBe('complete');
    expect(completed.mediaSha256).toBe(sha256Of(content));
    expect((await mirroring.get(sha256Of(content)))?.refCount).toBe(1);
    expect(mirrored).toHaveLength(1);
    expect(mirrored[0]?.equals(content)).toBe(true);
    await expect(stat(join(stagingDir, `${upload.tusId}.part`))).rejects.toThrow();
  });

  it('refuses a chunk at the wrong offset as CR-E9615 and keeps the confirmed bytes', async () => {
    const upload = await service.createUpload({
      editId: EDIT_ID,
      userId: USER_ID,
      bytesExpected: 100,
    });
    await service.appendChunk(upload.tusId, 0, patternBytes(40));

    const failure = await thrownFinding(() =>
      service.appendChunk(upload.tusId, 0, patternBytes(10)),
    );
    expect(failure.code).toBe('CR-E9615');
    expect(failure.data?.expectedOffset).toBe(40);
    expect(await service.getOffset(upload.tusId)).toBe(40);
  });

  it('serializes overlapping chunks: the second waits, then fails CR-E9615', async () => {
    const chunkA = patternBytes(1200);
    const chunkB = patternBytes(900, 53);
    const upload = await service.createUpload({
      editId: EDIT_ID,
      userId: USER_ID,
      bytesExpected: chunkA.length + chunkB.length,
    });

    let releaseFirstAppend!: () => void;
    const holdFirstAppend = new Promise<void>((resolve) => {
      releaseFirstAppend = resolve;
    });
    let firstPieceWritten!: () => void;
    const firstPieceInFlight = new Promise<void>((resolve) => {
      firstPieceWritten = resolve;
    });
    async function* gatedFirstChunk(): AsyncGenerator<Uint8Array> {
      yield chunkA.subarray(0, 600);
      // The first PATCH is now mid-chunk, one write done, one to come.
      firstPieceWritten();
      await holdFirstAppend;
      yield chunkA.subarray(600);
    }

    const firstAppend = service.appendChunk(upload.tusId, 0, gatedFirstChunk());
    await firstPieceInFlight;

    // A second PATCH for the same session at the same offset arrives while
    // the first still streams its chunk. Before P9.06's per-session queue
    // both passed the offset check and interleaved writes into one file.
    const secondAppend = service.appendChunk(upload.tusId, 0, chunkB);
    const secondState = await Promise.race([
      secondAppend.then(() => 'finished'),
      Promise.resolve('waiting'),
    ]);
    expect(secondState).toBe('waiting');

    releaseFirstAppend();
    expect((await firstAppend).bytesReceived).toBe(chunkA.length);
    const failure = await thrownFinding(() => secondAppend);
    expect(failure.code).toBe('CR-E9615');
    expect(failure.data?.expectedOffset).toBe(chunkA.length);

    // Exactly one chunk chain is on disk: the declared length is untouched
    // while chunkB's bytes appear nowhere.
    const staged = await readFile(join(stagingDir, `${upload.tusId}.part`));
    expect(staged.equals(chunkA)).toBe(true);
    expect(await service.getOffset(upload.tusId)).toBe(chunkA.length);
  });

  it('lets an in-flight chunk finish before a cancel removes the staging file', async () => {
    const chunk = patternBytes(800);
    const upload = await service.createUpload({
      editId: EDIT_ID,
      userId: USER_ID,
      bytesExpected: chunk.length * 2,
    });

    let releaseAppend!: () => void;
    const holdAppend = new Promise<void>((resolve) => {
      releaseAppend = resolve;
    });
    let firstPieceWritten!: () => void;
    const firstPieceInFlight = new Promise<void>((resolve) => {
      firstPieceWritten = resolve;
    });
    async function* gatedChunk(): AsyncGenerator<Uint8Array> {
      yield chunk.subarray(0, 400);
      firstPieceWritten();
      await holdAppend;
      yield chunk.subarray(400);
    }

    const append = service.appendChunk(upload.tusId, 0, gatedChunk());
    await firstPieceInFlight;
    const cancel = service.cancelUpload(upload.tusId);
    // The cancel waits for the chunk in flight instead of unlinking the file
    // under a write that already passed its checks.
    expect(await Promise.race([cancel.then(() => 'finished'), Promise.resolve('waiting')])).toBe(
      'waiting',
    );
    releaseAppend();

    // The chunk completes as a whole, then the cancel unlinks the file; the
    // next chunk is refused because the session is cancelled.
    expect((await append).bytesReceived).toBe(chunk.length);
    expect((await cancel).state).toBe('cancelled');
    await expect(stat(join(stagingDir, `${upload.tusId}.part`))).rejects.toThrow();
    expect(
      (
        await thrownFinding(() =>
          service.appendChunk(upload.tusId, chunk.length, patternBytes(1, 5)),
        )
      ).code,
    ).toBe('CR-E9619');
  });

  it('refuses a chunk whose checksum disagrees as CR-E9616 and writes nothing', async () => {
    const upload = await service.createUpload({
      editId: EDIT_ID,
      userId: USER_ID,
      bytesExpected: 100,
    });
    const chunk = patternBytes(40);
    const failure = await thrownFinding(() =>
      service.appendChunk(upload.tusId, 0, chunk, {
        algorithm: 'sha1',
        digestBase64: sha1Base64Of(patternBytes(40, 99)),
      }),
    );
    expect(failure.code).toBe('CR-E9616');
    expect(await service.getOffset(upload.tusId)).toBe(0);
    expect((await stat(join(stagingDir, `${upload.tusId}.part`))).size).toBe(0);

    // The same chunk with its true checksum lands cleanly afterwards.
    const accepted = await service.appendChunk(upload.tusId, 0, chunk, {
      algorithm: 'sha1',
      digestBase64: sha1Base64Of(chunk),
    });
    expect(accepted.bytesReceived).toBe(40);
  });

  it('refuses a chunk that crosses the declared length as CR-E9617', async () => {
    const upload = await service.createUpload({
      editId: EDIT_ID,
      userId: USER_ID,
      bytesExpected: 50,
    });
    const failure = await thrownFinding(() =>
      service.appendChunk(upload.tusId, 0, patternBytes(51)),
    );
    expect(failure.code).toBe('CR-E9617');
    expect(await service.getOffset(upload.tusId)).toBe(0);
  });

  it('refuses more chunks after completion as CR-E9619', async () => {
    const upload = await service.createUpload({
      editId: EDIT_ID,
      userId: USER_ID,
      bytesExpected: 10,
    });
    await service.appendChunk(upload.tusId, 0, patternBytes(10));
    const failure = await thrownFinding(() =>
      service.appendChunk(upload.tusId, 10, patternBytes(1)),
    );
    expect(failure.code).toBe('CR-E9619');
  });

  it('reports an unknown tus session as CR-E9614', async () => {
    const missing = '00000000-0000-4000-8000-0000000000ff';
    expect((await thrownFinding(() => service.getOffset(missing))).code).toBe('CR-E9614');
    expect((await thrownFinding(() => service.appendChunk(missing, 0, patternBytes(1)))).code).toBe(
      'CR-E9614',
    );
    expect((await thrownFinding(() => service.cancelUpload(missing))).code).toBe('CR-E9614');
  });

  it('cancels an upload, removes its staging file and refuses later chunks', async () => {
    const upload = await service.createUpload({
      editId: EDIT_ID,
      userId: USER_ID,
      bytesExpected: 100,
    });
    await service.appendChunk(upload.tusId, 0, patternBytes(30));

    const cancelled = await service.cancelUpload(upload.tusId);
    expect(cancelled.state).toBe('cancelled');
    await expect(stat(join(stagingDir, `${upload.tusId}.part`))).rejects.toThrow();
    expect(
      (await thrownFinding(() => service.appendChunk(upload.tusId, 30, patternBytes(10)))).code,
    ).toBe('CR-E9619');
  });

  it('refuses admission past the disk reserve as CR-E9613 and records nothing', async () => {
    const guarding = new UploadService(media, new InMemoryUploadStore(), {
      stagingDir,
      diskSpace: disk,
      diskReserveBytes: 100,
      queuedOutputBytes: () => Promise.resolve(300),
    });
    disk.free = 1000;

    // 1000 free - 100 reserve - 300 queued leaves 600: 601 does not fit.
    const failure = await thrownFinding(() =>
      guarding.createUpload({ editId: EDIT_ID, userId: USER_ID, bytesExpected: 601 }),
    );
    expect(failure.code).toBe('CR-E9613');
    expect(failure.data?.reserveBytes).toBe(100);
    expect(failure.data?.freeBytes).toBe(1000);

    const admitted = await guarding.createUpload({
      editId: EDIT_ID,
      userId: USER_ID,
      bytesExpected: 600,
    });
    expect(admitted.state).toBe('receiving');
  });

  it('counts live uploads and serializes concurrent declarations', async () => {
    const store = new InMemoryUploadStore();
    const guarding = new UploadService(media, store, {
      stagingDir,
      diskSpace: disk,
      diskReserveBytes: 100,
    });
    // 900 bytes stay above the reserve: 700 and 300 fit alone, but the
    // two declared together cross it while neither has written a byte.
    disk.free = 1000;
    const outcomes = await Promise.allSettled([
      guarding.createUpload({ editId: EDIT_ID, userId: USER_ID, bytesExpected: 700 }),
      guarding.createUpload({ editId: EDIT_ID, userId: USER_ID, bytesExpected: 300 }),
    ]);

    const admitted = outcomes.flatMap((outcome) =>
      outcome.status === 'fulfilled' ? [outcome.value] : [],
    );
    expect(admitted).toHaveLength(1);
    const admittedBytes = admitted[0]?.bytesExpected ?? 0;
    expect([700, 300]).toContain(admittedBytes);

    const refusal = outcomes.find((outcome) => outcome.status === 'rejected');
    if (refusal === undefined) {
      throw new Error('Expected exactly one declaration to be refused.');
    }
    const failure = findingOf(refusal.reason);
    expect(failure.code).toBe('CR-E9613');
    // The refusal charges the live upload's whole remaining declaration.
    expect(failure.data?.queuedOutputBytes).toBe(admittedBytes);

    // Only the admitted declaration holds a record, so no staging file or
    // row was left behind by the refused one.
    expect((await store.listReceiving()).map((record) => record.bytesExpected)).toEqual([
      admittedBytes,
    ]);
  });

  it('checks the media filesystem and charges both copies when promotion doubles them', async () => {
    const mediaDir = await mkdtemp(join(tmpdir(), 'cutwright-upload-media-root-'));
    const stagingDisk = new FakeDiskSpace();
    const mediaDisk = new FakeDiskSpace();
    try {
      // One volume: the staged original and the copy promotion writes
      // beside its content address exist together, so the declaration is
      // charged twice there.
      const shared = new UploadService(media, new InMemoryUploadStore(), {
        stagingDir,
        mediaRoot: mediaDir,
        diskSpace: stagingDisk,
        mediaDiskSpace: mediaDisk,
        sameFilesystem: () => Promise.resolve(true),
      });
      stagingDisk.free = 1000;
      const doubled = await thrownFinding(() =>
        shared.createUpload({ editId: EDIT_ID, userId: USER_ID, bytesExpected: 501 }),
      );
      expect(doubled.code).toBe('CR-E9613');
      expect(doubled.data?.incomingBytes).toBe(1002);
      const admitted = await shared.createUpload({
        editId: EDIT_ID,
        userId: USER_ID,
        bytesExpected: 500,
      });
      expect(admitted.state).toBe('receiving');

      // Two volumes: each one is checked for its own copy, so a media
      // volume without room refuses a declaration staging alone accepts.
      const split = new UploadService(media, new InMemoryUploadStore(), {
        stagingDir,
        mediaRoot: mediaDir,
        diskSpace: stagingDisk,
        mediaDiskSpace: mediaDisk,
        sameFilesystem: () => Promise.resolve(false),
      });
      stagingDisk.free = 10_000;
      mediaDisk.free = 500;
      const mediaFailure = await thrownFinding(() =>
        split.createUpload({ editId: EDIT_ID, userId: USER_ID, bytesExpected: 501 }),
      );
      expect(mediaFailure.code).toBe('CR-E9613');
      expect(mediaFailure.data?.freeBytes).toBe(500);
      const splitAdmitted = await split.createUpload({
        editId: EDIT_ID,
        userId: USER_ID,
        bytesExpected: 500,
      });
      expect(splitAdmitted.state).toBe('receiving');
    } finally {
      await rm(mediaDir, { recursive: true, force: true });
    }
  });

  it('holds no queue state for forged ids and drops it when a session ends', async () => {
    const tracking = new UploadService(media, new InMemoryUploadStore(), {
      stagingDir,
      diskSpace: disk,
    });
    expect(tracking.queuedSessionCount).toBe(0);

    // The URL can name any string. None of these may create an entry, or a
    // loop of requests would grow the per-session map without a bound.
    for (let index = 0; index < 20; index += 1) {
      const unknown = randomUUID();
      expect(
        (await thrownFinding(() => tracking.appendChunk(unknown, 0, patternBytes(1)))).code,
      ).toBe('CR-E9614');
    }
    for (const forged of ['not-a-uuid', '../../etc/passwd', '']) {
      expect(
        (await thrownFinding(() => tracking.appendChunk(forged, 0, patternBytes(1)))).code,
      ).toBe('CR-E9614');
      expect((await thrownFinding(() => tracking.cancelUpload(forged))).code).toBe('CR-E9614');
    }
    expect(tracking.queuedSessionCount).toBe(0);

    // A real session holds one entry while it receives, and the completed
    // session drops it in the call that finishes the upload.
    const upload = await tracking.createUpload({
      editId: EDIT_ID,
      userId: USER_ID,
      bytesExpected: 10,
    });
    await tracking.appendChunk(upload.tusId, 0, patternBytes(4));
    expect(tracking.queuedSessionCount).toBe(1);
    const finished = await tracking.appendChunk(upload.tusId, 4, patternBytes(6, 3));
    expect(finished.state).toBe('complete');
    expect(tracking.queuedSessionCount).toBe(0);

    const cancelled = await tracking.createUpload({
      editId: EDIT_ID,
      userId: USER_ID,
      bytesExpected: 10,
    });
    await tracking.cancelUpload(cancelled.tusId);
    expect(tracking.queuedSessionCount).toBe(0);
  });

  it('refuses a tus session owned by another account as CR-E9614', async () => {
    const upload = await service.createUpload({
      editId: EDIT_ID,
      userId: USER_ID,
      bytesExpected: 100,
    });

    const intruder = { id: '00000000-0000-4000-8000-0000000000cc', isAdmin: false };
    expect((await thrownFinding(() => service.getOwnedUpload(upload.tusId, intruder))).code).toBe(
      'CR-E9614',
    );
    // The owner and an admin both see the record.
    expect((await service.getOwnedUpload(upload.tusId, { id: USER_ID, isAdmin: false })).id).toBe(
      upload.id,
    );
    expect((await service.getOwnedUpload(upload.tusId, { ...intruder, isAdmin: true })).id).toBe(
      upload.id,
    );
  });

  it('keeps the stored bytes readable through the media store after finalizing', async () => {
    const content = Buffer.concat([patternBytes(36, 5), patternBytes(64, 3)]);
    const upload = await service.createUpload({
      editId: EDIT_ID,
      userId: USER_ID,
      bytesExpected: content.length,
    });
    const finished = await service.appendChunk(upload.tusId, 0, content);
    const stored = finished.mediaSha256;
    expect(stored).not.toBeNull();
    if (stored === null) {
      throw new Error('A completed upload must name its media object.');
    }
    const again = await media.readRange(stored, 0, content.length);
    expect(Buffer.from(again).equals(content)).toBe(true);
    // And byte-exact on disk at the content address.
    const object = await media.get(stored);
    expect(object).toBeDefined();
    if (object !== undefined) {
      expect((await readFile(join(root, object.path))).equals(content)).toBe(true);
    }
  });
});

describe('FileUploadStore across a restart', () => {
  it('resumes an in-flight tus session from the persisted record and sweeps orphans', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-upload-restart-'));
    const stagingDir = join(directory, 'staging');
    const filesPath = join(directory, 'uploads.json');
    const media = new LocalDiskMediaStore(join(directory, 'media'));
    const disk = new FakeDiskSpace();
    const makeService = (): UploadService =>
      new UploadService(media, new FileUploadStore(filesPath, { stagingDir }), {
        stagingDir,
        diskSpace: disk,
      });

    const chunkA = patternBytes(400);
    const chunkB = patternBytes(600, 41);
    const whole = Buffer.concat([chunkA, chunkB]);
    const first = makeService();
    const upload = await first.createUpload({
      editId: EDIT_ID,
      userId: USER_ID,
      bytesExpected: whole.length,
    });
    await first.appendChunk(upload.tusId, 0, chunkA);
    // Debris from an older crashed process: an orphan staged file and
    // a receiving record whose staged file is gone.
    await writeFile(join(stagingDir, 'orphan-session.part'), 'leftover');
    const lostStore = new FileUploadStore(filesPath, { stagingDir });
    const lost = await lostStore.create({
      id: randomUUID(),
      editId: EDIT_ID,
      userId: USER_ID,
      tusId: randomUUID(),
      bytesExpected: 10,
      bytesReceived: 0,
      mediaSha256: null,
      state: 'receiving',
      createdAt: new Date(),
    });
    expect(lost.state).toBe('receiving');

    // Restart: a fresh service over the same files sees the session,
    // removes the orphan, and fails the record with no staged bytes.
    const restarted = makeService();
    expect(await restarted.getOffset(upload.tusId)).toBe(chunkA.length);
    await expect(stat(join(stagingDir, 'orphan-session.part'))).rejects.toThrow();
    const lostAfter = await new FileUploadStore(filesPath, { stagingDir }).getByTusId(lost.tusId);
    expect(lostAfter?.state).toBe('failed');

    const finished = await restarted.appendChunk(upload.tusId, chunkA.length, chunkB);
    expect(finished.state).toBe('complete');
    expect(finished.mediaSha256).toBe(sha256Of(whole));
    await rm(directory, { recursive: true, force: true });
  });

  it('completes a promotion that stored media and deleted staging before the record committed', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-upload-crash-'));
    const stagingDir = join(directory, 'staging');
    const filesPath = join(directory, 'uploads.json');
    const mediaRoot = join(directory, 'media');
    const disk = new FakeDiskSpace();
    const media = new LocalDiskMediaStore(mediaRoot);
    const inner = new FileUploadStore(filesPath, { stagingDir });
    const crashing: UploadStore = {
      create: (record) => inner.create(record),
      getByTusId: (tusId) => inner.getByTusId(tusId),
      getById: (id) => inner.getById(id),
      listForEdit: (editId) => inner.listForEdit(editId),
      listReceiving: () => inner.listReceiving(),
      update: async (tusId, patch) => {
        if (patch.state === 'complete') {
          throw new Error('simulated process exit before upload commit');
        }
        return inner.update(tusId, patch);
      },
    };
    const first = new UploadService(media, crashing, { stagingDir, diskSpace: disk });
    const content = patternBytes(500);
    const upload = await first.createUpload({
      editId: EDIT_ID,
      userId: USER_ID,
      bytesExpected: content.length,
    });
    await expect(first.appendChunk(upload.tusId, 0, content)).rejects.toThrow(
      'simulated process exit before upload commit',
    );
    // The exact reviewed crash window: media stored and staging gone,
    // upload record still receiving with its persisted hash intent.
    const beforeRestart = await inner.getByTusId(upload.tusId);
    expect(beforeRestart?.state).toBe('receiving');
    expect(beforeRestart?.mediaSha256).toBe(sha256Of(content));
    await expect(stat(join(stagingDir, `${upload.tusId}.part`))).rejects.toThrow();
    expect((await media.get(sha256Of(content)))?.refCount).toBe(1);

    // Restart over the same files: the sweep completes the upload instead
    // of marking it failed, and the media stays readable with one reference.
    const restarted = new UploadService(
      new LocalDiskMediaStore(mediaRoot),
      new FileUploadStore(filesPath, { stagingDir }),
      { stagingDir, diskSpace: disk },
    );
    const recovered = await restarted.getUpload(upload.tusId);
    expect(recovered.state).toBe('complete');
    expect(recovered.mediaSha256).toBe(sha256Of(content));
    const recoveredMedia = new LocalDiskMediaStore(mediaRoot);
    expect((await recoveredMedia.get(sha256Of(content)))?.refCount).toBe(1);
    const storedBytes = await recoveredMedia.readRange(sha256Of(content), 0, content.length);
    expect(Buffer.from(storedBytes).equals(content)).toBe(true);
    await rm(directory, { recursive: true, force: true });
  });

  it('persists every record when creates land in parallel', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-upload-parallel-'));
    const filesPath = join(directory, 'uploads.json');
    const store = new FileUploadStore(filesPath, { stagingDir: join(directory, 'staging') });
    const tusIds = Array.from({ length: 12 }, () => randomUUID());
    // Parallel creates race their record-file writes; serialized
    // persists mean the file a restart reads holds all twelve.
    await Promise.all(
      tusIds.map((tusId) =>
        store.create({
          id: randomUUID(),
          editId: EDIT_ID,
          userId: USER_ID,
          tusId,
          bytesExpected: 10,
          bytesReceived: 0,
          mediaSha256: null,
          state: 'receiving',
          createdAt: new Date(),
        }),
      ),
    );
    const restarted = new FileUploadStore(filesPath, {
      stagingDir: join(directory, 'staging'),
    });
    for (const tusId of tusIds) {
      expect(await restarted.getByTusId(tusId)).toBeDefined();
    }
    await rm(directory, { recursive: true, force: true });
  });

  it('fails loudly with CR-E9618 on corrupt records and leaves staged bytes untouched', async () => {
    for (const corruptText of ['[{"tusId": "broken', '{"records": []}']) {
      const directory = await mkdtemp(join(tmpdir(), 'cutwright-upload-corrupt-'));
      const stagingDir = join(directory, 'staging');
      const filesPath = join(directory, 'uploads.json');
      await mkdir(stagingDir, { recursive: true });
      const tusId = randomUUID();
      const partPath = join(stagingDir, `${tusId}.part`);
      await writeFile(partPath, 'resumable-bytes');
      await writeFile(filesPath, corruptText);

      const store = new FileUploadStore(filesPath, { stagingDir });
      const expected = await thrownFinding(() => store.listReceiving());
      expect(expected.code).toBe('CR-E9618');
      // The sweep must not delete staged bytes against the empty
      // record set a silent fallback would have produced.
      await expect(readFile(partPath, 'utf8')).resolves.toBe('resumable-bytes');
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('fails loudly with CR-E9618 when the records path is unreadable and keeps staged bytes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cutwright-upload-unreadable-'));
    const stagingDir = join(directory, 'staging');
    const filesPath = join(directory, 'uploads.json');
    await mkdir(stagingDir, { recursive: true });
    // A directory at the records path makes readFile fail with EISDIR,
    // a non-ENOENT read error that must not look like an empty store.
    await mkdir(filesPath);
    const tusId = randomUUID();
    const partPath = join(stagingDir, `${tusId}.part`);
    await writeFile(partPath, 'resumable-bytes');

    const store = new FileUploadStore(filesPath, { stagingDir });
    const expected = await thrownFinding(() => store.listReceiving());
    expect(expected.code).toBe('CR-E9618');
    await expect(readFile(partPath, 'utf8')).resolves.toBe('resumable-bytes');
    await rm(directory, { recursive: true, force: true });
  });
});
