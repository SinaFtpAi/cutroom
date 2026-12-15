import { issueError } from './errors.js';
import { ISSUES_ARGUMENT_CODE } from './vocabularies.js';

/**
 * Parses an ISO timestamp to epoch milliseconds; unknown text sorts as
 * the epoch instead of producing NaN comparisons.
 *
 * @param value - Stored or received ISO timestamp.
 * @returns Milliseconds since the epoch.
 */
export function timestampMs(value: string): number {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * Compares two ISO timestamps by instant, returning their millisecond
 * difference so callers can order mixed-offset values correctly.
 *
 * @param first - First ISO timestamp.
 * @param second - Second ISO timestamp.
 * @returns Negative, zero or positive when first is earlier, equal or later.
 */
export function compareTimestamps(first: string, second: string): number {
  return timestampMs(first) - timestampMs(second);
}

/**
 * Normalizes a received timestamp to UTC ISO so offset-bearing sync
 * times compare and sort correctly against `Z` times.
 *
 * @param value - ISO 8601 timestamp, optionally with a UTC offset.
 * @returns The same instant as `YYYY-MM-DDTHH:mm:ss.sssZ`.
 * @throws {IssueError} CR-E4703 when the timestamp cannot be parsed.
 */
export function normaliseTimestamp(value: string): string {
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    throw issueError(
      ISSUES_ARGUMENT_CODE,
      `The issue event time '${value}' is not a valid ISO timestamp.`,
      'Pass an ISO 8601 date-time such as 2026-12-15T09:00:00.000Z, optionally with a UTC offset.',
      { at: value },
    );
  }
  return new Date(parsed).toISOString();
}

/**
 * Returns the earlier of two ISO timestamps by instant, not raw text.
 *
 * @param first - One ISO timestamp.
 * @param second - Another ISO timestamp.
 * @returns The earlier timestamp text.
 */
export function minTimestamp(first: string, second: string): string {
  return timestampMs(first) <= timestampMs(second) ? first : second;
}

/**
 * Returns the later of two ISO timestamps by instant, not raw text.
 *
 * @param first - One ISO timestamp.
 * @param second - Another ISO timestamp.
 * @returns The later timestamp text.
 */
export function maxTimestamp(first: string, second: string): string {
  return timestampMs(first) >= timestampMs(second) ? first : second;
}
