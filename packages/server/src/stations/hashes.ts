import { canonicalJson } from '@cutwright/core';
import type { StationName } from '@cutwright/schema';

import { sha256Hex } from '../auth/service.js';
import type { StationOutputHashes } from '../contracts/stations.js';

/**
 * Canonical JSON is the frozen core serialiser
 * (`@cutwright/core`, `CR-E4501` for non-finite, undefined-array-item,
 * bigint and circular values): re-exported under the station name so
 * existing imports keep working without a second implementation that
 * could let distinct specs collide on one hash.
 */
export { canonicalJson };

/**
 * The spec keys each station's output is a function of (P9.09d): a later
 * change reopens an approved station only when one of its keys moved, so
 * a caption-text fix reopens captions and final but never script. The
 * manual drafter hashes exactly these slices until P12 agents render
 * real station outputs (F-123).
 */
const STATION_SPEC_KEYS: Readonly<Record<StationName, readonly string[]>> = {
  script: ['script', 'title'],
  takes: ['takes', 'choices', 'script'],
  'rough-cut': ['segments', 'markers', 'takes'],
  look: ['segments', 'overrides'],
  captions: ['segments', 'captions'],
  'graphics-sound': ['segments', 'cues', 'sound'],
  final: ['segments', 'captions', 'cues', 'sound', 'overrides', 'export'],
};

/**
 * SHA-256 of one text, as 64 lowercase hex characters (the digest shape
 * `edit_versions.spec_sha256` and `stations.output_hashes` store). This
 * is the one auth helper (`sha256Hex`) under the station name, so the
 * package keeps a single SHA-256 implementation.
 */
export const sha256HexOf: (text: string) => string = sha256Hex;

/**
 * The output hashes of one station over one spec (P9.09d): one hash per
 * present slice key, plus a whole-slice hash under `output`, so a key
 * appearing or disappearing also counts as a change. Approval stores
 * these; invalidation compares a re-plan's hashes against them.
 *
 * @param spec - The edit spec the station would render.
 * @param station - The station name whose slice to hash.
 * @returns Asset key to SHA-256, as stored on approval.
 */
export function computeStationOutputHashes(
  spec: Readonly<Record<string, unknown>>,
  station: StationName,
): StationOutputHashes {
  const keys = STATION_SPEC_KEYS[station];
  const hashes: Record<string, string> = {};
  const slice: Record<string, unknown> = {};
  for (const key of keys) {
    if (Object.hasOwn(spec, key)) {
      slice[key] = spec[key];
      hashes[key] = sha256Hex(canonicalJson(spec[key]));
    }
  }
  hashes.output = sha256Hex(`${station}\n${canonicalJson(slice)}`);
  return hashes;
}
