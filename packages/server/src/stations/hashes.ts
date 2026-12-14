import { createHash } from 'node:crypto';

import type { StationName } from '@cutroom/schema';

import type { StationOutputHashes } from '../contracts/stations.js';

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
 * Serialises one JSON value with object keys sorted at every depth, so
 * two specs that differ only in key order hash identically.
 *
 * @param value - The JSON value to serialise.
 * @returns The canonical JSON text.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    const body = entries
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(',');
    return `{${body}}`;
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  return 'null';
}

/**
 * SHA-256 of one text, as 64 lowercase hex characters (the digest shape
 * `edit_versions.spec_sha256` and `stations.output_hashes` store).
 *
 * @param text - The text to hash.
 * @returns The lowercase hex digest.
 */
export function sha256HexOf(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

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
      hashes[key] = sha256HexOf(canonicalJson(spec[key]));
    }
  }
  hashes.output = sha256HexOf(`${station}\n${canonicalJson(slice)}`);
  return hashes;
}
