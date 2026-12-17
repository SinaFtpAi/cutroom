import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { Arbitrary } from 'fast-check';

import type { CacheKeyInput } from '../src/index.js';
import { ContentStore, cacheKey, canonicalJson } from '../src/index.js';

/**
 * Runs `body` against a fresh content store in a temporary directory and
 * always removes the directory afterwards.
 *
 * Property runs share one store so hundreds of generated runs stay fast;
 * the store is created once for the whole file instead.
 */
let storeRootDirectory = '';
let store: ContentStore;

beforeAll(async () => {
  storeRootDirectory = await mkdtemp(join(tmpdir(), 'cutwright-cache-property-'));
  store = new ContentStore(storeRootDirectory);
});

afterAll(async () => {
  await rm(storeRootDirectory, { recursive: true, force: true });
});

/** Any JSON scalar usable as a node parameter value. */
const arbitraryParamScalar: Arbitrary<unknown> = fc.oneof(
  fc.constant(null),
  fc.boolean(),
  fc.integer({ min: -1_000_000, max: 1_000_000 }),
  fc.double({ noNaN: true, noDefaultInfinity: true }),
  fc.string({ minLength: 0, maxLength: 10 }),
);

/** One generated parameter set: a small record of JSON scalars and arrays. */
const arbitraryParams: Arbitrary<Record<string, unknown>> = fc.dictionary(
  fc.string({ minLength: 1, maxLength: 6 }),
  fc.oneof(arbitraryParamScalar, fc.array(arbitraryParamScalar, { maxLength: 3 })),
  { maxKeys: 5 },
);

/**
 * Tests whether a generated value is a plain JSON record.
 *
 * @param value - Generated value to test.
 * @returns True when the value is a non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Rebuilds a value with every record's keys inserted in reverse order.
 *
 * @param value - Generated JSON value.
 * @returns The same value with reversed record insertion order.
 */
function withReversedKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => withReversedKeys(item));
  }
  if (isRecord(value)) {
    const reversedEntries = Object.entries(value)
      .reverse()
      .map(([key, entryValue]) => [key, withReversedKeys(entryValue)] as const);
    return Object.fromEntries(reversedEntries);
  }
  return value === 0 ? 0 : value;
}

/**
 * Computes a SHA-256 hex digest directly with Node crypto, independently
 * of the store under test.
 *
 * @param data - Bytes to hash.
 * @returns The lowercase hex digest.
 */
function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

describe('cache keys and blobs (property)', () => {
  it('cacheKey ignores params and tools key order', () => {
    fc.assert(
      fc.property(arbitraryParams, (params) => {
        const originalInput: CacheKeyInput = {
          kind: 'property-node',
          kindVersion: '1',
          params,
          inputs: [{ portName: 'source', sha256: 'a'.repeat(64) }],
          tools: { ffmpeg: '7.0', hyperframes: '0.10.27' },
        };
        const reorderedInput: CacheKeyInput = {
          kind: 'property-node',
          kindVersion: '1',
          params: withReversedKeys(params),
          inputs: [{ portName: 'source', sha256: 'a'.repeat(64) }],
          tools: { hyperframes: '0.10.27', ffmpeg: '7.0' },
        };
        return cacheKey(originalInput) === cacheKey(reorderedInput);
      }),
      { seed: 20261225, numRuns: 200 },
    );
  });

  it('cacheKey is the SHA-256 of the canonical input', () => {
    fc.assert(
      fc.property(arbitraryParams, (params) => {
        const input: CacheKeyInput = {
          kind: 'property-node',
          kindVersion: '2',
          params,
          inputs: [{ portName: 'source', sha256: 'b'.repeat(64) }],
          tools: { ffmpeg: '7.0' },
        };
        const expectedKey = createHash('sha256').update(canonicalJson(input)).digest('hex');
        return cacheKey(input) === expectedKey;
      }),
      { seed: 20261226, numRuns: 200 },
    );
  });

  it('cacheKey changes when a distinguishing param is added', () => {
    fc.assert(
      fc.property(arbitraryParams, fc.string({ minLength: 1, maxLength: 8 }), (params, marker) => {
        const baseInput: CacheKeyInput = {
          kind: 'property-node',
          kindVersion: '1',
          params,
          inputs: [],
          tools: {},
        };
        const markedInput: CacheKeyInput = {
          ...baseInput,
          params: { ...params, propertyMarker: marker },
        };
        // A marker that collides with a generated key of the same value is
        // the only way the two canonical forms can agree, so also require
        // the canonical forms themselves to differ.
        return (
          canonicalJson(baseInput) !== canonicalJson(markedInput) &&
          cacheKey(baseInput) !== cacheKey(markedInput)
        );
      }),
      { seed: 20261227, numRuns: 200 },
    );
  });

  it('stores arbitrary bytes under their SHA-256 and reads them back', async () => {
    // Sampled values run through a plain sequential loop instead of an
    // async fast-check predicate: every case is an asynchronous file
    // write, and shrinking a failing predicate would interleave live
    // writes with their own re-runs. Sampling keeps the same generated
    // coverage with one write clearly finished before the next starts.
    const sampledBytesCases = fc.sample(fc.uint8Array({ minLength: 0, maxLength: 512 }), {
      seed: 20261228,
      numRuns: 100,
    });
    for (const bytes of sampledBytesCases) {
      const blobRef = await store.putBlob(bytes);
      expect(blobRef.sha256).toBe(sha256Hex(bytes));
      expect(blobRef.bytes).toBe(bytes.length);
      const readBack = await store.readBlob(blobRef.sha256);
      expect(readBack).not.toBeNull();
      expect(Buffer.compare(readBack ?? new Uint8Array(), Buffer.from(bytes))).toBe(0);
      const fetchedRef = await store.getBlob(blobRef.sha256);
      expect(fetchedRef?.path).toBe(blobRef.path);
    }
    expect(storeRootDirectory).not.toBe('');
  }, 20_000);
});
