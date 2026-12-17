import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CacheKeyInput } from '../src/index.js';
import { writeAllToFileHandle } from '../src/cache.js';
import { ContentStore, CutwrightError, cacheKey, frameRangeDigest } from '../src/index.js';

/** Repository root, resolved from this test file (`packages/core/test/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/** `@cutwright/core` package root, the working directory for writer children. */
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Vitest CLI of the root workspace, used to spawn writer child processes. */
const vitestCliPath = join(repoRoot, 'node_modules', 'vitest', 'vitest.mjs');

/** One plausible cache-key input; tests mutate copies of it, never this one. */
const sampleCacheKeyInput: CacheKeyInput = {
  kind: 'captions',
  kindVersion: '1',
  params: { style: 'band', words: 3 },
  inputs: [{ portName: 'source', sha256: 'a'.repeat(64) }],
  tools: { ffmpeg: '7.0' },
};

/**
 * Computes a SHA-256 hex digest directly with Node crypto, independently
 * of the store under test, so expected hashes never come from the code
 * being verified.
 *
 * @param data - Bytes or text to hash (text is encoded as UTF-8).
 * @returns The lowercase hex digest.
 */
function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Runs an async call expected to fail and returns the thrown error.
 *
 * @param run - The call expected to throw a {@link CutwrightError}.
 * @returns The caught error, typed for assertions on its finding code.
 */
async function catchCutwrightError(run: () => unknown): Promise<CutwrightError> {
  let caughtError: unknown = null;
  try {
    await run();
  } catch (error) {
    caughtError = error;
  }
  expect(caughtError).toBeInstanceOf(CutwrightError);
  if (!(caughtError instanceof CutwrightError)) {
    throw new Error('expected a CutwrightError');
  }
  return caughtError;
}

/**
 * Collects every file below a directory, recursively, sorted.
 *
 * @param directory - Directory to walk; a missing directory yields none.
 * @returns Sorted absolute paths of the files found.
 */
function listFilesRecursive(directory: string): string[] {
  if (!existsSync(directory)) {
    return [];
  }
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const entryPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFilesRecursive(entryPath));
    } else if (entry.isFile()) {
      files.push(entryPath);
    }
  }
  return files.sort();
}

/**
 * Outcome of one writer child process: exit code plus captured output, so
 * a failing child prints its own diagnostics in the parent test failure.
 */
interface ChildOutcome {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Spawns one writer child as a fresh Vitest process running
 * `cache-child.test.ts`, which writes blobs and actions into the shared
 * store. Two children run at once, so every assertion after they finish
 * proves cross-process writes did not corrupt each other.
 *
 * @param rootDirectory - Shared store root both children write into.
 * @param childTag - Distinct tag each child uses for its own keys and blobs.
 * @returns The child's exit code and captured output.
 */
function spawnWriterChild(rootDirectory: string, childTag: string): Promise<ChildOutcome> {
  return new Promise<ChildOutcome>((resolvePromise, rejectPromise) => {
    const childProcess = spawn(
      process.execPath,
      [vitestCliPath, 'run', 'test/cache-child.test.ts'],
      {
        cwd: packageRoot,
        env: {
          ...process.env,
          CUTWRIGHT_CACHE_CHILD_ROOT: rootDirectory,
          CUTWRIGHT_CACHE_CHILD_TAG: childTag,
          // The child must not inherit the parent coverage gate: it only
          // exercises a slice of the store, so coverage thresholds would
          // fail it for the wrong reason.
          COVERAGE_ENFORCE: '0',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60_000,
        killSignal: 'SIGKILL',
      },
    );
    let stdout = '';
    let stderr = '';
    childProcess.stdout.setEncoding('utf8');
    childProcess.stderr.setEncoding('utf8');
    childProcess.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    childProcess.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    childProcess.on('error', rejectPromise);
    childProcess.on('close', (code) => {
      resolvePromise({ code, stdout, stderr });
    });
  });
}

describe('content store (P1.08)', () => {
  let rootDirectory = '';
  let store: ContentStore;

  beforeEach(async () => {
    rootDirectory = await mkdtemp(join(tmpdir(), 'cutwright-cache-test-'));
    store = new ContentStore(rootDirectory);
  });

  afterEach(async () => {
    await rm(rootDirectory, { recursive: true, force: true });
  });

  describe('cacheKey', () => {
    it('hashes the canonical JSON of the frozen input shape', () => {
      const expectedCanonical =
        '{"inputs":[{"portName":"source","sha256":"' +
        'a'.repeat(64) +
        '"}],"kind":"captions","kindVersion":"1","params":{"style":"band","words":3},"tools":{"ffmpeg":"7.0"}}';
      expect(cacheKey(sampleCacheKeyInput)).toBe(sha256Hex(expectedCanonical));
    });

    it('is independent of key order in params and tools', () => {
      const reordered: CacheKeyInput = {
        tools: { hyperframes: '0.10.27', ffmpeg: '7.0' },
        inputs: [{ portName: 'source', sha256: 'a'.repeat(64) }],
        params: { words: 3, style: 'band' },
        kindVersion: '1',
        kind: 'captions',
      };
      const canonical: CacheKeyInput = {
        kind: 'captions',
        kindVersion: '1',
        params: { style: 'band', words: 3 },
        inputs: [{ portName: 'source', sha256: 'a'.repeat(64) }],
        tools: { ffmpeg: '7.0', hyperframes: '0.10.27' },
      };
      expect(cacheKey(reordered)).toBe(cacheKey(canonical));
    });

    it('drops undefined param fields instead of changing the key', () => {
      const withUndefined: CacheKeyInput = {
        ...sampleCacheKeyInput,
        params: { style: 'band', words: 3, highlight: undefined },
      };
      expect(cacheKey(withUndefined)).toBe(cacheKey(sampleCacheKeyInput));
    });

    it('changes when kind, version, params, inputs or tools change', () => {
      const baseKey = cacheKey(sampleCacheKeyInput);
      const variants: CacheKeyInput[] = [
        { ...sampleCacheKeyInput, kind: 'overlay' },
        { ...sampleCacheKeyInput, kindVersion: '2' },
        { ...sampleCacheKeyInput, params: { style: 'band', words: 4 } },
        { ...sampleCacheKeyInput, inputs: [{ portName: 'source', sha256: 'b'.repeat(64) }] },
        { ...sampleCacheKeyInput, inputs: [{ portName: 'matte', sha256: 'a'.repeat(64) }] },
        { ...sampleCacheKeyInput, inputs: [] },
        { ...sampleCacheKeyInput, tools: { ffmpeg: '7.1' } },
      ];
      for (const variant of variants) {
        expect(cacheKey(variant)).not.toBe(baseKey);
      }
    });

    it('keys param-referenced file contents by path and hash (findings 1 and 9, P4.05)', () => {
      // A file named only by a param path (a cut-plan source, a
      // fontsDir font, the grade preset LUT) changes the key when its
      // content hash changes, even though the path string in params
      // is identical.
      const withFile = (sha256: string): CacheKeyInput => ({
        ...sampleCacheKeyInput,
        paramFiles: [{ path: '/media/looks/base.cube', sha256 }],
      });
      expect(cacheKey(withFile('a'.repeat(64)))).not.toBe(cacheKey(sampleCacheKeyInput));
      expect(cacheKey(withFile('a'.repeat(64)))).toBe(cacheKey(withFile('a'.repeat(64))));
      expect(cacheKey(withFile('a'.repeat(64)))).not.toBe(cacheKey(withFile('b'.repeat(64))));
      // No param files (or an empty list) keeps the plain key.
      expect(cacheKey({ ...sampleCacheKeyInput, paramFiles: [] })).toBe(
        cacheKey(sampleCacheKeyInput),
      );
    });

    it('rejects params canonical JSON cannot represent', async () => {
      const error = await catchCutwrightError(() =>
        cacheKey({ ...sampleCacheKeyInput, params: { gain: Number.NaN } }),
      );
      expect(error.finding.code).toBe('CR-E4501');
    });

    it('includes the normalized rate so equal ratios share a key', async () => {
      const at30 = cacheKey({ ...sampleCacheKeyInput, rate: { num: 30, den: 1 } });
      const at60Over2 = cacheKey({ ...sampleCacheKeyInput, rate: { num: 60, den: 2 } });
      const atNtsc = cacheKey({ ...sampleCacheKeyInput, rate: { num: 30000, den: 1001 } });
      expect(at60Over2).toBe(at30);
      expect(atNtsc).not.toBe(at30);
      expect(at30).not.toBe(cacheKey(sampleCacheKeyInput));
      for (const badRate of [
        { num: 0, den: 1 },
        { num: 30, den: 0 },
        { num: 1.5, den: 1 },
      ]) {
        const error = await catchCutwrightError(() =>
          cacheKey({ ...sampleCacheKeyInput, rate: badRate }),
        );
        expect(error.finding.code).toBe('CR-E4504');
      }
    });
  });

  describe('blobs', () => {
    it('stores bytes at the sharded path named by their hash', async () => {
      const blobRef = await store.putBlob('hello cache');
      const expectedSha256 = sha256Hex('hello cache');
      expect(blobRef.sha256).toBe(expectedSha256);
      expect(blobRef.bytes).toBe(11);
      expect(blobRef.path).toBe(
        join(rootDirectory, '.cutwright', 'cache', expectedSha256.slice(0, 2), expectedSha256),
      );
      expect(await readFile(blobRef.path, 'utf8')).toBe('hello cache');
      expect(await store.getBlob(expectedSha256)).toEqual(blobRef);
      expect((await store.readBlob(expectedSha256))?.toString('utf8')).toBe('hello cache');
    });

    it('counts UTF-8 bytes, not characters, for text blobs', async () => {
      const text = 'سلام';
      const blobRef = await store.putBlob(text);
      expect(blobRef.bytes).toBe(new TextEncoder().encode(text).length);
      expect(blobRef.sha256).toBe(sha256Hex(text));
    });

    it('deduplicates identical content into one blob file', async () => {
      const firstRef = await store.putBlob(new Uint8Array([1, 2, 3, 4]));
      const secondRef = await store.putBlob(new Uint8Array([1, 2, 3, 4]));
      expect(secondRef).toEqual(firstRef);
      const blobFiles = listFilesRecursive(store.cacheDirectory).filter((filePath) =>
        /^[0-9a-f]{64}$/.test(filePath.split(sep).at(-1) ?? ''),
      );
      expect(blobFiles).toEqual([firstRef.path]);
    });

    it('reports misses as null and malformed hashes as CR-E4504', async () => {
      const missingSha256 = sha256Hex('never written');
      expect(await store.getBlob(missingSha256)).toBeNull();
      expect(await store.readBlob(missingSha256)).toBeNull();
      expect(await store.hasBlob(missingSha256)).toBe(false);
      for (const malformedHash of ['', 'xyz', 'A'.repeat(64), '../escape', 'g'.repeat(64)]) {
        const error = await catchCutwrightError(async () => store.getBlob(malformedHash));
        expect(error.finding.code, malformedHash).toBe('CR-E4504');
      }
    });

    it('stores a streamed blob under the hash of its concatenated chunks', async () => {
      async function* chunks(): AsyncGenerator<Uint8Array> {
        await Promise.resolve();
        yield new TextEncoder().encode('streamed-');
        yield new TextEncoder().encode('content');
      }
      const blobRef = await store.putBlobStream(chunks());
      expect(blobRef.sha256).toBe(sha256Hex('streamed-content'));
      expect(blobRef.bytes).toBe('streamed-content'.length);
      expect((await store.readBlob(blobRef.sha256))?.toString('utf8')).toBe('streamed-content');
    });

    it('stores a file blob by streaming it, leaving the source untouched', async () => {
      const sourcePath = join(rootDirectory, 'source.bin');
      const sourceBytes = new Uint8Array(10_000).fill(7);
      await writeFile(sourcePath, sourceBytes);
      const blobRef = await store.putBlobFromFile(sourcePath);
      expect(blobRef.sha256).toBe(sha256Hex(sourceBytes));
      expect(blobRef.bytes).toBe(sourceBytes.length);
      expect(await readFile(sourcePath)).toEqual(Buffer.from(sourceBytes));
      expect(await store.readBlob(blobRef.sha256)).toEqual(Buffer.from(sourceBytes));
    });

    it('refuses a directory as a file blob with CR-E4503 and stores nothing', async () => {
      const error = await catchCutwrightError(async () => store.putBlobFromFile(rootDirectory));
      expect(error.finding.code).toBe('CR-E4503');
      expect((await store.verify()).blobsChecked).toBe(0);
    });
  });

  describe('crash mid-write', () => {
    it('leaves no visible blob when the writer dies after a partial chunk', async () => {
      // A generator that yields one chunk and then throws is a writer
      // killed halfway through its temp file: the partial bytes must
      // never become visible at the blob's final path.
      async function* failingChunks(): AsyncGenerator<Uint8Array> {
        await Promise.resolve();
        yield new TextEncoder().encode('partial-');
        throw new Error('simulated crash mid-write');
      }
      const error = await catchCutwrightError(async () => store.putBlobStream(failingChunks()));
      expect(error.finding.code).toBe('CR-E4503');
      expect(error.cause).toBeInstanceOf(Error);
      expect((error.cause as Error).message).toBe('simulated crash mid-write');
      const visibleBlobFiles = listFilesRecursive(store.cacheDirectory).filter((filePath) =>
        /^[0-9a-f]{64}$/.test(filePath.split(sep).at(-1) ?? ''),
      );
      expect(visibleBlobFiles).toEqual([]);
      expect((await store.verify()).blobsChecked).toBe(0);
    });

    it('leaves no visible blob when the operation is aborted', async () => {
      const abortController = new AbortController();
      abortController.abort();
      async function* chunks(): AsyncGenerator<Uint8Array> {
        await Promise.resolve();
        yield new TextEncoder().encode('aborted content');
      }
      const error = await catchCutwrightError(async () =>
        store.putBlobStream(chunks(), { signal: abortController.signal }),
      );
      expect(error.finding.code).toBe('CR-E4503');
      expect((await store.verify()).blobsChecked).toBe(0);
    });
  });

  describe('actions', () => {
    it('hits after an identical input is stored, with different key order', async () => {
      const firstInput: CacheKeyInput = {
        kind: 'mix',
        kindVersion: '3',
        params: { loudness: -14, limiter: 0.89 },
        inputs: [{ portName: 'voice', sha256: sha256Hex('voice') }],
        tools: { ffmpeg: '7.0' },
      };
      const key = cacheKey(firstInput);
      expect(await store.getAction(key)).toBeNull();

      const voiceBlob = await store.putBlob('voice');
      const mixedBlob = await store.putBlob('mixed audio');
      const entry = await store.putAction(key, {
        voice: voiceBlob.sha256,
        master: mixedBlob.sha256,
      });
      expect(entry).toEqual({
        key,
        outputs: { master: mixedBlob.sha256, voice: voiceBlob.sha256 },
      });
      const indexRaw = JSON.parse(await readFile(store.actionPath(key), 'utf8')) as unknown;
      expect(indexRaw).toEqual(entry);

      const sameInputDifferentOrder: CacheKeyInput = {
        tools: { ffmpeg: '7.0' },
        inputs: [{ portName: 'voice', sha256: sha256Hex('voice') }],
        params: { limiter: 0.89, loudness: -14 },
        kindVersion: '3',
        kind: 'mix',
      };
      expect(cacheKey(sameInputDifferentOrder)).toBe(key);
      expect(await store.getAction(cacheKey(sameInputDifferentOrder))).toEqual(entry);
    });

    it('refuses malformed keys, malformed output hashes and missing blobs', async () => {
      const blobRef = await store.putBlob('present');
      const key = cacheKey(sampleCacheKeyInput);
      const malformedKeyError = await catchCutwrightError(async () =>
        store.putAction('../escape', { out: blobRef.sha256 }),
      );
      expect(malformedKeyError.finding.code).toBe('CR-E4504');

      const malformedHashError = await catchCutwrightError(async () =>
        store.putAction(key, { out: 'not-a-hash' }),
      );
      expect(malformedHashError.finding.code).toBe('CR-E4504');

      const missingBlobError = await catchCutwrightError(async () =>
        store.putAction(key, { out: sha256Hex('never written') }),
      );
      expect(missingBlobError.finding.code).toBe('CR-E4504');
      expect(missingBlobError.finding.message).toContain(sha256Hex('never written'));

      const getMalformedError = await catchCutwrightError(async () => store.getAction('nope'));
      expect(getMalformedError.finding.code).toBe('CR-E4504');
    });

    it('reports a corrupt index entry as CR-E4502 instead of a hit', async () => {
      const blobRef = await store.putBlob('payload');
      const key = cacheKey(sampleCacheKeyInput);
      await store.putAction(key, { out: blobRef.sha256 });

      await writeFile(store.actionPath(key), 'this is not json');
      const garbageError = await catchCutwrightError(async () => store.getAction(key));
      expect(garbageError.finding.code).toBe('CR-E4502');

      await writeFile(
        store.actionPath(key),
        JSON.stringify({ key: 'f'.repeat(64), outputs: { out: blobRef.sha256 } }),
      );
      const mismatchedKeyError = await catchCutwrightError(async () => store.getAction(key));
      expect(mismatchedKeyError.finding.code).toBe('CR-E4502');
    });
  });

  describe('verify', () => {
    it('passes a clean store and an untouched store', async () => {
      expect(await store.verify()).toEqual({
        blobsChecked: 0,
        actionsChecked: 0,
        corruptBlobs: [],
        corruptActions: [],
        missingBlobs: [],
      });
      const blobRef = await store.putBlob('to verify');
      await store.putAction(cacheKey(sampleCacheKeyInput), { out: blobRef.sha256 });
      expect(await store.verify()).toEqual({
        blobsChecked: 1,
        actionsChecked: 1,
        corruptBlobs: [],
        corruptActions: [],
        missingBlobs: [],
      });
    });

    it('re-hashes blobs and reports tampered, missing and corrupt entries', async () => {
      const blobRef = await store.putBlob('original bytes');
      const key = cacheKey(sampleCacheKeyInput);
      await store.putAction(key, { out: blobRef.sha256 });

      await writeFile(blobRef.path, 'tampered bytes');
      expect(await store.verify()).toEqual({
        blobsChecked: 1,
        actionsChecked: 1,
        corruptBlobs: [blobRef.sha256],
        corruptActions: [],
        missingBlobs: [],
      });

      rmSync(blobRef.path);
      expect(await store.verify()).toEqual({
        blobsChecked: 0,
        actionsChecked: 1,
        corruptBlobs: [],
        corruptActions: [],
        missingBlobs: [blobRef.sha256],
      });

      const restoredRef = await store.putBlob('original bytes');
      await writeFile(store.actionPath(key), 'garbage{');
      expect(await store.verify()).toEqual({
        blobsChecked: 1,
        actionsChecked: 1,
        corruptBlobs: [],
        corruptActions: [key],
        missingBlobs: [],
      });
      expect(restoredRef.sha256).toBe(blobRef.sha256);
    });
  });

  describe('prune', () => {
    it('removes the least-recently-used action and unreferenced blobs', async () => {
      const sharedBlob = await store.putBlob('s'.repeat(100));
      const onlyAHash = (await store.putBlob('a'.repeat(100))).sha256;
      const onlyBHash = (await store.putBlob('b'.repeat(100))).sha256;
      const orphanHash = (await store.putBlob('o'.repeat(100))).sha256;
      const keyA = cacheKey({ ...sampleCacheKeyInput, kind: 'node-a' });
      const keyB = cacheKey({ ...sampleCacheKeyInput, kind: 'node-b' });
      await store.putAction(keyA, { main: onlyAHash, shared: sharedBlob.sha256 });
      await store.putAction(keyB, { main: onlyBHash, shared: sharedBlob.sha256 });

      // Pin both index files to known past times, then use A: the get must
      // make A the most recently used entry whatever the clock granularity.
      const twentySecondsAgo = new Date(Date.now() - 20_000);
      const tenSecondsAgo = new Date(Date.now() - 10_000);
      utimesSync(store.actionPath(keyA), twentySecondsAgo, twentySecondsAgo);
      utimesSync(store.actionPath(keyB), tenSecondsAgo, tenSecondsAgo);
      expect(await store.getAction(keyA)).not.toBeNull();

      // 200 bytes is exactly A's blobs (shared + only-A); B and the orphan
      // cannot stay.
      const report = await store.prune(200);
      expect(report.removedActions).toEqual([keyB]);
      expect(report.removedBlobs).toEqual([onlyBHash, orphanHash].sort());
      expect(report.remainingBytes).toBe(200);
      expect(report.bytesFreed).toBe(200);

      expect(await store.getAction(keyA)).not.toBeNull();
      expect(await store.getAction(keyB)).toBeNull();
      expect(await store.getBlob(onlyBHash)).toBeNull();
      expect(await store.getBlob(orphanHash)).toBeNull();
      expect(await store.getBlob(sharedBlob.sha256)).not.toBeNull();
      expect(await store.getBlob(onlyAHash)).not.toBeNull();
    });

    it('removes only unreferenced blobs when the budget already fits', async () => {
      const keptBlob = await store.putBlob('kept'.repeat(25));
      const orphanBlob = await store.putBlob('orphan'.repeat(20));
      const key = cacheKey(sampleCacheKeyInput);
      await store.putAction(key, { out: keptBlob.sha256 });
      const report = await store.prune(1_000_000);
      expect(report.removedActions).toEqual([]);
      expect(report.removedBlobs).toEqual([orphanBlob.sha256]);
      expect(report.remainingBytes).toBe(keptBlob.bytes);
      expect(await store.getAction(key)).not.toBeNull();
    });

    it('removes everything at a zero budget', async () => {
      const blobRef = await store.putBlob('everything goes');
      const key = cacheKey(sampleCacheKeyInput);
      await store.putAction(key, { out: blobRef.sha256 });
      const report = await store.prune(0);
      expect(report.removedActions).toEqual([key]);
      expect(report.removedBlobs).toEqual([blobRef.sha256]);
      expect(report.remainingBytes).toBe(0);
      expect(await store.getAction(key)).toBeNull();
      expect(await store.getBlob(blobRef.sha256)).toBeNull();
    });

    it('rejects a negative, fractional or non-finite budget with CR-E4504', async () => {
      for (const badBudget of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        const error = await catchCutwrightError(async () => store.prune(badBudget));
        expect(error.finding.code, String(badBudget)).toBe('CR-E4504');
      }
    });

    it('waits out a publish lease instead of deleting its uncommitted blob', async () => {
      let prunePromise: ReturnType<ContentStore['prune']> | undefined;
      let publishedSha256 = '';
      const leaseKey = await store.withExclusiveLock(async () => {
        const blob = await store.putBlob('leased-blob-content');
        publishedSha256 = blob.sha256;
        // A second store instance on the same root must wait for this
        // lease: the blob is still unreferenced until the action below
        // commits inside the same lease.
        const otherStore = new ContentStore(rootDirectory);
        prunePromise = otherStore.prune(1_000_000);
        await new Promise((resolveDelay) => {
          setTimeout(resolveDelay, 150);
        });
        const key = cacheKey({ ...sampleCacheKeyInput, kind: 'leased-node' });
        await store.putAction(key, { out: blob.sha256 });
        return key;
      });
      const report = await prunePromise;
      expect(report?.removedBlobs ?? []).not.toContain(publishedSha256);
      expect(await store.getBlob(publishedSha256)).not.toBeNull();
      expect(await store.getAction(leaseKey)).not.toBeNull();
    });
  });

  describe('complete writes', () => {
    it('loops over short writes until every byte lands', async () => {
      const appended: Uint8Array[] = [];
      const fakeHandle = {
        write: (buffer: Uint8Array, offset: number, length: number) => {
          const written = Math.min(3, length);
          appended.push(Buffer.from(buffer.subarray(offset, offset + written)));
          return Promise.resolve({ bytesWritten: written, buffer });
        },
      };
      const chunk = Buffer.from('0123456789', 'utf8');
      await writeAllToFileHandle(
        fakeHandle as unknown as Parameters<typeof writeAllToFileHandle>[0],
        chunk,
      );
      expect(Buffer.concat(appended).toString('utf8')).toBe('0123456789');
      expect(appended).toHaveLength(4);
    });

    it('fails instead of spinning when a write makes no progress', async () => {
      const fakeHandle = {
        write: (buffer: Uint8Array) => Promise.resolve({ bytesWritten: 0, buffer }),
      };
      const error = await catchCutwrightError(() =>
        writeAllToFileHandle(
          fakeHandle as unknown as Parameters<typeof writeAllToFileHandle>[0],
          Buffer.from('data', 'utf8'),
        ),
      );
      expect(error.finding.code).toBe('CR-E4503');
    });
  });

  describe('concurrent writers', () => {
    it('keeps every entry when two child processes write at once', async () => {
      const childTags = ['alpha', 'beta'];
      const outcomes = await Promise.all(
        childTags.map((childTag) => spawnWriterChild(rootDirectory, childTag)),
      );
      for (const [index, outcome] of outcomes.entries()) {
        expect(
          outcome.code,
          `child ${childTags[index] ?? 'unknown'} stdout:\n${outcome.stdout}\nstderr:\n${outcome.stderr}`,
        ).toBe(0);
      }

      // 25 own blobs per child plus the 3 shared blobs both children
      // deduplicate, and 25 actions per child.
      const report = await store.verify();
      expect(report).toEqual({
        blobsChecked: 53,
        actionsChecked: 50,
        corruptBlobs: [],
        corruptActions: [],
        missingBlobs: [],
      });

      for (const childTag of childTags) {
        for (let iteration = 0; iteration < 25; iteration += 1) {
          const key = cacheKey({
            kind: 'concurrent-writer-child',
            kindVersion: '1',
            params: { child: childTag, iteration },
            inputs: [
              { portName: 'data', sha256: sha256Hex(`shared-blob-${String(iteration % 3)}`) },
            ],
            tools: { writer: 'cache-child-test' },
          });
          const entry = await store.getAction(key);
          expect(entry?.outputs.data).toBe(
            sha256Hex(`child-${childTag}-blob-${String(iteration)}`),
          );
        }
      }
    }, 120_000);
  });
});

/**
 * Frame-range digests (task P8.13 fix round, F-97): the range-key half
 * of the core cache. A chunk key hashes one layer's frames inside a
 * range through this digest, so a change outside the range leaves the
 * digest (and the cached chunk) untouched. The expected value is
 * recomputed here with raw crypto, never through the helper.
 */
describe('frameRangeDigest (P8.13 range keys)', () => {
  /** Ninety fake frame hashes, one per frame of a 3 s reel at 30 fps. */
  const frameHashes = Array.from({ length: 90 }, (_unused, frame) =>
    sha256Hex(`frame-${String(frame)}`),
  );

  it('digests exactly the frames inside the range', () => {
    const expected = sha256Hex(`60:90:${frameHashes.slice(60, 90).join('')}`);
    expect(frameRangeDigest(frameHashes, 60, 90)).toBe(expected);
  });

  it('is stable when a frame outside the range changes and changes inside it', () => {
    const outside = [...frameHashes];
    outside[10] = sha256Hex('rewritten-early');
    expect(frameRangeDigest(outside, 60, 90)).toBe(frameRangeDigest(frameHashes, 60, 90));
    const inside = [...frameHashes];
    inside[70] = sha256Hex('a one word caption fix');
    expect(frameRangeDigest(inside, 60, 90)).not.toBe(frameRangeDigest(frameHashes, 60, 90));
    expect(frameRangeDigest(inside, 0, 60)).toBe(frameRangeDigest(frameHashes, 0, 60));
  });

  it('refuses a short layer, a malformed hash and a malformed range as CR-E4504', () => {
    const codeOf = (run: () => unknown): string => {
      try {
        run();
      } catch (error) {
        if (error instanceof CutwrightError) {
          return error.finding.code;
        }
        throw error;
      }
      throw new Error('expected the call to throw');
    };
    expect(codeOf(() => frameRangeDigest(frameHashes.slice(0, 70), 60, 90))).toBe('CR-E4504');
    const malformed = [...frameHashes];
    malformed[75] = 'not-a-hash';
    expect(codeOf(() => frameRangeDigest(malformed, 60, 90))).toBe('CR-E4504');
    expect(codeOf(() => frameRangeDigest(frameHashes, 90, 90))).toBe('CR-E4504');
    expect(codeOf(() => frameRangeDigest(frameHashes, -1, 10))).toBe('CR-E4504');
    expect(codeOf(() => frameRangeDigest(frameHashes, 0.5, 10))).toBe('CR-E4504');
  });
});
