import { describe, expect, it } from 'vitest';

import type { InboxItem } from '../src/api/client.js';
import {
  formatDurationSeconds,
  orderInboxItems,
  priorityRank,
  reviewEstimateText,
  waitingText,
} from '../src/inbox/inbox.js';

/**
 * Inbox ordering and review estimates (task P10.02): the order follows
 * `plan/factory.md` section 4a (priority, then deadline, then waiting
 * time), and an estimate or a waiting time reads in the user's digits.
 */

const NOW_MS = Date.parse('2026-12-14T12:00:00.000Z');

/**
 * Builds one inbox item with the given ordering fields.
 *
 * @param overrides - Fields to set on the item.
 * @returns The inbox item.
 */
function inboxItem(overrides: Partial<InboxItem>): InboxItem {
  return {
    id: 'station-1',
    title: 'Reel 16',
    editId: 'edit-1',
    projectId: 'project-1',
    projectName: 'Launch series',
    stationId: 'station-1',
    stationName: 'captions',
    priority: 'normal',
    deadline: null,
    waitingSince: null,
    reviewEstimateSeconds: null,
    ...overrides,
  };
}

describe('priorityRank', () => {
  it('ranks urgent above high, normal and low', () => {
    expect(priorityRank('urgent')).toBeGreaterThan(priorityRank('high'));
    expect(priorityRank('high')).toBeGreaterThan(priorityRank('normal'));
    expect(priorityRank('normal')).toBeGreaterThan(priorityRank('low'));
  });
});

describe('orderInboxItems', () => {
  it('orders by priority, then deadline, then waiting time', () => {
    const items = [
      inboxItem({ id: 'low', priority: 'low', deadline: '2026-12-10T00:00:00.000Z' }),
      inboxItem({
        id: 'urgent-later-deadline',
        priority: 'urgent',
        deadline: '2026-12-20T00:00:00.000Z',
      }),
      inboxItem({
        id: 'urgent-earlier-deadline',
        priority: 'urgent',
        deadline: '2026-12-15T00:00:00.000Z',
        waitingSince: '2026-12-14T11:00:00.000Z',
      }),
      inboxItem({
        id: 'urgent-earlier-deadline-older',
        priority: 'urgent',
        deadline: '2026-12-15T00:00:00.000Z',
        waitingSince: '2026-12-14T09:00:00.000Z',
      }),
      inboxItem({ id: 'no-deadline', priority: 'urgent', deadline: null }),
    ];
    expect(orderInboxItems(items, NOW_MS).map((item) => item.id)).toEqual([
      'urgent-earlier-deadline-older',
      'urgent-earlier-deadline',
      'urgent-later-deadline',
      'no-deadline',
      'low',
    ]);
  });

  it('does not mutate the input order', () => {
    const items = [
      inboxItem({ id: 'b', priority: 'low' }),
      inboxItem({ id: 'a', priority: 'urgent' }),
    ];
    orderInboxItems(items, NOW_MS);
    expect(items.map((item) => item.id)).toEqual(['b', 'a']);
  });

  it('keeps an item with an unreadable deadline after dated ones at its priority', () => {
    const items = [
      inboxItem({ id: 'unreadable', priority: 'high', deadline: 'not-a-date' }),
      inboxItem({ id: 'dated', priority: 'high', deadline: '2026-12-20T00:00:00.000Z' }),
    ];
    expect(orderInboxItems(items, NOW_MS).map((item) => item.id)).toEqual(['dated', 'unreadable']);
  });
});

describe('formatDurationSeconds', () => {
  it('formats seconds as whole minutes, rounding up', () => {
    expect(formatDurationSeconds(61, 'en')).toBe('2 minutes');
    expect(formatDurationSeconds(60, 'en')).toBe('1 minute');
    expect(formatDurationSeconds(720, 'en')).toBe('12 minutes');
  });

  it('formats an hour or more in hours', () => {
    expect(formatDurationSeconds(5400, 'en')).toBe('1.5 hours');
    expect(formatDurationSeconds(3600, 'en')).toBe('1 hour');
  });

  it('formats in Persian digits in Persian', () => {
    expect(formatDurationSeconds(720, 'fa')).toContain('۱۲');
    expect(formatDurationSeconds(720, 'fa')).not.toBe(formatDurationSeconds(720, 'en'));
  });

  it('formats zero and negative values as zero minutes', () => {
    expect(formatDurationSeconds(0, 'en')).toBe('0 minutes');
    expect(formatDurationSeconds(-30, 'en')).toBe('0 minutes');
  });
});

describe('reviewEstimateText and waitingText', () => {
  it('shows the review estimate when the server sent one', () => {
    const item = inboxItem({ reviewEstimateSeconds: 600 });
    expect(reviewEstimateText(item, 'en')).toBe('10 minutes');
  });

  it('shows nothing when there is no estimate', () => {
    expect(reviewEstimateText(inboxItem({}), 'en')).toBeNull();
  });

  it('shows how long an item has waited', () => {
    const item = inboxItem({ waitingSince: '2026-12-14T10:00:00.000Z' });
    expect(waitingText(item, 'en', NOW_MS)).toBe('2 hours');
  });

  it('shows nothing without a waiting time, and clamps a future time to zero', () => {
    expect(waitingText(inboxItem({}), 'en', NOW_MS)).toBeNull();
    const future = inboxItem({ waitingSince: '2026-12-15T10:00:00.000Z' });
    expect(waitingText(future, 'en', NOW_MS)).toBe('0 minutes');
  });
});
