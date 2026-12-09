/**
 * Cache-key surface of the content store, re-exported from the graph module
 * where architecture section 4 freezes it.
 *
 * The store itself (canonical JSON, blob layout, write-then-rename, prune)
 * is implemented in P1.08; exporting the frozen key types from here keeps
 * one obvious import path for callers that are only hashing executions.
 */
export { cacheKey } from './graph.js';
export type { CacheKeyInput } from './graph.js';
