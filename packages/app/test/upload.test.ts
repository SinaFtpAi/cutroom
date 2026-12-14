import { describe, expect, it } from 'vitest';

import type { KeyValueStorage } from '../src/session/session.js';
import {
  UPLOAD_CHUNK_BYTES,
  UploadAbortedError,
  clearUploadRecord,
  formatUploadSpeed,
  loadUploadRecord,
  planChunkRanges,
  saveUploadRecord,
  uploadFileResumable,
  uploadFingerprint,
  uploadPercent,
  uploadStorageKey,
} from '../src/upload/upload.js';
import type { UploadFileInfo, UploadProgress, UploadTransport } from '../src/upload/upload.js';

/**
 * Resumable upload rules (task P10.02): chunks plan in order, an
 * interrupted upload resumes from the server offset (tus HEAD), a
 * pause aborts cleanly, and a server offset that disagrees with the
 * bytes sent is an error, never silent progress.
 */

/**
 * A fake tus transport that records calls and can be told where to stop.
 *
 * @param options - Scripted behaviour: the offset HEAD reports, and
 * patches that fail with the given error on the given call number.
 * @returns The transport and the calls it received.
 */
function fakeTransport(options: {
  headOffset?: number;
  failPatchOnCall?: number;
  wrongOffsetOnCall?: number;
}): {
  transport: UploadTransport;
  calls: { kind: string; offset: number; length: number }[];
} {
  const calls: { kind: string; offset: number; length: number }[] = [];
  let patchCalls = 0;
  const transport: UploadTransport = {
    create: () => {
      calls.push({ kind: 'create', offset: 0, length: 0 });
      return Promise.resolve('https://factory.example.test/api/uploads/tus/tus-1');
    },
    head: (uploadUrl) => {
      calls.push({ kind: 'head', offset: 0, length: 0 });
      expect(uploadUrl).toContain('tus-1');
      return Promise.resolve(options.headOffset ?? 0);
    },
    patch: (_uploadUrl, offset, chunk) => {
      patchCalls += 1;
      calls.push({ kind: 'patch', offset, length: chunk.length });
      if (patchCalls === options.failPatchOnCall) {
        return Promise.reject(new Error('connection dropped'));
      }
      const nextOffset =
        patchCalls === options.wrongOffsetOnCall ? offset + 1 : offset + chunk.length;
      return Promise.resolve(nextOffset);
    },
  };
  return { transport, calls };
}

/**
 * Reads a chunk range out of a byte array that stands in for the file.
 *
 * @param data - The whole file bytes.
 * @returns A chunk reader over those bytes.
 */
function chunkReader(data: Uint8Array): (offset: number, length: number) => Promise<Uint8Array> {
  return (offset, length) => Promise.resolve(data.slice(offset, offset + length));
}

const FILE: UploadFileInfo = { name: 'shoot.mov', size: 250, lastModified: 1_700_000_000_000 };
const DATA = new Uint8Array(250).fill(7);

describe('planChunkRanges', () => {
  it('plans consecutive ranges that cover the file exactly', () => {
    expect(planChunkRanges(250, 100)).toEqual([
      { offset: 0, length: 100 },
      { offset: 100, length: 100 },
      { offset: 200, length: 50 },
    ]);
    expect(planChunkRanges(200, 100)).toEqual([
      { offset: 0, length: 100 },
      { offset: 100, length: 100 },
    ]);
  });

  it('plans no ranges for an empty file', () => {
    expect(planChunkRanges(0, 100)).toEqual([]);
  });

  it('rejects a non-positive chunk size or a negative size', () => {
    expect(() => planChunkRanges(10, 0)).toThrow(RangeError);
    expect(() => planChunkRanges(10, -1)).toThrow(RangeError);
    expect(() => planChunkRanges(-1, 100)).toThrow(RangeError);
  });

  it('uses a chunk size that fits phone memory', () => {
    expect(UPLOAD_CHUNK_BYTES).toBeGreaterThanOrEqual(256 * 1024);
    expect(UPLOAD_CHUNK_BYTES).toBeLessThanOrEqual(8 * 1024 * 1024);
  });
});

describe('uploadPercent', () => {
  it('rounds to a whole percent and clamps to 0 to 100', () => {
    expect(uploadPercent(0, 250)).toBe(0);
    expect(uploadPercent(125, 250)).toBe(50);
    expect(uploadPercent(999, 250)).toBe(100);
    expect(uploadPercent(10, 0)).toBe(100);
  });
});

describe('uploadFingerprint and storage records', () => {
  const storage = (): KeyValueStorage & { map: Map<string, string> } => {
    const map = new Map<string, string>();
    return {
      map,
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => {
        map.set(key, value);
      },
      removeItem: (key) => {
        map.delete(key);
      },
    };
  };

  it('names a file by name, size and modification time', () => {
    expect(uploadFingerprint(FILE)).toBe('shoot.mov:250:1700000000000');
    expect(uploadFingerprint({ ...FILE, size: 251 })).not.toBe(uploadFingerprint(FILE));
  });

  it('round-trips the resume record for one edit and clears it', () => {
    const store = storage();
    const key = uploadStorageKey(uploadFingerprint(FILE));
    expect(loadUploadRecord(store, key)).toBeUndefined();
    saveUploadRecord(store, key, {
      uploadUrl: 'https://factory.example.test/api/uploads/tus/tus-1',
      editId: 'edit-1',
    });
    expect(loadUploadRecord(store, key)).toEqual({
      uploadUrl: 'https://factory.example.test/api/uploads/tus/tus-1',
      editId: 'edit-1',
    });
    clearUploadRecord(store, key);
    expect(loadUploadRecord(store, key)).toBeUndefined();
  });

  it('treats a corrupt stored record as no record', () => {
    const store = storage();
    const key = uploadStorageKey(uploadFingerprint(FILE));
    store.setItem(key, 'not json');
    expect(loadUploadRecord(store, key)).toBeUndefined();
    store.setItem(key, JSON.stringify({ uploadUrl: 3 }));
    expect(loadUploadRecord(store, key)).toBeUndefined();
  });
});

describe('formatUploadSpeed', () => {
  it('formats bytes per second in a readable unit', () => {
    expect(formatUploadSpeed(512, 'en')).toContain('512');
    expect(formatUploadSpeed(2 * 1024 * 1024, 'en')).toContain('2');
    expect(formatUploadSpeed(1536 * 1024, 'en')).toMatch(/1\.5/);
  });

  it('uses Persian digits in Persian', () => {
    expect(formatUploadSpeed(512, 'fa')).toContain('۵۱۲');
  });
});

describe('uploadFileResumable', () => {
  it('creates the upload and patches every chunk in order', async () => {
    const { transport, calls } = fakeTransport({});
    const progress: UploadProgress[] = [];
    const result = await uploadFileResumable({
      file: FILE,
      editId: 'edit-1',
      chunkSize: 100,
      transport,
      readChunk: chunkReader(DATA),
      onProgress: (entry) => {
        progress.push(entry);
      },
    });
    expect(result).toEqual({
      uploadUrl: 'https://factory.example.test/api/uploads/tus/tus-1',
      bytesSent: 250,
    });
    expect(calls).toEqual([
      { kind: 'create', offset: 0, length: 0 },
      { kind: 'patch', offset: 0, length: 100 },
      { kind: 'patch', offset: 100, length: 100 },
      { kind: 'patch', offset: 200, length: 50 },
    ]);
    expect(progress.map((entry) => entry.bytesSent)).toEqual([100, 200, 250]);
  });

  it('resumes from the server offset instead of restarting', async () => {
    const { transport, calls } = fakeTransport({ headOffset: 100 });
    const result = await uploadFileResumable({
      file: FILE,
      editId: 'edit-1',
      chunkSize: 100,
      transport,
      readChunk: chunkReader(DATA),
      resumeUrl: 'https://factory.example.test/api/uploads/tus/tus-1',
    });
    expect(result.bytesSent).toBe(250);
    expect(calls).toEqual([
      { kind: 'head', offset: 0, length: 0 },
      { kind: 'patch', offset: 100, length: 100 },
      { kind: 'patch', offset: 200, length: 50 },
    ]);
  });

  it('does not patch when the server already has the whole file', async () => {
    const { transport, calls } = fakeTransport({ headOffset: 250 });
    const result = await uploadFileResumable({
      file: FILE,
      editId: 'edit-1',
      chunkSize: 100,
      transport,
      readChunk: chunkReader(DATA),
      resumeUrl: 'https://factory.example.test/api/uploads/tus/tus-1',
    });
    expect(result.bytesSent).toBe(250);
    expect(calls.map((call) => call.kind)).toEqual(['head']);
  });

  it('stops with UploadAbortedError when the signal fires before a chunk', async () => {
    const { transport, calls } = fakeTransport({});
    const controller = new AbortController();
    const failure = await uploadFileResumable({
      file: FILE,
      editId: 'edit-1',
      chunkSize: 100,
      transport,
      readChunk: chunkReader(DATA),
      signal: controller.signal,
      onProgress: () => {
        controller.abort();
      },
    }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(failure).toBeInstanceOf(UploadAbortedError);
    expect(calls.filter((call) => call.kind === 'patch')).toHaveLength(1);
  });

  it('refuses a server offset beyond the file size', async () => {
    const { transport } = fakeTransport({ headOffset: 999 });
    await expect(
      uploadFileResumable({
        file: FILE,
        editId: 'edit-1',
        chunkSize: 100,
        transport,
        readChunk: chunkReader(DATA),
        resumeUrl: 'https://factory.example.test/api/uploads/tus/tus-1',
      }),
    ).rejects.toThrow(/offset/iu);
  });

  it('refuses a patch reply whose offset disagrees with the bytes sent', async () => {
    const { transport } = fakeTransport({ wrongOffsetOnCall: 1 });
    await expect(
      uploadFileResumable({
        file: FILE,
        editId: 'edit-1',
        chunkSize: 100,
        transport,
        readChunk: chunkReader(DATA),
      }),
    ).rejects.toThrow(/offset/iu);
  });

  it('creates an empty file upload with no patches', async () => {
    const { transport, calls } = fakeTransport({});
    const result = await uploadFileResumable({
      file: { name: 'empty.mov', size: 0, lastModified: 1 },
      editId: 'edit-1',
      chunkSize: 100,
      transport,
      readChunk: () => Promise.resolve(new Uint8Array(0)),
    });
    expect(result.bytesSent).toBe(0);
    expect(calls.map((call) => call.kind)).toEqual(['create']);
  });
});
