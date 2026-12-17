import type { ProjectPriority } from '@cutwright/schema';

import type { InboxItem } from '../api/client.js';
import { formatDate, formatNumber, translate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';

/**
 * Inbox ordering and review-time text (task P10.02). The order is the
 * one `plan/factory.md` section 4a names: priority first, then the
 * nearest deadline, then the longest waiting time. The server is
 * asked to send this order, and the app re-applies it here so a stale
 * or unordered reply still reads correctly; the input array is never
 * mutated.
 */

/**
 * The rank of one project priority, most urgent highest. The values
 * match `PROJECT_PRIORITY_RANK` in `@cutwright/db`, so the app and the
 * job queue sort the same way.
 */
const PRIORITY_RANKS: Readonly<Record<ProjectPriority, number>> = {
  urgent: 3,
  high: 2,
  normal: 1,
  low: 0,
};

/**
 * The rank of one priority for sorting, urgent highest.
 *
 * @param priority - The project priority.
 * @returns Its rank.
 */
export function priorityRank(priority: ProjectPriority): number {
  return PRIORITY_RANKS[priority];
}

/**
 * The time of an ISO 8601 value, or null when it does not parse, so
 * an unreadable deadline sorts last instead of breaking the order.
 *
 * @param value - The value to parse.
 * @returns Milliseconds since the epoch, or null.
 */
function parseTimeMs(value: string | null): number | null {
  if (value === null) {
    return null;
  }
  const timeMs = Date.parse(value);
  return Number.isNaN(timeMs) ? null : timeMs;
}

/**
 * A deadline value as display text in the user's language, or null
 * when there is none or it does not parse. The API boundary already
 * rejects unreadable deadlines, but a page must never crash on one
 * that reaches it another way: `formatDate` throws a `RangeError`
 * for an invalid date, and there is no error boundary above these
 * pages. Callers show nothing (or the no-deadline words) for null.
 *
 * @param value - An ISO 8601 deadline, or null.
 * @param language - The language to write in.
 * @returns The formatted date, or null.
 */
export function formatDeadlineText(value: string | null, language: AppLanguage): string | null {
  const timeMs = parseTimeMs(value);
  if (timeMs === null) {
    return null;
  }
  return formatDate(new Date(timeMs), language);
}

/**
 * Orders inbox items by priority (urgent first), then deadline
 * (earliest first, items without a readable deadline last), then
 * waiting time (longest waiting first). Equal items keep their given
 * order.
 *
 * @param items - The items to order.
 * @returns A new ordered array; the input is not mutated.
 */
export function orderInboxItems(items: readonly InboxItem[]): InboxItem[] {
  return [...items].sort((first, second) => {
    const byPriority = priorityRank(second.priority) - priorityRank(first.priority);
    if (byPriority !== 0) {
      return byPriority;
    }
    const firstDeadline = parseTimeMs(first.deadline);
    const secondDeadline = parseTimeMs(second.deadline);
    if (firstDeadline !== secondDeadline) {
      if (firstDeadline === null) {
        return 1;
      }
      if (secondDeadline === null) {
        return -1;
      }
      return firstDeadline - secondDeadline;
    }
    const firstWaiting = parseTimeMs(first.waitingSince);
    const secondWaiting = parseTimeMs(second.waitingSince);
    if (firstWaiting !== secondWaiting) {
      if (firstWaiting === null) {
        return 1;
      }
      if (secondWaiting === null) {
        return -1;
      }
      // The item that started waiting earlier has waited longer.
      return firstWaiting - secondWaiting;
    }
    return first.id.localeCompare(second.id);
  });
}

/**
 * A duration in seconds as plain words in one language: whole
 * minutes below an hour (rounding up, so "1 minute" never means
 * zero), then hours with at most one decimal. Persian numbers use
 * Persian digits through {@link formatNumber}.
 *
 * @param seconds - The duration in seconds.
 * @param language - The language to write in.
 * @returns The duration text, for example `12 minutes`.
 */
export function formatDurationSeconds(seconds: number, language: AppLanguage): string {
  const safeSeconds = Math.max(0, seconds);
  if (safeSeconds < 3600) {
    const minutes = Math.ceil(safeSeconds / 60);
    const unitKey = minutes === 1 ? 'common.minute' : 'common.minutes';
    return `${formatNumber(minutes, language)} ${translate(language, unitKey)}`;
  }
  const hours = Math.round(safeSeconds / 360) / 10;
  const unitKey = hours === 1 ? 'common.hour' : 'common.hours';
  const hoursText = new Intl.NumberFormat(language === 'fa' ? 'fa-IR' : 'en-US', {
    useGrouping: false,
    maximumFractionDigits: 1,
  }).format(hours);
  return `${hoursText} ${translate(language, unitKey)}`;
}

/**
 * The estimated review time of one inbox item, when the server sent
 * one from past holds.
 *
 * @param item - The inbox item.
 * @param language - The language to write in.
 * @returns The estimate text, or null when there is none.
 */
export function reviewEstimateText(item: InboxItem, language: AppLanguage): string | null {
  if (item.reviewEstimateSeconds === null) {
    return null;
  }
  return formatDurationSeconds(item.reviewEstimateSeconds, language);
}

/**
 * How long one inbox item has been waiting, when the server sent the
 * waiting start. A start in the future (clock skew) reads as zero.
 *
 * @param item - The inbox item.
 * @param language - The language to write in.
 * @param nowMs - The current time in milliseconds.
 * @returns The waiting duration text, or null when unknown.
 */
export function waitingText(item: InboxItem, language: AppLanguage, nowMs: number): string | null {
  const waitingSinceMs = parseTimeMs(item.waitingSince);
  if (waitingSinceMs === null) {
    return null;
  }
  return formatDurationSeconds(Math.max(0, (nowMs - waitingSinceMs) / 1000), language);
}
