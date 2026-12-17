import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CutwrightError } from '@cutwright/core';

import {
  LocalDiskMediaStore,
  assertDiskAdmission,
  isSha256Hex,
  mediaPathFor,
  parseRangeHeader,
} from '../src/index.js';
import type { MediaMirror } from '../src/index.js';

/** The SHA-256 hex of `content`, computed independently of the store. */
function sha256Of(content: Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * Collects a byte stream into one buffer, so stream reads compare
 * byte-for-byte against the bytes that were stored.
 *
 * @param stream - The stream to drain.
 * @returns Every byte the stream produced.
 */
async function collect(stream: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of stream) {
    parts.push(Buffer.from(part));
  }
  return Buffer.concat(parts);
}

/** Runs a synchronous `action` and returns the finding code it throws. */
function thrownCodeSync(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    if (error instanceof CutwrightError) {
      return error.finding.code;
    }
    throw error;
  }
  throw new Error('Expected the action to throw, but it returned.');
}

/** Runs `action` and returns the finding code of the error it throws. */
async function thrownCode(action: () => Promise<unknown>): Promise<string> {
  try {
    await action();
  } catch (error) {
    if (error instanceof CutwrightError) {
      return error.finding.code;
    }
    throw error;
  }
  throw new Error('Expected the action to throw, but it resolved.');
}

/** Deterministic bytes: byte i is `(i * 31 + 7) mod 251`, so slices are recognisable. */
function patternBytes(length: number): Buffer {
  const bytes = Buffer.alloc(length);
  for (let index = 0; index < length; index += 1) {
    bytes[index] = (index * 31 + 7) % 251;
  }
  return bytes;
}

describe('content addressing', () => {
  it('places a hash at sha256/aa/bb/<hash>', () => {
    const hash = 'ab'.repeat(32);
    expect(mediaPathFor(hash)).toBe(`sha256/ab/ab/${hash}`);
    const other = `00${'cd'.repeat(31)}`;
    expect(mediaPathFor(other)).toBe(`sha256/00/cd/${other}`);
  });

  it('accepts only 64 lowercase hex characters as a hash', () => {
    expect(isSha256Hex('a1'.repeat(32))).toBe(true);
    expect(isSha256Hex('A1'.repeat(32))).toBe(false);
    expect(isSha256Hex('a1'.repeat(31))).toBe(false);
    expect(isSha256Hex('g1'.repeat(32))).toBe(false);
    expect(isSha256Hex('')).toBe(false);
  });
});

describe('Range header parsing', () => {
  it('parses a closed, open-ended and suffix range', () => {
    expect(parseRangeHeader('bytes=2-5', 10)).toEqual({ start: 2, endExclusive: 6 });
    expect(parseRangeHeader('bytes=3-', 10)).toEqual({ start: 3, endExclusive: 10 });
    expect(parseRangeHeader('bytes=-4', 10)).toEqual({ start: 6, endExclusive: 10 });
    expect(parseRangeHeader('bytes=-50', 10)).toEqual({ start: 0, endExclusive: 10 });
  });

  it('clamps the end to the object size', () => {
    expect(parseRangeHeader('bytes=9-100', 10)).toEqual({ start: 9, endExclusive: 10 });
  });

  it('refuses ranges that start at or past the end as CR-E9611', () => {
    expect(thrownCodeSync(() => parseRangeHeader('bytes=10-', 10))).toBe('CR-E9611');
    expect(thrownCodeSync(() => parseRangeHeader('bytes=10-20', 10))).toBe('CR-E9611');
    expect(thrownCodeSync(() => parseRangeHeader('bytes=-0', 10))).toBe('CR-E9611');
    expect(thrownCodeSync(() => parseRangeHeader('bytes=0-', 0))).toBe('CR-E9611');
  });

  it('refuses malformed and multi-range headers as CR-E9612', () => {
    for (const header of ['bytes=abc', 'items=0-1', 'bytes=0-1,3-4', 'bytes=5-2', 'bytes=-', '']) {
      expect(
        thrownCodeSync(() => parseRangeHeader(header, 10)),
        header,
      ).toBe('CR-E9612');
    }
  });
});

describe('disk admission', () => {
  it('admits an upload that lands exactly on the reserve line', () => {
    expect(() => {
      assertDiskAdmission({
        freeBytes: 1000,
        reserveBytes: 100,
        incomingBytes: 600,
        queuedOutputBytes: 300,
      });
    }).not.toThrow();
  });

  it('refuses one byte past the reserve line as CR-E9613', () => {
    const code = thrownCodeSync(() => {
      assertDiskAdmission({
        freeBytes: 1000,
        reserveBytes: 100,
        incomingBytes: 601,
        queuedOutputBytes: 300,
      });
    });
    expect(code).toBe('CR-E9613');
  });

  it('counts queued jobs output estimates against the reserve', () => {
    const code = thrownCodeSync(() => {
      assertDiskAdmission({
        freeBytes: 1000,
        reserveBytes: 100,
        incomingBytes: 100,
        queuedOutputBytes: 801,
      });
    });
    expect(code).toBe('CR-E9613');
  });
});

describe('LocalDiskMediaStore', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'cutwright-media-'));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('stores bytes once at their content address, byte-exact', async () => {
    const store = new LocalDiskMediaStore(root);
    const content = patternBytes(4096);
    const record = await store.putBytes(content, 'video/quicktime');

    expect(record.sha256).toBe(sha256Of(content));
    expect(record.bytes).toBe(content.length);
    expect(record.mime).toBe('video/quicktime');
    expect(record.refCount).toBe(1);
    expect(record.path).toBe(mediaPathFor(record.sha256));

    const onDisk = await readFile(join(root, record.path));
    expect(onDisk.equals(content)).toBe(true);
    expect(await store.get(record.sha256)).toEqual(record);
    expect(await store.totalBytes()).toBe(content.length);
  });

  it('deduplicates a second store of the same bytes and counts both references', async () => {
    const store = new LocalDiskMediaStore(root);
    const content = patternBytes(1024);
    const first = await store.putBytes(content, 'video/quicktime');
    const second = await store.putBytes(content, 'video/quicktime');

    expect(second.sha256).toBe(first.sha256);
    expect(second.refCount).toBe(2);
    expect(await store.totalBytes()).toBe(content.length);
    // Exactly one object file exists under the root.
    const shard = await readdir(
      join(root, 'sha256', first.sha256.slice(0, 2), first.sha256.slice(2, 4)),
    );
    expect(shard).toEqual([first.sha256]);
  });

  it('releases references and deletes the object at zero', async () => {
    const store = new LocalDiskMediaStore(root);
    const record = await store.putBytes(patternBytes(64), 'application/octet-stream');
    await store.putBytes(patternBytes(64), 'application/octet-stream');
    const filePath = join(root, record.path);

    await store.release(record.sha256);
    expect((await store.get(record.sha256))?.refCount).toBe(1);
    await stat(filePath);

    await store.release(record.sha256);
    expect(await store.get(record.sha256)).toBeUndefined();
    await expect(stat(filePath)).rejects.toThrow();
    expect(await thrownCode(async () => store.release(record.sha256))).toBe('CR-E9610');
  });

  it('promotes a staged file by hashing it, and refuses a size mismatch', async () => {
    const store = new LocalDiskMediaStore(root);
    const content = patternBytes(2048);
    const stagedPath = join(root, 'staged.part');
    await writeFile(stagedPath, content);

    const record = await store.putFile(stagedPath, content.length, 'video/quicktime');
    expect(record.sha256).toBe(sha256Of(content));
    expect((await readFile(join(root, record.path))).equals(content)).toBe(true);

    const badPath = join(root, 'bad.part');
    await writeFile(badPath, content);
    expect(
      await thrownCode(async () => store.putFile(badPath, content.length + 1, 'video/quicktime')),
    ).toBe('CR-E9617');
  });

  it('reads byte-exact ranges, whole and sliced', async () => {
    const store = new LocalDiskMediaStore(root);
    const content = patternBytes(1000);
    const record = await store.putBytes(content, 'application/octet-stream');

    expect(
      Buffer.from(await store.readRange(record.sha256, 0, content.length)).equals(content),
    ).toBe(true);
    expect(
      Buffer.from(await store.readRange(record.sha256, 10, 20)).equals(content.subarray(10, 20)),
    ).toBe(true);
    expect(
      Buffer.from(await store.readRange(record.sha256, 990, 1000)).equals(content.subarray(990)),
    ).toBe(true);
    expect(
      (await collect(await store.openRange(record.sha256, 100, 200))).equals(
        content.subarray(100, 200),
      ),
    ).toBe(true);
    expect(await thrownCode(async () => store.readRange(record.sha256, 0, 1001))).toBe('CR-E9611');
    expect(await thrownCode(async () => store.readRange('0'.repeat(64), 0, 1))).toBe('CR-E9610');
  });

  it('mirrors every stored object to the configured backends', async () => {
    const mirrored: { sha256: string; bytes: Buffer }[] = [];
    const mirror: MediaMirror = {
      name: 'backup-drive',
      mirror: async (record, readBytes) => {
        mirrored.push({ sha256: record.sha256, bytes: Buffer.from(await readBytes()) });
      },
    };
    const store = new LocalDiskMediaStore(root, { mirrors: [mirror] });
    const content = patternBytes(512);
    const record = await store.putBytes(content, 'video/quicktime');

    expect(mirrored).toHaveLength(1);
    expect(mirrored[0]?.sha256).toBe(record.sha256);
    expect(mirrored[0]?.bytes.equals(content)).toBe(true);
  });

  it('surfaces a mirror failure as CR-E9618, keeps the primary bytes and counts no reference', async () => {
    let backupOffline = true;
    const mirrored: Buffer[] = [];
    const mirror: MediaMirror = {
      name: 'full-backup-drive',
      mirror: async (_record, readBytes) => {
        if (backupOffline) {
          throw new Error('no space left on device');
        }
        mirrored.push(Buffer.from(await readBytes()));
      },
    };
    const store = new LocalDiskMediaStore(root, { mirrors: [mirror] });
    const content = patternBytes(128);
    expect(await thrownCode(async () => store.putBytes(content, 'video/quicktime'))).toBe(
      'CR-E9618',
    );
    // The primary copy is at its content address, but no reference was
    // counted, so the retry below cannot inflate the count.
    expect(await store.get(sha256Of(content))).toBeUndefined();
    expect((await readFile(join(root, mediaPathFor(sha256Of(content))))).equals(content)).toBe(
      true,
    );

    // Storing the same bytes again re-mirrors the object and counts once.
    backupOffline = false;
    const record = await store.putBytes(content, 'video/quicktime');
    expect(record.refCount).toBe(1);
    expect(mirrored).toHaveLength(1);
    expect(mirrored[0]?.equals(content)).toBe(true);
  });

  it('keeps the staged file when a mirror fails so putFile can be retried', async () => {
    let backupOffline = true;
    const mirror: MediaMirror = {
      name: 'backup-drive',
      mirror: () => (backupOffline ? Promise.reject(new Error('offline')) : Promise.resolve()),
    };
    const store = new LocalDiskMediaStore(root, { mirrors: [mirror] });
    const content = patternBytes(256);
    const stagedPath = join(root, 'retry.part');
    await writeFile(stagedPath, content);

    expect(
      await thrownCode(async () => store.putFile(stagedPath, content.length, 'video/mp4')),
    ).toBe('CR-E9618');
    // The staged copy survives, so the upload's retried finalize can store it
    // again without counting a reference for the failed attempt.
    expect((await readFile(stagedPath)).equals(content)).toBe(true);
    expect(await store.get(sha256Of(content))).toBeUndefined();

    backupOffline = false;
    const record = await store.putFile(stagedPath, content.length, 'video/mp4');
    expect(record.refCount).toBe(1);
    await expect(stat(stagedPath)).rejects.toThrow();
  });

  it('does not double-count a retried promotion with the same upload reference id', async () => {
    const store = new LocalDiskMediaStore(root);
    const content = patternBytes(256);
    const firstPath = join(root, 'first.part');
    const secondPath = join(root, 'second.part');
    await writeFile(firstPath, content);
    await writeFile(secondPath, content);
    const first = await store.putFile(firstPath, content.length, 'video/mp4', {
      referenceId: 'upload-session-1',
    });
    expect(first.refCount).toBe(1);
    const retry = await store.putFile(secondPath, content.length, 'video/mp4', {
      referenceId: 'upload-session-1',
    });
    expect(retry.refCount).toBe(1);
    await expect(stat(secondPath)).rejects.toThrow();
    // A different upload of the same bytes still counts its own reference.
    const thirdPath = join(root, 'third.part');
    await writeFile(thirdPath, content);
    const other = await store.putFile(thirdPath, content.length, 'video/mp4', {
      referenceId: 'upload-session-2',
    });
    expect(other.refCount).toBe(2);
    // The dedupe survives a restart through the persisted index.
    expect((await new LocalDiskMediaStore(root).get(first.sha256))?.refCount).toBe(2);
  });

  it('keeps completed objects playable across a restart (fresh store, same root)', async () => {
    const content = patternBytes(512);
    const hash = sha256Of(content);
    const first = new LocalDiskMediaStore(root);
    await first.putBytes(content, 'video/mp4');
    const again = await first.putBytes(content, 'video/mp4');
    expect(again.refCount).toBe(2);

    // A server restart is a new store over the same root: metadata
    // and refcounts must come back from disk, not process memory.
    const restarted = new LocalDiskMediaStore(root);
    const found = await restarted.get(hash);
    expect(found?.refCount).toBe(2);
    expect(found?.mime).toBe('video/mp4');
    expect(found?.bytes).toBe(content.length);
    expect(
      Buffer.from(await restarted.readRange(hash, 10, 20)).equals(content.subarray(10, 20)),
    ).toBe(true);

    await restarted.release(hash);
    const afterRelease = await new LocalDiskMediaStore(root).get(hash);
    expect(afterRelease?.refCount).toBe(1);
  });

  it('recovers objects restored as bare files without an index', async () => {
    const content = patternBytes(128);
    const hash = sha256Of(content);
    const objectDir = join(root, 'sha256', hash.slice(0, 2), hash.slice(2, 4));
    const { mkdir } = await import('node:fs/promises');
    await mkdir(objectDir, { recursive: true });
    await writeFile(join(objectDir, hash), content);

    const store = new LocalDiskMediaStore(root);
    const found = await store.get(hash);
    expect(found?.bytes).toBe(content.length);
    expect(found?.refCount).toBe(1);
    expect(Buffer.from(await store.readRange(hash, 0, content.length)).equals(content)).toBe(true);
    // The recovered index persists for the next start.
    const index = JSON.parse(await readFile(join(root, 'media-index.json'), 'utf8')) as {
      records: { sha256: string }[];
    };
    expect(index.records.map((row) => row.sha256)).toEqual([hash]);
  });
});
