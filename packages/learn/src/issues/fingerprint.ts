import { createHash } from 'node:crypto';

/**
 * Inputs of one issue fingerprint (architecture section 16), mirrored
 * from `@cutwright/core`: `sha256(canonicalJSON({code, nodeKind,
 * nodeVersion, presetFamily, message: normalise(message)}))`.
 */
export interface IssueFingerprintInput {
  /** Finding code of the failure, when it has one. */
  code?: string;
  /** Graph node kind that failed, when known. */
  nodeKind?: string;
  /** Version of the node kind that failed, when known. */
  nodeVersion?: string;
  /** Preset family as `<creator>/<kind>`, when known. */
  presetFamily?: string;
  /** Failure message or report text; normalised before hashing. */
  message: string;
}

/**
 * ISO date-time with a `T` or space separator, optional seconds and
 * zone. Matched after lowercasing, so the zone is `z` here.
 */
const ISO_DATETIME_PATTERN =
  /\b\d{4}-\d{2}-\d{2}[t ]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:z|[+-]\d{2}:?\d{2})?\b/g;

/** ISO calendar date without a time part. */
const ISO_DATE_PATTERN = /\b\d{4}-\d{2}-\d{2}\b/g;

/** Clock time such as `12:34` or `12:34:56.5`. */
const CLOCK_TIME_PATTERN = /\b\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\b/g;

/** UUID in canonical hyphenated form. */
const UUID_PATTERN = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g;

/** SHA-256 hex digest (64 lowercase hex characters). */
const SHA256_PATTERN = /\b[0-9a-f]{64}\b/g;

/** SHA-1 hex digest (40 lowercase hex characters, for example a git hash). */
const SHA1_PATTERN = /\b[0-9a-f]{40}\b/g;

/** Windows absolute path: a drive path or a UNC path. */
const WINDOWS_PATH_PATTERN = /(?:[a-z]:\\|\\\\)[^\s"']*/g;

/**
 * Unix absolute path: one or more `/segment` parts, with a lookbehind so
 * a slash inside a relative path does not start a match halfway through.
 */
const UNIX_PATH_PATTERN = /(?<![a-z0-9._~+@%=-])(?:\/[a-z0-9._~+@%=-]+)+\/?/g;

/**
 * Workspace-relative path with at least one separator, such as
 * `presets/demo/reel.yaml` or `./edit.yaml`.
 */
const RELATIVE_PATH_PATTERN = /(?:\b[.=~+-]*[a-z0-9._~+@%=-]+\/)+(?:[a-z0-9._~+@%=-]*)/g;

/**
 * A run of digits (Latin, Persian or Arabic-Indic) with an optional
 * decimal or thousands tail.
 */
const NUMBER_PATTERN = /[\d\u06F0-\u06F9\u0660-\u0669]+(?:[.,][\d\u06F0-\u06F9\u0660-\u0669]+)*/g;

/**
 * Normalises one failure message for fingerprinting (architecture
 * section 16): lowercases the text, replaces times, hashes, paths and
 * numbers with placeholders, and collapses whitespace. Mirroring the
 * core order keeps fingerprints comparable across packages.
 *
 * @param message - Failure message or report text to normalise.
 * @returns The normalised message.
 */
export function normaliseIssueMessage(message: string): string {
  return message
    .toLowerCase()
    .replace(ISO_DATETIME_PATTERN, '<time>')
    .replace(ISO_DATE_PATTERN, '<time>')
    .replace(CLOCK_TIME_PATTERN, '<time>')
    .replace(UUID_PATTERN, '<hash>')
    .replace(SHA256_PATTERN, '<hash>')
    .replace(SHA1_PATTERN, '<hash>')
    .replace(WINDOWS_PATH_PATTERN, '<path>')
    .replace(UNIX_PATH_PATTERN, '<path>')
    .replace(RELATIVE_PATH_PATTERN, '<path>')
    .replace(NUMBER_PATTERN, '<number>')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Serialises the fingerprint inputs as canonical JSON: sorted keys, no
 * whitespace and absent optional fields dropped. Values are strings
 * only, so `JSON.stringify` matches the core canonical text exactly.
 *
 * @param input - Fingerprint inputs with the normalized message.
 * @returns The canonical JSON text.
 */
function canonicalFingerprintJson(input: IssueFingerprintInput): string {
  const entries = Object.entries({
    code: input.code,
    nodeKind: input.nodeKind,
    nodeVersion: input.nodeVersion,
    presetFamily: input.presetFamily,
    message: normaliseIssueMessage(input.message),
  })
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .sort(([leftKey], [rightKey]) => (leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0));
  const body = entries.map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`);
  return `{${body.join(',')}}`;
}

/**
 * Computes the fingerprint of one issue: the SHA-256 of the canonical
 * JSON of the code, node kind, node version, preset family and
 * normalised message.
 *
 * @param input - Fingerprint inputs; the message is normalised here.
 * @returns The lowercase hex SHA-256 fingerprint.
 */
export function fingerprintIssue(input: IssueFingerprintInput): string {
  return createHash('sha256').update(canonicalFingerprintJson(input), 'utf8').digest('hex');
}
