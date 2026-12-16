/** Milliseconds in one UTC day. */
const MILLISECONDS_PER_DAY = 24 * 60 * 60 * 1000;

/** Milliseconds in one ISO week (Monday to Monday). */
const MILLISECONDS_PER_WEEK = 7 * MILLISECONDS_PER_DAY;

/**
 * Returns the Monday UTC date of the ISO week containing an instant.
 * UTC keeps week boundaries identical on every server timezone (C3).
 *
 * @param instant - ISO 8601 time string.
 * @returns The week start as `YYYY-MM-DD`.
 */
export function weekStartOf(instant: string): string {
  const date = new Date(instant);
  const daysSinceMonday = (date.getUTCDay() + 6) % 7;
  const mondayMs = Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate() - daysSinceMonday,
  );
  return new Date(mondayMs).toISOString().slice(0, 10);
}

/**
 * Converts a week start date (`YYYY-MM-DD`) to its UTC midnight.
 *
 * @param weekStart - Monday UTC date.
 * @returns Milliseconds since the Unix epoch.
 */
export function weekStartMs(weekStart: string): number {
  return Date.parse(`${weekStart}T00:00:00.000Z`);
}

/**
 * Returns the Monday UTC date of the week after a week start.
 *
 * @param weekStart - Monday UTC date.
 * @returns The following week start as `YYYY-MM-DD`.
 */
export function nextWeekStart(weekStart: string): string {
  return new Date(weekStartMs(weekStart) + MILLISECONDS_PER_WEEK).toISOString().slice(0, 10);
}
