import { describe, expect, it } from 'vitest';

import type { KeyValueStorage } from '../src/session/session.js';
import {
  TUS_RESUMABLE_VERSION,
  UPLOAD_CHUNK_BYTES,
  UploadAbortedError,
  UploadExpiredError,
  base64EncodeUtf8,
  browserUploadTransport,
  clearUploadRecord,
  createUploadRunRegistry,
  formatUploadSpeed,
  loadUploadRecord,
  planChunkRanges,
  resumeRecordForEdit,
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

  it('keeps the resume record for its own edit', () => {
    const store = storage();
    const key = uploadStorageKey(uploadFingerprint(FILE));
    saveUploadRecord(store, key, {
      uploadUrl: 'https://factory.example.test/api/uploads/tus/tus-1',
      editId: 'edit-1',
    });
    expect(resumeRecordForEdit(store, key, 'edit-1')).toEqual({
      uploadUrl: 'https://factory.example.test/api/uploads/tus/tus-1',
      editId: 'edit-1',
    });
    expect(loadUploadRecord(store, key)?.editId).toBe('edit-1');
  });

  it('clears and ignores a resume record saved for a different edit', () => {
    const store = storage();
    const key = uploadStorageKey(uploadFingerprint(FILE));
    saveUploadRecord(store, key, {
      uploadUrl: 'https://factory.example.test/api/uploads/tus/tus-1',
      editId: 'edit-1',
    });
    expect(resumeRecordForEdit(store, key, 'edit-2')).toBeUndefined();
    expect(loadUploadRecord(store, key)).toBeUndefined();
  });

  it('finds no resume record when none is stored', () => {
    const store = storage();
    const key = uploadStorageKey(uploadFingerprint(FILE));
    expect(resumeRecordForEdit(store, key, 'edit-1')).toBeUndefined();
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

  it('starts a fresh upload when the stored resume URL is gone on the server', async () => {
    // HEAD on a dead tus URL answers 404 or 410. The loop must forget
    // the stale record and create a new upload from byte zero instead
    // of failing on every resume attempt forever.
    const { transport, calls } = fakeTransport({});
    const expiredTransport: UploadTransport = {
      ...transport,
      head: () => {
        calls.push({ kind: 'head', offset: 0, length: 0 });
        return Promise.reject(new UploadExpiredError(404));
      },
    };
    const events: string[] = [];
    const result = await uploadFileResumable({
      file: FILE,
      editId: 'edit-1',
      chunkSize: 100,
      transport: expiredTransport,
      readChunk: chunkReader(DATA),
      resumeUrl: 'https://factory.example.test/api/uploads/tus/dead-1',
      onResumeExpired: () => {
        events.push('expired');
      },
      onUploadUrl: (uploadUrl) => {
        events.push(`url:${uploadUrl}`);
      },
    });
    expect(result).toEqual({
      uploadUrl: 'https://factory.example.test/api/uploads/tus/tus-1',
      bytesSent: 250,
    });
    expect(events).toEqual(['expired', 'url:https://factory.example.test/api/uploads/tus/tus-1']);
    expect(calls).toEqual([
      { kind: 'head', offset: 0, length: 0 },
      { kind: 'create', offset: 0, length: 0 },
      { kind: 'patch', offset: 0, length: 100 },
      { kind: 'patch', offset: 100, length: 100 },
      { kind: 'patch', offset: 200, length: 50 },
    ]);
  });

  it('still fails on a HEAD error that is not an expired upload', async () => {
    const { transport, calls } = fakeTransport({});
    const failingTransport: UploadTransport = {
      ...transport,
      head: () => Promise.reject(new Error('Asking the upload offset failed with status 500.')),
    };
    let expired = false;
    await expect(
      uploadFileResumable({
        file: FILE,
        editId: 'edit-1',
        chunkSize: 100,
        transport: failingTransport,
        readChunk: chunkReader(DATA),
        resumeUrl: 'https://factory.example.test/api/uploads/tus/tus-1',
        onResumeExpired: () => {
          expired = true;
        },
      }),
    ).rejects.toThrow(/500/u);
    expect(expired).toBe(false);
    expect(calls).toEqual([]);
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

/**
 * Builds one fake tus reply. Header lookup in the transport is by
 * the exact `Upload-Offset` / `Location` names, as a browser
 * `Headers.get` answers them case-insensitively.
 *
 * @param status - The HTTP status.
 * @param headers - The reply headers.
 * @returns The reply in the transport's shape.
 */
function tusReply(
  status: number,
  headers: Record<string, string>,
): {
  status: number;
  headers: { get: (name: string) => string | null };
} {
  const map = new Map(Object.entries(headers));
  return { status, headers: { get: (name) => map.get(name) ?? null } };
}

/**
 * A fake fetch for {@link browserUploadTransport} that records every
 * call and answers through the given handler.
 *
 * @param handler - Answers one recorded call with a fake reply.
 * @returns The fetch function and the calls it received.
 */
function fakeTusFetch(
  handler: (call: {
    url: string;
    method: string;
    headers: Record<string, string>;
    body: Uint8Array | undefined;
  }) => { status: number; headers: { get: (name: string) => string | null } },
): {
  fetchFn: Parameters<typeof browserUploadTransport>[1];
  calls: { url: string; method: string; headers: Record<string, string> }[];
} {
  const calls: { url: string; method: string; headers: Record<string, string> }[] = [];
  const fetchFn: Parameters<typeof browserUploadTransport>[1] = (url, init) => {
    const call = {
      url,
      method: init?.method ?? 'GET',
      headers: init?.headers ?? {},
      body: init?.body,
    };
    calls.push({ url: call.url, method: call.method, headers: call.headers });
    return Promise.resolve(handler(call));
  };
  return { fetchFn, calls };
}

/**
 * Decodes one base64 metadata value back to its UTF-8 text, as the
 * tus server does.
 *
 * @param encoded - The base64 text from the `Upload-Metadata` header.
 * @returns The plain value.
 */
function decodeMetadataValue(encoded: string): string {
  const binary = atob(encoded);
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

/**
 * Parses an `Upload-Metadata` header into plain values.
 *
 * @param header - The header text (`key base64,key base64`).
 * @returns The decoded metadata the server would store.
 */
function decodeMetadata(header: string): Record<string, string> {
  const metadata: Record<string, string> = {};
  for (const entry of header.split(',')) {
    const separator = entry.indexOf(' ');
    metadata[entry.slice(0, separator)] = decodeMetadataValue(entry.slice(separator + 1));
  }
  return metadata;
}

describe('base64EncodeUtf8', () => {
  it('round-trips Persian, emoji and Latin-1 letters', () => {
    for (const value of ['فیلم من 🎬.mov', 'café.mov', 'shoot.mov', '']) {
      expect(decodeMetadataValue(base64EncodeUtf8(value)), value).toBe(value);
    }
  });
});

describe('browserUploadTransport', () => {
  it('creates an upload whose metadata decodes back to a Persian filename', async () => {
    const { fetchFn, calls } = fakeTusFetch(() =>
      tusReply(201, { Location: '/api/uploads/tus/tus-9' }),
    );
    const transport = browserUploadTransport('', fetchFn);
    const url = await transport.create({ editId: 'edit-1', filename: 'فیلم من 🎬.mov' }, 1234);
    expect(url).toBe('/api/uploads/tus/tus-9');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('/api/uploads/tus');
    expect(calls[0]?.headers['Upload-Length']).toBe('1234');
    expect(decodeMetadata(calls[0]?.headers['Upload-Metadata'] ?? '')).toEqual({
      editId: 'edit-1',
      filename: 'فیلم من 🎬.mov',
    });
  });

  it('reads a valid Upload-Offset from HEAD and PATCH replies', async () => {
    const { fetchFn } = fakeTusFetch((call) =>
      call.method === 'HEAD'
        ? tusReply(200, { 'Upload-Offset': '100' })
        : tusReply(204, { 'Upload-Offset': '250' }),
    );
    const transport = browserUploadTransport('', fetchFn);
    await expect(transport.head('/api/uploads/tus/tus-1')).resolves.toBe(100);
    await expect(transport.patch('/api/uploads/tus/tus-1', 100, new Uint8Array(150))).resolves.toBe(
      250,
    );
  });

  it('throws when HEAD has no Upload-Offset header', async () => {
    const { fetchFn } = fakeTusFetch(() => tusReply(200, {}));
    const transport = browserUploadTransport('', fetchFn);
    await expect(transport.head('/api/uploads/tus/tus-1')).rejects.toThrow(/Upload-Offset/u);
  });

  it('throws when PATCH has no Upload-Offset header', async () => {
    const { fetchFn } = fakeTusFetch(() => tusReply(204, {}));
    const transport = browserUploadTransport('', fetchFn);
    await expect(transport.patch('/api/uploads/tus/tus-1', 0, new Uint8Array(10))).rejects.toThrow(
      /Upload-Offset/u,
    );
  });

  it('throws on an unparseable or negative Upload-Offset', async () => {
    for (const badOffset of ['abc', '-5', '1.5', '']) {
      const headFetch = fakeTusFetch(() => tusReply(200, { 'Upload-Offset': badOffset }));
      await expect(
        browserUploadTransport('', headFetch.fetchFn).head('/api/uploads/tus/tus-1'),
        badOffset,
      ).rejects.toThrow(/Upload-Offset/u);
      const patchFetch = fakeTusFetch(() => tusReply(200, { 'Upload-Offset': badOffset }));
      await expect(
        browserUploadTransport('', patchFetch.fetchFn).patch(
          '/api/uploads/tus/tus-1',
          0,
          new Uint8Array(10),
        ),
        badOffset,
      ).rejects.toThrow(/Upload-Offset/u);
    }
  });

  it('still throws on a failed create, HEAD or PATCH status', async () => {
    const createFetch = fakeTusFetch(() => tusReply(500, {}));
    await expect(
      browserUploadTransport('', createFetch.fetchFn).create({ filename: 'x.mov' }, 1),
    ).rejects.toThrow(/500/u);
    const headFetch = fakeTusFetch(() => tusReply(500, {}));
    await expect(
      browserUploadTransport('', headFetch.fetchFn).head('/api/uploads/tus/tus-1'),
    ).rejects.toThrow(/500/u);
    const patchFetch = fakeTusFetch(() => tusReply(500, {}));
    await expect(
      browserUploadTransport('', patchFetch.fetchFn).patch(
        '/api/uploads/tus/tus-1',
        0,
        new Uint8Array(1),
      ),
    ).rejects.toThrow(/500/u);
  });

  it('throws UploadExpiredError when HEAD answers 404 or 410', async () => {
    for (const status of [404, 410]) {
      const headFetch = fakeTusFetch(() => tusReply(status, {}));
      const failure = await browserUploadTransport('', headFetch.fetchFn)
        .head('/api/uploads/tus/tus-1')
        .then(
          () => undefined,
          (caught: unknown) => caught,
        );
      expect(failure, String(status)).toBeInstanceOf(UploadExpiredError);
      expect(String(failure), String(status)).toContain(String(status));
    }
  });

  it('sends Tus-Resumable 1.0.0 on create, HEAD and PATCH', async () => {
    const { fetchFn, calls } = fakeTusFetch((call) => {
      if (call.method === 'POST') {
        return tusReply(201, { Location: '/api/uploads/tus/tus-1' });
      }
      return call.method === 'HEAD'
        ? tusReply(200, { 'Upload-Offset': '0' })
        : tusReply(204, { 'Upload-Offset': '10' });
    });
    const transport = browserUploadTransport('', fetchFn);
    await transport.create({ filename: 'shoot.mov' }, 10);
    await transport.head('/api/uploads/tus/tus-1');
    await transport.patch('/api/uploads/tus/tus-1', 0, new Uint8Array(10));
    expect(TUS_RESUMABLE_VERSION).toBe('1.0.0');
    expect(calls.map((call) => [call.method, call.headers['Tus-Resumable']])).toEqual([
      ['POST', '1.0.0'],
      ['HEAD', '1.0.0'],
      ['PATCH', '1.0.0'],
    ]);
  });
});

describe('createUploadRunRegistry', () => {
  it('refuses a second loop for the same entry while the first runs', () => {
    const registry = createUploadRunRegistry();
    const first = registry.start(1, 'cutwright.upload.a');
    expect(first).toBeInstanceOf(AbortController);
    expect(registry.start(1, 'cutwright.upload.a')).toBeUndefined();
  });

  it('refuses a loop for another entry of the same file', () => {
    const registry = createUploadRunRegistry();
    expect(registry.start(1, 'cutwright.upload.a')).toBeDefined();
    expect(registry.start(2, 'cutwright.upload.a')).toBeUndefined();
    expect(registry.start(3, 'cutwright.upload.b')).toBeDefined();
  });

  it('allows a new loop once the first finishes, and ignores a stale finish', () => {
    const registry = createUploadRunRegistry();
    const first = registry.start(1, 'cutwright.upload.a');
    expect(first).toBeDefined();
    if (first === undefined) {
      return;
    }
    registry.finish(1, first);
    const second = registry.start(1, 'cutwright.upload.a');
    expect(second).toBeDefined();
    // The first loop's late finish must not free the second loop.
    registry.finish(1, first);
    expect(registry.start(1, 'cutwright.upload.a')).toBeUndefined();
  });

  it('aborts one entry on pause and every entry on unmount', () => {
    const registry = createUploadRunRegistry();
    const first = registry.start(1, 'cutwright.upload.a');
    const second = registry.start(2, 'cutwright.upload.b');
    const third = registry.start(3, 'cutwright.upload.c');
    registry.abort(1);
    registry.abort(99);
    expect(first?.signal.aborted).toBe(true);
    expect(second?.signal.aborted).toBe(false);
    registry.abortAll();
    expect(second?.signal.aborted).toBe(true);
    expect(third?.signal.aborted).toBe(true);
  });
});
