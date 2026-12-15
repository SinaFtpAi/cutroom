import type { ProjectRecord } from './store.js';

/**
 * The per-project daily slot limit (`plan/factory.md` section 4a, P9.11):
 * when a project's queue passes its `daily_slot_seconds`, its new work
 * waits with a visible reason instead of crowding the others. These pure
 * helpers are the one definition of that rule; the project service feeds
 * them today's recorded usage, and the scheduler feeds each claim the
 * snapshot from its daily-limit source so the shared queue selector and
 * SQL claim predicate hold the same jobs back.
 */

/**
 * The UTC day key (`YYYY-MM-DD`) a daily limit window belongs to. Limits
 * reset at UTC midnight: one shared machine runs many instances, and a
 * local midnight would differ per host while slot accounting must not.
 *
 * @param date - The instant to key.
 * @returns The `YYYY-MM-DD` day key.
 */
export function utcDayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Whether a project has spent its daily slot budget: usage at or past
 * the limit waits (a job that would cross the limit does not start), and
 * a null limit never waits.
 *
 * @param dailySlotSeconds - The project's limit, or null for no limit.
 * @param usedSlotSeconds - Slot-seconds already used today (UTC).
 * @returns True when the project is over its limit.
 */
export function isOverDailyLimit(
  dailySlotSeconds: number | null,
  usedSlotSeconds: number,
): boolean {
  return dailySlotSeconds !== null && usedSlotSeconds >= dailySlotSeconds;
}

/**
 * The visible reason one project's jobs wait, or null when they may run.
 * The Queue page and the soak harness show this line verbatim.
 *
 * @param project - The project to judge (name and limit).
 * @param usedSlotSeconds - Slot-seconds already used today (UTC).
 * @returns The reason line, or null when the project is within its limit.
 */
export function dailyLimitWaitReason(
  project: Pick<ProjectRecord, 'name' | 'dailySlotSeconds'>,
  usedSlotSeconds: number,
): string | null {
  if (!isOverDailyLimit(project.dailySlotSeconds, usedSlotSeconds)) {
    return null;
  }
  return (
    `Project ${project.name} passed its daily limit of ${String(project.dailySlotSeconds)} ` +
    `slot-seconds (used ${String(usedSlotSeconds)} today); its jobs wait until the next UTC day.`
  );
}
