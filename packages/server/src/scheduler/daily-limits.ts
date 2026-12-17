import { readDailyLimitSnapshot } from '@cutwright/db';
import type { DailyLimitSnapshot, DatabaseConnection } from '@cutwright/db';

/**
 * The daily-limit port the scheduler reads today's usage from and
 * records finished slot time through (P9.11). `ProjectService`
 * satisfies it directly in the dev server and tests; the database-backed
 * one below serves worker processes, whose projects live in PostgreSQL.
 */
export interface SchedulerDailyLimits {
  /**
   * Reads each project's daily limit and slot-seconds used today (UTC).
   *
   * @param now - The claim instant whose UTC day bounds the usage.
   * @returns Limits and used slot-seconds by project id.
   */
  dailyLimitSnapshot(now?: Date): Promise<DailyLimitSnapshot>;
  /**
   * Records slot-seconds one finished job attempt used for its project.
   *
   * @param projectId - Project the job belonged to.
   * @param slotSeconds - Elapsed slot-seconds to add to today's usage.
   * @returns The recorded total, or nothing when the source derives usage.
   */
  recordSlotUsage(projectId: string, slotSeconds: number): Promise<unknown>;
}

/**
 * Builds the database-backed daily-limit source for worker processes:
 * limits come from `projects.daily_slot_seconds` and today's usage from
 * the `runs` rows the worker mirrors for every finished attempt, so the
 * separate record call is a no-op (there is no daily-usage table).
 *
 * @param database - The server database connection.
 * @returns The daily-limit source.
 */
export function createDatabaseDailyLimits(database: DatabaseConnection): SchedulerDailyLimits {
  return {
    dailyLimitSnapshot: (now?: Date): Promise<DailyLimitSnapshot> =>
      readDailyLimitSnapshot(database, now ?? new Date()),
    recordSlotUsage: (): Promise<void> => Promise.resolve(),
  };
}
