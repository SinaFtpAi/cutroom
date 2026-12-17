import { describe, expect, it } from 'vitest';

import { makeTable, OWNER_ACTOR, record } from './issues-helpers.js';

describe('audit order, prune and weekly reminder (P13.03 c)', () => {
  it('orders open issues by regressed, count and last seen', async () => {
    const table = makeTable();
    const lowCountOld = await record(table, {
      text: 'Low count old.',
      code: 'CR-E4301',
      at: '2026-12-15T08:00:00.000Z',
    });
    const lowCountNew = await record(table, {
      text: 'Low count new.',
      code: 'CR-E4302',
      at: '2026-12-15T12:00:00.000Z',
    });
    const highCount = await record(table, {
      text: 'High count.',
      code: 'CR-E4303',
      at: '2026-12-15T07:00:00.000Z',
    });
    await record(table, {
      text: 'High count.',
      code: 'CR-E4303',
      at: '2026-12-15T09:00:00.000Z',
    });
    const audit = await table.audit();
    expect(audit.entries.map((entry) => entry.issue.id)).toEqual([
      highCount.issue.id,
      lowCountNew.issue.id,
      lowCountOld.issue.id,
    ]);
  });

  it('orders audit entries by last seen instant across mixed UTC offsets', async () => {
    const table = makeTable();
    const offsetLater = await record(table, {
      text: 'Offset timestamp issue.',
      code: 'CR-E4301',
      at: '2026-12-15T12:00:00.000+03:30',
    });
    const utcEarlier = await record(table, {
      text: 'UTC timestamp issue.',
      code: 'CR-E4302',
      at: '2026-12-15T09:00:00.000Z',
    });
    expect(offsetLater.issue.lastSeen).toBe('2026-12-15T08:30:00.000Z');
    const audit = await table.audit();
    expect(audit.entries.map((entry) => entry.issue.id)).toEqual([
      utcEarlier.issue.id,
      offsetLater.issue.id,
    ]);
  });

  it('prunes events of closed issues older than 90 days and keeps their summary', async () => {
    const table = makeTable();
    const oldClosed = await record(table, {
      text: 'Old fixed issue.',
      code: 'CR-E4301',
      at: '2026-08-01T09:00:00.000Z',
    });
    await table.markFixed(oldClosed.issue.id, {
      actor: OWNER_ACTOR,
      fixCommit: 'abc1234',
      fixTest: 'packages/learn/test/issues.test.ts',
    });
    const recentClosed = await record(table, {
      text: 'Recent closed issue.',
      code: 'CR-E4302',
      at: '2026-11-01T09:00:00.000Z',
    });
    await table.verdict(recentClosed.issue.id, {
      verdict: 'wontfix',
      actor: OWNER_ACTOR,
      note: 'Not worth it.',
    });
    const oldOpen = await record(table, {
      text: 'Old open issue.',
      code: 'CR-E4303',
      at: '2026-08-01T09:00:00.000Z',
    });

    const result = await table.pruneClosedIssues({ now: new Date('2026-12-15T09:00:00.000Z') });
    expect(result.prunedIssueIds).toEqual([oldClosed.issue.id]);
    expect(result.removedEventCount).toBe(1);
    await expect(table.listEvents(oldClosed.issue.id)).resolves.toEqual([]);
    expect(await table.getIssue(oldClosed.issue.id)).toMatchObject({
      state: 'fixed',
      count: 1,
      title: 'Old fixed issue.',
    });
    await expect(table.listEvents(recentClosed.issue.id)).resolves.toHaveLength(1);
    await expect(table.listEvents(oldOpen.issue.id)).resolves.toHaveLength(1);
  });

  it('builds one weekly audit notification per owner at most once a week', async () => {
    const table = makeTable();
    await record(table, { text: 'Open issue one.', code: 'CR-E4301' });
    const regressed = await record(table, { text: 'Open issue two.', code: 'CR-E4302' });
    await table.markFixed(regressed.issue.id, {
      actor: OWNER_ACTOR,
      fixCommit: 'abc1234',
      fixTest: 'packages/learn/test/issues.test.ts',
    });
    await record(table, { text: 'Open issue two.', code: 'CR-E4302' });

    const first = await table.weeklyAuditReminder({
      ownerIds: ['owner-1', 'owner-2', 'owner-1', ''],
      now: new Date('2026-12-15T09:00:00.000Z'),
    });
    expect(first.due).toBe(true);
    expect(first.report.openCount).toBe(2);
    expect(first.report.regressedCount).toBe(1);
    expect(first.notifications).toHaveLength(2);
    expect(first.notifications.map((notification) => notification.userId)).toEqual([
      'owner-1',
      'owner-2',
    ]);
    for (const notification of first.notifications) {
      expect(notification).toMatchObject({
        kind: 'issues.audit',
        ref: 'issues:audit',
        text: 'Weekly issue audit: 2 open, 1 regressed. Run cutwright issues audit.',
        createdAt: '2026-12-15T09:00:00.000Z',
      });
    }

    const sameWeek = await table.weeklyAuditReminder({
      ownerIds: ['owner-1'],
      now: new Date('2026-12-19T09:00:00.000Z'),
    });
    expect(sameWeek.due).toBe(false);
    expect(sameWeek.notifications).toEqual([]);

    const nextWeek = await table.weeklyAuditReminder({
      ownerIds: ['owner-1'],
      now: new Date('2026-12-22T09:00:00.000Z'),
    });
    expect(nextWeek.due).toBe(true);
    expect(nextWeek.notifications).toHaveLength(1);
  });

  it('does not consume the weekly reminder when no owner is named yet', async () => {
    const table = makeTable();
    await record(table, { text: 'Open issue one.', code: 'CR-E4301' });
    const noOwners = await table.weeklyAuditReminder({
      ownerIds: ['', '  '],
      now: new Date('2026-12-15T09:00:00.000Z'),
    });
    expect(noOwners.due).toBe(false);
    expect(noOwners.notifications).toEqual([]);
    const withOwners = await table.weeklyAuditReminder({
      ownerIds: ['owner-1'],
      now: new Date('2026-12-15T10:00:00.000Z'),
    });
    expect(withOwners.due).toBe(true);
    expect(withOwners.notifications).toHaveLength(1);
  });
});
