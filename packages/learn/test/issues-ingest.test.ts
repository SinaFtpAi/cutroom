import { describe, expect, it } from 'vitest';

import {
  ISSUE_CLOSED_STATES,
  ISSUE_JOB_FAILED_CODE,
  ISSUE_OPEN_STATES,
  ISSUE_PRUNE_AFTER_DAYS,
  ISSUE_STATION_ROUND_LIMIT,
  ISSUES_ARGUMENT_CODE,
  ISSUE_STATES,
  ISSUE_VERDICTS,
  ISSUE_WEEKLY_AUDIT_DAYS,
} from '../src/issues/index.js';
import { BASE_TIME, makeTable, record } from './issues-helpers.js';

describe('issue vocabulary (P13.03)', () => {
  it('mirrors the section 11 state and verdict vocabularies', () => {
    expect(ISSUE_STATES).toEqual([
      'open',
      'fix',
      'wontfix',
      'duplicate',
      'needs-info',
      'fixed',
      'regressed',
    ]);
    expect(ISSUE_OPEN_STATES).toEqual(['open', 'fix', 'needs-info', 'regressed']);
    expect(ISSUE_CLOSED_STATES).toEqual(['wontfix', 'duplicate', 'fixed']);
    expect(ISSUE_VERDICTS).toEqual(['fix', 'wontfix', 'duplicate', 'needs-info']);
    expect(ISSUE_PRUNE_AFTER_DAYS).toBe(90);
    expect(ISSUE_WEEKLY_AUDIT_DAYS).toBe(7);
    expect(ISSUE_STATION_ROUND_LIMIT).toBe(3);
    expect(ISSUE_JOB_FAILED_CODE).toBe('CR-E9601');
  });
});

describe('issue event ingest and fingerprint upsert (P13.03 a)', () => {
  it('creates one open issue for the first event with count, first and last seen', async () => {
    const table = makeTable();
    const first = await record(table, {
      text: 'Node "encode" failed at 12.5s in /tmp/a.mov.',
      frame: 30,
      editId: 'edit-1',
      runId: 'run-1',
      presetFamily: 'demo/reel',
      data: { nodeId: 'encode-1' },
    });
    expect(first.createdIssue).toBe(true);
    expect(first.createdEvent).toBe(true);
    expect(first.reopenedAsRegressed).toBe(false);
    expect(first.issue).toMatchObject({
      id: 'issue-1',
      state: 'open',
      count: 1,
      title: 'Node "encode" failed at 12.5s in /tmp/a.mov.',
      code: 'CR-E4304',
      nodeKind: 'encode',
      presetFamily: 'demo/reel',
      firstSeen: BASE_TIME,
      lastSeen: BASE_TIME,
      verdictBy: null,
      verdictNote: null,
      fixCommit: null,
      fixTest: null,
      duplicateOf: null,
    });
    expect(first.event).toMatchObject({
      id: 'evt-1',
      issueId: 'issue-1',
      source: 'run',
      kind: 'crash',
      editId: 'edit-1',
      runId: 'run-1',
      frame: 30,
      stillMedia: null,
      text: 'Node "encode" failed at 12.5s in /tmp/a.mov.',
      at: BASE_TIME,
    });
    expect(first.event.data).toMatchObject({
      nodeId: 'encode-1',
      presetFamily: 'demo/reel',
    });
  });

  it('groups normalised repeats into one issue and increments count and last seen', async () => {
    const table = makeTable();
    const first = await record(table, {
      text: 'Node "encode" failed at 12.5s in /tmp/a.mov.',
      at: '2026-12-15T09:00:00.000Z',
    });
    const second = await record(table, {
      text: 'Node "encode" failed at 91.0s in /srv/other/b.mov.',
      at: '2026-12-15T10:00:00.000Z',
    });
    expect(second.createdIssue).toBe(false);
    expect(second.issue.id).toBe(first.issue.id);
    expect(second.issue.count).toBe(2);
    expect(second.issue.firstSeen).toBe('2026-12-15T09:00:00.000Z');
    expect(second.issue.lastSeen).toBe('2026-12-15T10:00:00.000Z');
    await expect(table.listEvents(first.issue.id)).resolves.toHaveLength(2);

    const differentCode = await record(table, {
      text: 'Node "encode" failed at 12.5s in /tmp/a.mov.',
      code: 'CR-E4301',
      at: '2026-12-15T11:00:00.000Z',
    });
    expect(differentCode.createdIssue).toBe(true);
    expect(differentCode.issue.id).not.toBe(first.issue.id);
  });

  it('keeps an earlier first event as the title and first seen time', async () => {
    const table = makeTable();
    await record(table, { text: 'Later wording.', at: '2026-12-15T10:00:00.000Z' });
    // Same normalised message and code: insert an earlier event.
    const earlier = await record(table, {
      text: 'Later wording.',
      at: '2026-12-15T08:00:00.000Z',
    });
    expect(earlier.issue.firstSeen).toBe('2026-12-15T08:00:00.000Z');
    expect(earlier.issue.lastSeen).toBe('2026-12-15T10:00:00.000Z');
    expect(earlier.issue.count).toBe(2);
  });

  it('dedupes a repeated event id without counting it twice', async () => {
    const table = makeTable();
    const first = await table.recordEvent({
      id: 'same-id',
      source: 'sync',
      kind: 'wrong',
      text: 'Caption clipped.',
      at: BASE_TIME,
    });
    const repeated = await table.recordEvent({
      id: 'same-id',
      source: 'sync',
      kind: 'wrong',
      text: 'Caption clipped.',
      at: '2026-12-15T10:00:00.000Z',
    });
    expect(repeated.createdEvent).toBe(false);
    expect(repeated.createdIssue).toBe(false);
    expect(repeated.issue.id).toBe(first.issue.id);
    expect(repeated.issue.count).toBe(1);
    expect(repeated.event).toEqual(first.event);
    await expect(table.listEvents(first.issue.id)).resolves.toHaveLength(1);
  });

  it('ingests a synced standalone event with its client id and fingerprint', async () => {
    const table = makeTable();
    const customFingerprint = 'a'.repeat(64);
    const result = await table.ingestSyncedEvent({
      id: 'sync-1',
      fingerprint: customFingerprint,
      source: 'sync',
      kind: 'wrong',
      text: 'Caption clipped on frame 90.',
      editId: 'edit-9',
      frame: 10,
      data: { origin: 'standalone' },
      at: BASE_TIME,
    });
    expect(result.createdIssue).toBe(true);
    expect(result.event.id).toBe('sync-1');
    expect(result.event.source).toBe('sync');
    expect(result.issue.fingerprint).toBe(customFingerprint);
    const repeated = await table.ingestSyncedEvent({
      id: 'sync-1',
      fingerprint: customFingerprint,
      source: 'sync',
      kind: 'wrong',
      text: 'Caption clipped on frame 90.',
      at: BASE_TIME,
    });
    expect(repeated.createdEvent).toBe(false);
    expect(repeated.issue.count).toBe(1);
  });

  it('serializes concurrent events with one fingerprint into one issue and count', async () => {
    const table = makeTable();
    const results = await Promise.all([
      record(table, {
        text: 'Node "encode" failed at 12.5s in /tmp/a.mov.',
        at: '2026-12-15T09:00:00.000Z',
      }),
      record(table, {
        text: 'Node "encode" failed at 91.0s in /srv/other/b.mov.',
        at: '2026-12-15T10:00:00.000Z',
      }),
    ]);
    expect(results.filter((result) => result.createdIssue)).toHaveLength(1);
    expect(new Set(results.map((result) => result.issue.id)).size).toBe(1);
    const issues = await table.listIssues();
    expect(issues).toHaveLength(1);
    expect(issues[0]?.count).toBe(2);
    expect(issues[0]?.lastSeen).toBe('2026-12-15T10:00:00.000Z');
    const issueId = issues[0]?.id ?? '';
    await expect(table.listEvents(issueId)).resolves.toHaveLength(2);
  });

  it('stores a concurrently pushed event id once', async () => {
    const table = makeTable();
    const input = {
      id: 'same-concurrent-id',
      source: 'sync' as const,
      kind: 'wrong' as const,
      text: 'Caption clipped.',
      at: BASE_TIME,
    };
    const results = await Promise.all([table.recordEvent(input), table.recordEvent(input)]);
    expect(results.filter((result) => result.createdEvent)).toHaveLength(1);
    expect(results[0].issue.id).toBe(results[1].issue.id);
    const issues = await table.listIssues();
    expect(issues).toHaveLength(1);
    expect(issues[0]?.count).toBe(1);
    await expect(table.listEvents()).resolves.toHaveLength(1);
  });

  it('normalizes offset timestamps to UTC for first and last seen and title', async () => {
    const table = makeTable();
    const later = await record(table, {
      text: 'Node "encode" failed at 12.5s in /tmp/a.mov.',
      at: '2026-12-15T12:30:00.000+03:30',
    });
    expect(later.event.at).toBe('2026-12-15T09:00:00.000Z');
    const earlier = await record(table, {
      text: 'Node "encode" failed at 91.0s in /srv/other/b.mov.',
      at: '2026-12-15T08:00:00.000Z',
    });
    expect(earlier.createdIssue).toBe(false);
    expect(earlier.issue.firstSeen).toBe('2026-12-15T08:00:00.000Z');
    expect(earlier.issue.lastSeen).toBe('2026-12-15T09:00:00.000Z');
    expect(earlier.issue.title).toBe('Node "encode" failed at 91.0s in /srv/other/b.mov.');
  });

  it('rejects malformed fingerprints, timestamps and event fields', async () => {
    const table = makeTable();
    await expect(
      table.recordEvent({
        source: 'sync',
        kind: 'wrong',
        text: 'Caption clipped.',
        fingerprint: 'not-a-fingerprint',
        at: BASE_TIME,
      }),
    ).rejects.toMatchObject({ finding: { code: ISSUES_ARGUMENT_CODE } });
    await expect(
      table.recordEvent({
        source: 'sync',
        kind: 'wrong',
        text: 'Caption clipped.',
        at: 'not-a-time',
      }),
    ).rejects.toMatchObject({ finding: { code: ISSUES_ARGUMENT_CODE } });
    await expect(
      table.recordEvent({
        source: 'run',
        kind: 'crash',
        text: '',
        at: BASE_TIME,
      }),
    ).rejects.toMatchObject({ finding: { code: ISSUES_ARGUMENT_CODE } });
  });
});
