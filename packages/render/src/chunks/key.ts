import { createHash } from 'node:crypto';

import { cacheKey } from '@cutroom/core';
import type { Rate } from '@cutroom/core';

import { invalidCacheKeyError, malformedTimelineError } from './errors.js';
import type { ChunkEncodeSettings } from './encode.js';
import type { ChunkRange } from './plan.js';

/**
 * Chunk cache keys (task P8.13, F-97; architecture section 8): a chunk
 * is keyed by the content hashes of every input layer's frames in its
 * range plus the encode parameters and the tool versions that produce
 * it. Changing a caption in one caption group therefore changes only
 * the frame hashes of the chunks that overlap it, and every other chunk
 * keeps its key and its cached file.
 *
 * The key itself goes through the core `cacheKey` builder (F-04), so a
 * chunk key obeys the same canonical JSON, rate normalization and tool
 * version rules as every node cache key.
 */

/** Kind name a chunk key hashes under; changing it invalidates chunks. */
const CHUNK_KEY_KIND = 'render-chunk';

/** Version of the chunk key shape, part of every key like a node version. */
const CHUNK_KEY_VERSION = '1';

/** Lowercase hex SHA-256 shape every frame hash has. */
const FRAME_HASH_PATTERN = /^[0-9a-f]{64}$/;

/**
 * Versions of the tools that produce a chunk. They are part of the key
 * because a new ffmpeg or x264 build can encode the same frames
 * differently, so an old chunk must not be reused after an upgrade.
 */
export interface ChunkToolVersions {
  /** `ffmpeg -version` banner, first line. */
  ffmpeg: string;
  /** x264 encoder build string, for example from `ffmpeg -encoders`. */
  x264: string;
}

/**
 * Digests one input layer's content hashes inside a chunk range. Frame
 * order is part of the digest, so a swapped pair of frames never reuses
 * the other's chunk.
 *
 * @param frameHashes - Every frame's content hash for one layer, in
 *   timeline order, from frame 0 of the whole timeline.
 * @param range - Chunk whose slice is digested.
 * @returns Lowercase hex SHA-256 of the range's frame hashes.
 * @throws {CutroomError} CR-E4102 when the range is negative or empty;
 *   CR-E4504 when the layer has fewer hashes than the range end, or a
 *   hash is not a 64 character lowercase hex SHA-256.
 */
export function chunkRangeDigest(
  frameHashes: readonly string[],
  range: Pick<ChunkRange, 'startFrame' | 'endFrame'>,
): string {
  if (!Number.isInteger(range.startFrame) || !Number.isInteger(range.endFrame)) {
    throw malformedTimelineError('Chunk range bounds must be whole frame numbers.', {
      startFrame: range.startFrame,
      endFrame: range.endFrame,
    });
  }
  if (range.startFrame < 0 || range.endFrame <= range.startFrame) {
    throw malformedTimelineError(
      `Chunk range must be a positive frame span; got ${String(range.startFrame)}-${String(range.endFrame)}.`,
      { startFrame: range.startFrame, endFrame: range.endFrame },
    );
  }
  if (range.endFrame > frameHashes.length) {
    throw invalidCacheKeyError(
      `Chunk range ${String(range.startFrame)}-${String(range.endFrame)} needs ${String(range.endFrame)} frame hashes, got ${String(frameHashes.length)}.`,
      {
        startFrame: range.startFrame,
        endFrame: range.endFrame,
        frameHashCount: frameHashes.length,
      },
    );
  }
  const hash = createHash('sha256');
  // Frame numbers bound the slice; each hash is fixed-width hex, so
  // simple concatenation has no field ambiguity.
  hash.update(`${String(range.startFrame)}:${String(range.endFrame)}:`);
  for (let frame = range.startFrame; frame < range.endFrame; frame += 1) {
    const frameHash = frameHashes[frame] ?? '';
    if (!FRAME_HASH_PATTERN.test(frameHash)) {
      throw invalidCacheKeyError(
        `Layer frame ${String(frame)} must be a 64 character lowercase hex SHA-256 hash; got "${frameHash}".`,
        { frame, frameHash },
      );
    }
    hash.update(frameHash);
  }
  return hash.digest('hex');
}

/** Options for {@link chunkCacheKey}. */
export interface ChunkCacheKeyOptions {
  /** Render profile id (`draft` or `final`), so profiles never share a key. */
  profile: string;
  /** Chunk being keyed. */
  range: ChunkRange;
  /** Encode parameters that reach the chunk. */
  encode: ChunkEncodeSettings;
  /** Timeline rate the chunk is encoded at. */
  frameRate: Rate;
  /**
   * Per-layer, whole-timeline frame content hashes. At least one layer
   * is required: an empty map would key every timeline of the same
   * length and settings to one chunk.
   */
  layers: Readonly<Record<string, readonly string[]>>;
  /** Tool versions that produce the chunk; see {@link ChunkToolVersions}. */
  tools: ChunkToolVersions;
}

/**
 * Builds the cache key of one render chunk: layer frame-range digests
 * as port inputs plus profile, range, rate, encode parameters and tool
 * versions as params. Layers hash in sorted name order, so the caller's
 * object key order never changes the key.
 *
 * @param options - Profile, range, encode settings, rate, layers and tools.
 * @returns Lowercase hex SHA-256 chunk cache key.
 * @throws {CutroomError} CR-E4102 when the range is empty or negative or
 *   no layer is given; CR-E4504 when a layer is missing frames for the
 *   range or a frame hash is malformed.
 */
export function chunkCacheKey(options: ChunkCacheKeyOptions): string {
  const { range } = options;
  if (!Number.isInteger(range.startFrame) || !Number.isInteger(range.endFrame)) {
    throw malformedTimelineError('Chunk range bounds must be whole frame numbers.', {
      startFrame: range.startFrame,
      endFrame: range.endFrame,
    });
  }
  if (range.startFrame < 0 || range.endFrame <= range.startFrame) {
    throw malformedTimelineError(
      `Chunk range must be a positive frame span; got ${String(range.startFrame)}-${String(range.endFrame)}.`,
      { startFrame: range.startFrame, endFrame: range.endFrame },
    );
  }
  const layerNames = Object.keys(options.layers).sort();
  if (layerNames.length === 0) {
    throw malformedTimelineError(
      'A chunk key needs at least one input layer; an empty layer set would collide.',
      { startFrame: range.startFrame, endFrame: range.endFrame },
    );
  }
  const inputs = layerNames.map((layerName) => ({
    portName: layerName,
    sha256: chunkRangeDigest(options.layers[layerName] ?? [], range),
  }));
  return cacheKey({
    kind: CHUNK_KEY_KIND,
    kindVersion: CHUNK_KEY_VERSION,
    params: {
      profile: options.profile,
      startFrame: range.startFrame,
      endFrame: range.endFrame,
      encode: {
        width: options.encode.width,
        height: options.encode.height,
        crf: options.encode.crf,
        preset: options.encode.preset,
        pixelFormat: options.encode.pixelFormat,
      },
    },
    inputs,
    tools: {
      ffmpeg: options.tools.ffmpeg,
      x264: options.tools.x264,
    },
    // The core key normalizes the rate, so 60/2 and 30/1 name one
    // chunk while 30000/1001 stays distinct (C3 timing contract).
    rate: options.frameRate,
  });
}
