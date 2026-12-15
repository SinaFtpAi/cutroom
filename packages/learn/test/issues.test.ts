import { describe, expect, it } from 'vitest';

import { finding } from '../../core/src/findings.js';
import type { Finding } from '../../core/src/findings.js';
import { toFrame } from '../../core/src/time.js';
import {
  ISSUE_CLOSED_STATES,
  ISSUE_INVALID_VERDICT_CODE,
  ISSUE_JOB_FAILED_CODE,
  ISSUE_NOT_FOUND_CODE,
  ISSUE_OPEN_STATES,
  ISSUE_OWNER_VERDICT_CODE,
  ISSUE_PRUNE_AFTER_DAYS,
  ISSUE_STATION_ROUND_LIMIT,
  ISSUE_STATES,
  ISSUE_VERDICTS,
  ISSUE_WEEKLY_AUDIT_DAYS,
  IssueTable,
} from '../src/issues/index.js';
import type { IssueActor, IssueRecordEventInput, IssueTableOptions } from '../src/issues/index.js';

/** Fixed clock start for deterministic issue times. */
const BASE_TIME = '2026-12-15T09:00:00.000Z';

/** Owner actor used by verdict tests. */
const OWNER_ACTOR: IssueActor = { userId: 'owner-1', role: 'owner' };

/** Non-owner actor used by the idea owner-verdict rule. */
const APPROVER_ACTOR: IssueActor = { userId: 'approver-1', role: 'approver' };

/**
 * Builds an issue table with deterministic ids and a moving clock.
 *
 * @param options - Optional overrides for the table factories and clock.
 * @returns The table.
 */
function makeTable(options: IssueTableOptions = {}): IssueTable {
  let tick = 0;
  let eventCount = 0;
  let issueCount = 0;
  return new IssueTable({
    now: () => new Date(Date.parse(BASE_TIME) + tick++ * 1000),
    idFactory: () => `evt-${String(++eventCount)}`,
    issueIdFactory: () => `issue-${String(++issueCount)}`,
    ...options,
  });
}

/**
 * Records one simple issue event for a test.
 *
 * @param table - Table to record into.
 * @param overrides - Fields to replace on the default event.
 * @returns The recorded result.
 */
async function record(table: IssueTable, overrides: Partial<IssueRecordEventInput> = {}) {
  return table.recordEvent({
    source: 'run',
    kind: 'crash',
    text: 'Node "encode" failed.',
    code: 'CR-E4304',
    nodeKind: 'encode',
    at: BASE_TIME,
    ...overrides,
  });
}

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
});

describe('automatic issue sources (P13.03 a)', () => {
  it('records a finally failed job as a grouped crash event', async () => {
    const table = makeTable();
    const result = await table.recordFailedJob({
      jobId: 'job-1',
      jobKind: 'transcribe',
      reason: 'ffmpeg exited with code 1',
      attempts: 3,
      editId: 'edit-1',
      runId: 'run-1',
    });
    expect(result.event).toMatchObject({
      source: 'run',
      kind: 'crash',
      text: 'ffmpeg exited with code 1',
    });
    expect(result.issue.code).toBe(ISSUE_JOB_FAILED_CODE);
    expect(result.issue.nodeKind).toBe('transcribe');
    expect(result.issue.title).toBe('Job failed after 3 attempts: transcribe');
    expect(result.event.data).toMatchObject({ jobId: 'job-1', attempts: 3, jobKind: 'transcribe' });
  });

  it('records checks still failing only after 2 agent fix rounds', async () => {
    const table = makeTable();
    const failingFindings: Finding[] = [
      finding('CR-E5201', {
        message: 'Caption line exceeds the safe width.',
        location: { frame: toFrame(42) },
      }),
      finding('CR-E5201', {
        message: 'Another caption line exceeds the safe width.',
      }),
      finding('CR-E3001', { message: 'Preset value is out of range.' }),
    ];
    await expect(
      table.recordStillFailingDraft({
        editId: 'edit-1',
        station: 'captions',
        rounds: 1,
        findings: failingFindings,
      }),
    ).resolves.toEqual([]);

    const recorded = await table.recordStillFailingDraft({
      editId: 'edit-1',
      runId: 'run-2',
      station: 'captions',
      versionId: 'version-3',
      rounds: 2,
      findings: failingFindings,
    });
    expect(recorded).toHaveLength(2);
    expect(recorded.map((entry) => entry.event.source)).toEqual(['qa', 'qa']);
    expect(recorded.map((entry) => entry.issue.code).sort()).toEqual(['CR-E3001', 'CR-E5201']);
    const captionEvent = recorded.find((entry) => entry.issue.code === 'CR-E5201');
    expect(captionEvent?.event.frame).toBe(42);
    expect(captionEvent?.event.data).toMatchObject({
      station: 'captions',
      rounds: 2,
      versionId: 'version-3',
    });
  });

  it('records a judge flag only when the approver agreed with it', async () => {
    const table = makeTable();
    await expect(
      table.recordJudgeFlagAgreed({
        editId: 'edit-1',
        station: 'look',
        agreedWithApprover: false,
        problem: { text: 'Skin tone is too orange.', code: 'CR-E7001', frame: 60 },
      }),
    ).resolves.toBeNull();

    const recorded = await table.recordJudgeFlagAgreed({
      editId: 'edit-1',
      station: 'look',
      versionId: 'version-2',
      agreedWithApprover: true,
      problem: {
        text: 'Skin tone is too orange.',
        code: 'CR-E7001',
        frame: 60,
        rule: 'Grade keeps skin natural.',
      },
    });
    expect(recorded?.event).toMatchObject({
      source: 'judge',
      kind: 'wrong',
      text: 'Skin tone is too orange.',
      frame: 60,
      editId: 'edit-1',
    });
    expect(recorded?.event.data).toMatchObject({
      station: 'look',
      versionId: 'version-2',
      rule: 'Grade keeps skin natural.',
    });
  });

  it('records a station only when it exceeds 3 revision rounds', async () => {
    const table = makeTable();
    await expect(
      table.recordStationRoundsExceeded({
        editId: 'edit-1',
        station: 'rough-cut',
        rounds: ISSUE_STATION_ROUND_LIMIT,
      }),
    ).resolves.toBeNull();

    const recorded = await table.recordStationRoundsExceeded({
      editId: 'edit-1',
      station: 'rough-cut',
      versionId: 'version-4',
      rounds: 4,
    });
    expect(recorded?.event).toMatchObject({
      source: 'run',
      kind: 'slowed',
      editId: 'edit-1',
      text: 'Station rough-cut took 4 revision rounds.',
    });
    expect(recorded?.event.data).toMatchObject({
      station: 'rough-cut',
      rounds: 4,
      versionId: 'version-4',
    });
  });

  it('records agent reports and the app flag button with their own sources', async () => {
    const table = makeTable();
    const agent = await table.recordAgentReport({
      kind: 'missing',
      text: 'The transcript has no speaker labels.',
      editId: 'edit-1',
      code: 'CR-E3101',
    });
    expect(agent.event).toMatchObject({ source: 'agent', kind: 'missing', editId: 'edit-1' });

    const person = await table.recordPersonFlag({
      editId: 'edit-1',
      frame: 120,
      stillMedia: 'b'.repeat(64),
      text: 'The caption covers the face here.',
      data: { page: 'captions' },
    });
    expect(person.event).toMatchObject({
      source: 'person',
      kind: 'wrong',
      editId: 'edit-1',
      frame: 120,
      stillMedia: 'b'.repeat(64),
    });
    expect(person.event.data).toMatchObject({ page: 'captions' });
  });
});

describe('near-duplicates, merge and verdicts (P13.03 b)', () => {
  it('reports near-duplicate issues at or above the similarity threshold', async () => {
    const table = makeTable();
    const first = await record(table, {
      text: 'Caption clips the right edge of the frame.',
      code: 'CR-E5201',
    });
    const second = await record(table, {
      text: 'Caption clips the right edge of the frame.',
      code: 'CR-E5202',
    });
    const third = await record(table, {
      text: 'A totally different audio problem.',
      code: 'CR-E2001',
    });
    const audit = await table.audit();
    const firstEntry = audit.entries.find((entry) => entry.issue.id === first.issue.id);
    expect(firstEntry?.nearDuplicates).toEqual([
      { fingerprint: second.issue.fingerprint, ratio: 1 },
    ]);
    const thirdEntry = audit.entries.find((entry) => entry.issue.id === third.issue.id);
    expect(thirdEntry?.nearDuplicates).toEqual([]);
  });

  it('merges a duplicate issue into its primary and hides it from the open audit', async () => {
    const table = makeTable();
    const primary = await record(table, { text: 'Caption clips.', code: 'CR-E5201' });
    await record(table, {
      text: 'Caption clips.',
      code: 'CR-E5201',
      at: '2026-12-15T10:00:00.000Z',
    });
    const duplicate = await record(table, {
      text: 'Caption clips the frame.',
      code: 'CR-E5202',
      at: '2026-12-15T11:00:00.000Z',
    });
    const merged = await table.mergeIssues(duplicate.issue.id, primary.issue.id, {
      actor: OWNER_ACTOR,
      note: 'Same caption bug.',
    });
    expect(merged).toMatchObject({
      id: duplicate.issue.id,
      state: 'duplicate',
      duplicateOf: primary.issue.id,
      verdictBy: 'owner-1',
      verdictNote: 'Same caption bug.',
    });
    const target = await table.getIssue(primary.issue.id);
    expect(target?.count).toBe(3);
    expect(target?.firstSeen).toBe('2026-12-15T09:00:00.000Z');
    expect(target?.lastSeen).toBe('2026-12-15T11:00:00.000Z');
    await expect(table.listEvents(primary.issue.id)).resolves.toHaveLength(3);
    await expect(table.listEvents(duplicate.issue.id)).resolves.toEqual([]);
    const audit = await table.audit();
    expect(audit.entries.map((entry) => entry.issue.id)).toEqual([primary.issue.id]);
  });

  it('records fix, wontfix with reason and needs-info verdicts', async () => {
    const table = makeTable();
    const fixIssue = await record(table, { text: 'Fix me.', code: 'CR-E4301' });
    const wonfFixIssue = await record(table, { text: 'Wont fix me.', code: 'CR-E4302' });
    const needsInfoIssue = await record(table, { text: 'Need info.', code: 'CR-E4303' });

    const fixedForWork = await table.verdict(fixIssue.issue.id, {
      verdict: 'fix',
      actor: OWNER_ACTOR,
      note: 'Becomes a Cutroom task.',
    });
    expect(fixedForWork).toMatchObject({
      state: 'fix',
      verdictBy: 'owner-1',
      verdictNote: 'Becomes a Cutroom task.',
    });

    await expect(
      table.verdict(wonfFixIssue.issue.id, { verdict: 'wontfix', actor: OWNER_ACTOR }),
    ).rejects.toMatchObject({ finding: { code: ISSUE_INVALID_VERDICT_CODE } });
    const wonfFix = await table.verdict(wonfFixIssue.issue.id, {
      verdict: 'wontfix',
      actor: OWNER_ACTOR,
      note: 'Intentional creative choice.',
    });
    expect(wonfFix).toMatchObject({
      state: 'wontfix',
      verdictNote: 'Intentional creative choice.',
    });

    const needsInfo = await table.verdict(needsInfoIssue.issue.id, {
      verdict: 'needs-info',
      actor: APPROVER_ACTOR,
      note: 'Ask which clip.',
    });
    expect(needsInfo).toMatchObject({ state: 'needs-info', verdictBy: 'approver-1' });
  });

  it('refuses a duplicate verdict without a different existing primary', async () => {
    const table = makeTable();
    const issue = await record(table, { text: 'Duplicate me.', code: 'CR-E4305' });
    await expect(
      table.verdict(issue.issue.id, {
        verdict: 'duplicate',
        actor: OWNER_ACTOR,
        duplicateOf: issue.issue.id,
      }),
    ).rejects.toMatchObject({ finding: { code: ISSUE_INVALID_VERDICT_CODE } });
    await expect(
      table.verdict(issue.issue.id, {
        verdict: 'duplicate',
        actor: OWNER_ACTOR,
        duplicateOf: 'missing-issue',
      }),
    ).rejects.toMatchObject({ finding: { code: ISSUE_NOT_FOUND_CODE } });
  });

  it('requires the owner to decide an idea issue', async () => {
    const table = makeTable();
    const idea = await record(table, {
      source: 'agent',
      kind: 'idea',
      text: 'Add a soft shadow to lower thirds.',
    });
    await expect(
      table.verdict(idea.issue.id, { verdict: 'fix', actor: APPROVER_ACTOR }),
    ).rejects.toMatchObject({ finding: { code: ISSUE_OWNER_VERDICT_CODE } });
    const decided = await table.verdict(idea.issue.id, {
      verdict: 'fix',
      actor: OWNER_ACTOR,
      note: 'Yes, try it.',
    });
    expect(decided.state).toBe('fix');
    const audit = await table.audit();
    expect(audit.entries[0]?.needsOwnerVerdict).toBe(true);
  });

  it('refuses a verdict on an unknown issue', async () => {
    const table = makeTable();
    await expect(
      table.verdict('missing-issue', { verdict: 'fix', actor: OWNER_ACTOR }),
    ).rejects.toMatchObject({ finding: { code: ISSUE_NOT_FOUND_CODE } });
  });

  it('clears stale fix fields when a fixed issue gets a new verdict', async () => {
    const table = makeTable();
    const issue = await record(table, { text: 'Fixed then reopened work.', code: 'CR-E4307' });
    await table.markFixed(issue.issue.id, {
      actor: OWNER_ACTOR,
      fixCommit: 'abc1234',
      fixTest: 'packages/learn/test/issues.test.ts',
    });
    const reopened = await table.verdict(issue.issue.id, {
      verdict: 'needs-info',
      actor: OWNER_ACTOR,
      note: 'The fix did not hold.',
    });
    expect(reopened).toMatchObject({
      state: 'needs-info',
      fixCommit: null,
      fixTest: null,
    });
  });
});

describe('fixed rule, regression reopen, prune and weekly audit (P13.03 c)', () => {
  it('requires a commit and a regression test path to mark an issue fixed', async () => {
    const table = makeTable();
    const issue = await record(table, { text: 'Fixed bug.', code: 'CR-E4306' });
    await expect(
      table.verdict(issue.issue.id, {
        verdict: 'fixed',
        actor: OWNER_ACTOR,
        fixCommit: 'abc1234',
      }),
    ).rejects.toMatchObject({ finding: { code: ISSUE_INVALID_VERDICT_CODE } });
    await expect(
      table.verdict(issue.issue.id, {
        verdict: 'fixed',
        actor: OWNER_ACTOR,
        fixTest: 'packages/learn/test/issues.test.ts',
      }),
    ).rejects.toMatchObject({ finding: { code: ISSUE_INVALID_VERDICT_CODE } });

    const fixed = await table.markFixed(issue.issue.id, {
      actor: OWNER_ACTOR,
      fixCommit: 'abc1234',
      fixTest: 'packages/learn/test/issues.test.ts',
    });
    expect(fixed).toMatchObject({
      state: 'fixed',
      fixCommit: 'abc1234',
      fixTest: 'packages/learn/test/issues.test.ts',
      verdictBy: 'owner-1',
    });
  });

  it('reopens a fixed fingerprint as regressed when it recurs and sorts it first', async () => {
    const table = makeTable();
    const recurring = await record(table, {
      text: 'Caption clips the frame.',
      code: 'CR-E5201',
      at: '2026-12-15T09:00:00.000Z',
    });
    await table.markFixed(recurring.issue.id, {
      actor: OWNER_ACTOR,
      fixCommit: 'abc1234',
      fixTest: 'packages/learn/test/issues.test.ts',
    });
    const repeated = await record(table, {
      text: 'Caption clips the frame.',
      code: 'CR-E5201',
      at: '2026-12-15T12:00:00.000Z',
    });
    expect(repeated.reopenedAsRegressed).toBe(true);
    expect(repeated.issue).toMatchObject({
      id: recurring.issue.id,
      state: 'regressed',
      count: 2,
      lastSeen: '2026-12-15T12:00:00.000Z',
    });

    // A busy open issue still sorts below the regression.
    const busy = await record(table, {
      text: 'Frequent caption problem.',
      code: 'CR-E5202',
      at: '2026-12-15T13:00:00.000Z',
    });
    await record(table, {
      text: 'Frequent caption problem.',
      code: 'CR-E5202',
      at: '2026-12-15T14:00:00.000Z',
    });
    await record(table, {
      text: 'Frequent caption problem.',
      code: 'CR-E5202',
      at: '2026-12-15T15:00:00.000Z',
    });
    const audit = await table.audit();
    expect(audit.entries.map((entry) => entry.issue.id)).toEqual([
      recurring.issue.id,
      busy.issue.id,
    ]);
    expect(audit.regressedCount).toBe(1);
    expect(audit.openCount).toBe(2);
  });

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
        text: 'Weekly issue audit: 2 open, 1 regressed. Run cutroom issues audit.',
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
