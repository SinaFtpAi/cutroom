/**
 * Chunked render and splice (task P8.13, F-97): the planner, chunk key,
 * closed-GOP encoder arguments, on-disk chunk cache and concat splice.
 *
 * Exported through this folder so the render package keeps one named
 * home for chunk behaviour and callers never import a deep file.
 */

export { ChunkCache } from './cache.js';
export { buildChunkEncodeArgs, seamFramesForChunks } from './encode.js';
export type { BuildChunkEncodeArgsOptions, ChunkEncodeSettings } from './encode.js';
export { chunkCacheKey, chunkRangeDigest } from './key.js';
export type { ChunkCacheKeyOptions, ChunkToolVersions } from './key.js';
export { planRenderChunks } from './plan.js';
export type { ChunkRange, PlanRenderChunksOptions } from './plan.js';
export { buildConcatList, buildSpliceArgs, renderChunked } from './splice.js';
export type {
  BuildConcatListOptions,
  BuildSpliceArgsOptions,
  ChunkedRenderReport,
  RenderChunkedOptions,
} from './splice.js';
