import { createHash } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';

import { canonicalJson } from '../canonical.js';
import type { CacheKeyInput } from '../graph.js';
import type { Rate } from '../time.js';

import { cacheArgumentError, cacheIoError } from './errors.js';
import { SHA256_PATTERN } from './types.js';

/**
 * Computes the cache key of one node execution (architecture section 4):
 * the SHA-256 of the canonical JSON of the kind, kind version, params,
 * input hashes and tool versions, so identical inputs always produce
 * the identical key regardless of object key order.
 *
 * Input order is significant: `inputs` is a list of (port, hash) pairs
 * hashed in order, so callers pass them in port order; kind-supplied
 * `extraInputs` hash after them in their own order. Params and tools key order
 * and `undefined` param fields never change the key. A supplied
 * `rate` joins the key in normalized form, so 60/2 and 30/1 hash
 * alike while 30000/1001 hashes differently (R5b P1 major 2).
 *
 * @param input - Kind, kind version, params, input hashes and tools.
 * @returns The lowercase hex SHA-256 cache key for `input`.
 * @throws {CutwrightError} CR-E4501 when `params` is not plain JSON data
 *   with finite numbers; CR-E4504 when `rate` is not a positive
 *   integer ratio.
 */
export function cacheKey(input: CacheKeyInput): string {
  const normalizedRate = input.rate === undefined ? undefined : normalizeRate(input.rate);
  const canonical = canonicalJson({
    kind: input.kind,
    kindVersion: input.kindVersion,
    params: input.params,
    inputs: input.inputs,
    // Kind-supplied extra hashes join only when present, so kinds
    // without them keep their plain key.
    ...(input.extraInputs === undefined || input.extraInputs.length === 0
      ? {}
      : { extraInputs: [...input.extraInputs] }),
    tools: input.tools,
    ...(normalizedRate === undefined ? {} : { rate: normalizedRate }),
    // Param-referenced file hashes join the key only when a kind
    // declares them, so kinds without them keep their plain key.
    ...(input.paramFiles === undefined || input.paramFiles.length === 0
      ? {}
      : { paramFiles: input.paramFiles }),
  });
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Reduces a frame rate ratio by its greatest common divisor, so equal
 * ratios hash and compare alike wherever they are written (60/2 and
 * 30/1 are the same rate).
 *
 * @param rate - Candidate rate to validate and reduce.
 * @returns The reduced rate.
 * @throws {CutwrightError} CR-E4504 when either part is not a positive
 *   whole number.
 */
export function normalizeRate(rate: Rate): Rate {
  if (
    !Number.isInteger(rate.num) ||
    !Number.isInteger(rate.den) ||
    rate.num <= 0 ||
    rate.den <= 0
  ) {
    throw cacheArgumentError(
      `Frame rate must be a positive whole-number ratio; got ${String(rate.num)}/${String(rate.den)}.`,
      { rate: { num: rate.num, den: rate.den } },
    );
  }
  let numerator = rate.num;
  let denominator = rate.den;
  while (denominator !== 0) {
    const remainder = numerator % denominator;
    numerator = denominator;
    denominator = remainder;
  }
  const divisor = numerator;
  return { num: rate.num / divisor, den: rate.den / divisor };
}

/**
 * Digests one layer's frame hashes inside one frame range (task
 * P8.13, F-97): the range-key half of this cache. The digest covers
 * the bound labels plus the concatenated per-frame hashes in range
 * order, so a change outside the range leaves the digest (and any
 * chunk keyed by it) untouched while a change inside always moves
 * it. The render chunk keys hash their layers through this helper,
 * so the range rule lives with the cache keys it feeds (F-04).
 *
 * @param frameHashes - Every frame's lowercase hex SHA-256 content
 *   hash for one layer, in timeline order from frame 0.
 * @param startFrame - First frame of the range, inclusive.
 * @param endFrame - Frame after the range, exclusive.
 * @returns Lowercase hex SHA-256 of the range's frame hashes.
 * @throws {CutwrightError} CR-E4504 when the bounds are not a positive
 *   whole-number span inside the layer, or a hash in range is not a
 *   64 character lowercase hex SHA-256.
 */
export function frameRangeDigest(
  frameHashes: readonly string[],
  startFrame: number,
  endFrame: number,
): string {
  if (!Number.isInteger(startFrame) || !Number.isInteger(endFrame)) {
    throw cacheArgumentError('Frame range bounds must be whole frame numbers.', {
      startFrame,
      endFrame,
    });
  }
  if (startFrame < 0 || endFrame <= startFrame) {
    throw cacheArgumentError(
      `Frame range must be a positive frame span; got ${String(startFrame)}-${String(endFrame)}.`,
      { startFrame, endFrame },
    );
  }
  if (endFrame > frameHashes.length) {
    throw cacheArgumentError(
      `Frame range ${String(startFrame)}-${String(endFrame)} needs ${String(endFrame)} frame hashes, got ${String(frameHashes.length)}.`,
      { startFrame, endFrame, frameHashCount: frameHashes.length },
    );
  }
  const hash = createHash('sha256');
  // Frame numbers bound the digest and each hash is fixed-width hex,
  // so plain concatenation has no field ambiguity.
  hash.update(`${String(startFrame)}:${String(endFrame)}:`);
  for (let frame = startFrame; frame < endFrame; frame += 1) {
    const frameHash = frameHashes[frame] ?? '';
    if (!SHA256_PATTERN.test(frameHash)) {
      throw cacheArgumentError(
        `Layer frame ${String(frame)} must be a 64 character lowercase hex SHA-256 hash; got "${frameHash}".`,
        { frame, frameHash },
      );
    }
    hash.update(frameHash);
  }
  return hash.digest('hex');
}

/**
 * Writes one whole chunk to an open file handle, looping over the
 * short writes `FileHandle.write` is allowed to report until every
 * byte has landed (R5b P1 blocker 4): a caller that hashes the whole
 * chunk after a partial write would otherwise publish truncated
 * content under the full-content name.
 *
 * @param handle - Open file handle to write to.
 * @param chunk - Bytes to write completely.
 * @throws {CutwrightError} CR-E4503 when a write fails or makes no
 *   progress.
 */
export async function writeAllToFileHandle(handle: FileHandle, chunk: Uint8Array): Promise<void> {
  const buffer: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  let offset = 0;
  while (offset < buffer.length) {
    let bytesWritten: number;
    try {
      bytesWritten = (await handle.write(buffer, offset, buffer.length - offset)).bytesWritten;
    } catch (error) {
      throw cacheIoError('Writing cache data failed.', error);
    }
    if (bytesWritten <= 0) {
      throw cacheIoError(
        'Writing cache data made no progress.',
        new Error(`write returned ${String(bytesWritten)} bytes written`),
      );
    }
    offset += bytesWritten;
  }
}
