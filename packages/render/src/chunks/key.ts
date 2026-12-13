import { createHash } from 'node:crypto';

import { cacheKey } from '../../../core/src/index.js';

import type { ChunkEncodeSettings } from './encode.js';
import type { ChunkFrameRate, ChunkRange } from './plan.js';

/**
 * Chunk cache keys (task P8.13, F-97; architecture section 8): a chunk
 * is keyed by the content hashes of every input layer's frames in its
 * range plus the encode parameters. Changing a caption in one caption
 * group therefore changes only the frame hashes of the chunks that
 * overlap it, and every other chunk keeps its key and its cached file.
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
 * Digests one input layer's content hashes inside a chunk range. Frame
 * order is part of the digest, so a swapped pair of frames never reuses
 * the other's chunk.
 *
 * @param frameHashes - Every frame's content hash for one layer, in
 *   timeline order, from frame 0 of the whole timeline.
 * @param range - Chunk whose slice is digested.
 * @returns Lowercase hex SHA-256 of the range's frame hashes.
 * @throws {RangeError} When the layer has fewer hashes than the range
 *   end, or a hash is not a 64 character lowercase hex SHA-256.
 */
export function chunkRangeDigest(
  frameHashes: readonly string[],
  range: Pick<ChunkRange, 'startFrame' | 'endFrame'>,
): string {
  if (range.endFrame > frameHashes.length) {
    throw new RangeError(
      `Chunk range ${String(range.startFrame)}-${String(range.endFrame)} needs ${String(range.endFrame)} frame hashes, got ${String(frameHashes.length)}.`,
    );
  }
  const hash = createHash('sha256');
  // Frame numbers bound the slice; each hash is fixed-width hex, so
  // simple concatenation has no field ambiguity.
  hash.update(`${String(range.startFrame)}:${String(range.endFrame)}:`);
  for (let frame = range.startFrame; frame < range.endFrame; frame += 1) {
    const frameHash = frameHashes[frame] ?? '';
    if (!FRAME_HASH_PATTERN.test(frameHash)) {
      throw new RangeError(
        `Layer frame ${String(frame)} must be a 64 character lowercase hex SHA-256 hash; got "${frameHash}".`,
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
  frameRate: ChunkFrameRate;
  /** Per-layer, whole-timeline frame content hashes. */
  layers: Readonly<Record<string, readonly string[]>>;
}

/**
 * Builds the cache key of one render chunk: layer frame-range digests
 * as port inputs plus profile, range, rate and encode parameters as
 * params. Layers hash in sorted name order, so the caller's object key
 * order never changes the key.
 *
 * @param options - Profile, range, encode settings, rate and layers.
 * @returns Lowercase hex SHA-256 chunk cache key.
 * @throws {RangeError} When a layer is missing frames for the range, a
 *   frame hash is malformed, or the range is empty or negative.
 */
export function chunkCacheKey(options: ChunkCacheKeyOptions): string {
  const { range } = options;
  if (!Number.isInteger(range.startFrame) || !Number.isInteger(range.endFrame)) {
    throw new RangeError('Chunk range bounds must be whole frame numbers.');
  }
  if (range.startFrame < 0 || range.endFrame <= range.startFrame) {
    throw new RangeError(
      `Chunk range must be a positive frame span; got ${String(range.startFrame)}-${String(range.endFrame)}.`,
    );
  }
  const inputs = Object.keys(options.layers)
    .sort()
    .map((layerName) => ({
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
    tools: {},
    // The core key normalizes the rate, so 60/2 and 30/1 name one
    // chunk while 30000/1001 stays distinct (C3 timing contract).
    rate: options.frameRate,
  });
}
