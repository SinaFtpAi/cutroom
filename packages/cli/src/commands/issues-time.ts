/**
 * Timestamp comparison helper for issue commands: sorts by actual
 * instant so server or workspace timestamps with a UTC offset order
 * correctly against UTC `Z` strings.
 */

/**
 * Parses an ISO timestamp to epoch milliseconds; missing or malformed
 * values sort as the epoch instead of producing NaN comparisons.
 *
 * @param value - ISO timestamp text, when present.
 * @returns Milliseconds since the epoch.
 */
export function issueTimestampMs(value: string | undefined): number {
  if (value === undefined || value === '') {
    return 0;
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * Compares two optional ISO timestamps by instant, ascending.
 *
 * @param left - First timestamp, when present.
 * @param right - Second timestamp, when present.
 * @returns Negative, zero or positive when left is earlier, equal or later.
 */
export function compareIssueTimestamps(
  left: string | undefined,
  right: string | undefined,
): number {
  return issueTimestampMs(left) - issueTimestampMs(right);
}
