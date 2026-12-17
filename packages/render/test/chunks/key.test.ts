import { createHash } from 'node:crypto';

import { CutwrightError } from '@cutwright/core';
import { describe, expect, it } from 'vitest';

import { chunkCacheKey, chunkRangeDigest } from '../../src/chunks/key.js';

/**
 * Chunk cache keys (task P8.13, F-97): a chunk is keyed by the frame
 * hashes of every layer inside its range plus the encode parameters,
 * so a caption edit invalidates only the chunks that overlap it.
 */

/**
 * Builds a deterministic fake content hash for one layer frame.
 *
 * @param label - Layer and frame label.
 * @returns A 64 character lowercase hex hash.
 */
function fakeHash(label: string): string {
  return createHash('sha256').update(label).digest('hex');
}

/** A 90 frame reel of fake per-frame hashes, in timeline order. */
const captionHashes = Array.from({ length: 90 }, (_unused, frame) =>
  fakeHash(`caption-${String(frame)}`),
);
/** The base layer never changes in these tests. */
const baseHashes = Array.from({ length: 90 }, (_unused, frame) =>
  fakeHash(`base-${String(frame)}`),
);

/** Tool versions shared by the key tests; both are part of every key. */
const tools = { ffmpeg: '6.1.1', x264: 'core 164 r3107' } as const;

const settings = {
  width: 1080,
  height: 1920,
  crf: 18,
  preset: 'veryfast',
  pixelFormat: 'yuv420p',
} as const;

describe('chunkRangeDigest', () => {
  it('digests only the frames inside the range', () => {
    const range = { startFrame: 60, endFrame: 90 };
    const changedOutside = [...captionHashes];
    changedOutside[10] = fakeHash('caption-rewritten');
    expect(chunkRangeDigest(changedOutside, range)).toBe(chunkRangeDigest(captionHashes, range));
  });

  it('changes when a frame inside the range changes', () => {
    const range = { startFrame: 60, endFrame: 90 };
    const changedInside = [...captionHashes];
    changedInside[70] = fakeHash('caption-rewritten');
    expect(chunkRangeDigest(changedInside, range)).not.toBe(chunkRangeDigest(captionHashes, range));
  });

  it('refuses a layer with fewer hashes than the range end', () => {
    expect(() =>
      chunkRangeDigest(captionHashes.slice(0, 70), { startFrame: 60, endFrame: 90 }),
    ).toThrow(CutwrightError);
  });

  it('refuses a malformed frame hash', () => {
    const malformed = [...captionHashes];
    malformed[75] = 'not-a-hash';
    expect(() => chunkRangeDigest(malformed, { startFrame: 60, endFrame: 90 })).toThrow(
      CutwrightError,
    );
  });
});

describe('chunkCacheKey', () => {
  const firstChunk = { index: 0, startFrame: 0, endFrame: 60 };
  const secondChunk = { index: 1, startFrame: 60, endFrame: 90 };

  it('is stable regardless of layer object key order', () => {
    const first = chunkCacheKey({
      profile: 'final',
      range: firstChunk,
      encode: settings,
      frameRate: { num: 30, den: 1 },
      layers: { captions: captionHashes, base: baseHashes },
      tools,
    });
    const second = chunkCacheKey({
      profile: 'final',
      range: firstChunk,
      encode: settings,
      frameRate: { num: 30, den: 1 },
      layers: { base: baseHashes, captions: captionHashes },
      tools,
    });
    expect(first).toBe(second);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rebuilds only chunks whose own frame range changed', () => {
    const changedCaptions = [...captionHashes];
    changedCaptions[70] = fakeHash('a one word caption fix');
    const beforeFirst = chunkCacheKey({
      profile: 'final',
      range: firstChunk,
      encode: settings,
      frameRate: { num: 30, den: 1 },
      layers: { captions: captionHashes, base: baseHashes },
      tools,
    });
    const afterFirst = chunkCacheKey({
      profile: 'final',
      range: firstChunk,
      encode: settings,
      frameRate: { num: 30, den: 1 },
      layers: { captions: changedCaptions, base: baseHashes },
      tools,
    });
    const beforeSecond = chunkCacheKey({
      profile: 'final',
      range: secondChunk,
      encode: settings,
      frameRate: { num: 30, den: 1 },
      layers: { captions: captionHashes, base: baseHashes },
      tools,
    });
    const afterSecond = chunkCacheKey({
      profile: 'final',
      range: secondChunk,
      encode: settings,
      frameRate: { num: 30, den: 1 },
      layers: { captions: changedCaptions, base: baseHashes },
      tools,
    });
    expect(afterFirst).toBe(beforeFirst);
    expect(afterSecond).not.toBe(beforeSecond);
  });

  it('separates profiles, ranges, rates and encode settings', () => {
    const baseOptions = {
      profile: 'final',
      range: firstChunk,
      encode: settings,
      frameRate: { num: 30, den: 1 },
      layers: { captions: captionHashes, base: baseHashes },
      tools,
    } as const;
    const baseKey = chunkCacheKey(baseOptions);
    expect(chunkCacheKey({ ...baseOptions, profile: 'draft' })).not.toBe(baseKey);
    expect(chunkCacheKey({ ...baseOptions, range: secondChunk })).not.toBe(baseKey);
    expect(chunkCacheKey({ ...baseOptions, frameRate: { num: 30000, den: 1001 } })).not.toBe(
      baseKey,
    );
    expect(chunkCacheKey({ ...baseOptions, encode: { ...settings, crf: 12 } })).not.toBe(baseKey);
  });

  it('keys the ffmpeg and x264 versions, so an upgrade never reuses old chunks', () => {
    // Finding 10: a new encoder can encode identical frames differently.
    const baseOptions = {
      profile: 'final',
      range: firstChunk,
      encode: settings,
      frameRate: { num: 30, den: 1 },
      layers: { captions: captionHashes },
      tools,
    } as const;
    const baseKey = chunkCacheKey(baseOptions);
    expect(chunkCacheKey({ ...baseOptions, tools: { ...tools, x264: 'core 165' } })).not.toBe(
      baseKey,
    );
    expect(chunkCacheKey({ ...baseOptions, tools: { ...tools, ffmpeg: '7.0' } })).not.toBe(baseKey);
  });

  it('rejects an empty layer set that would collide every timeline', () => {
    // Finding 10: `layers: {}` once keyed unrelated reels alike.
    expect(() =>
      chunkCacheKey({
        profile: 'final',
        range: firstChunk,
        encode: settings,
        frameRate: { num: 30, den: 1 },
        layers: {},
        tools,
      }),
    ).toThrow(CutwrightError);
  });

  it('rejects a malformed range', () => {
    expect(() =>
      chunkCacheKey({
        profile: 'final',
        range: { index: 0, startFrame: 10, endFrame: 10 },
        encode: settings,
        frameRate: { num: 30, den: 1 },
        layers: { captions: captionHashes },
        tools,
      }),
    ).toThrow(CutwrightError);
  });
});
