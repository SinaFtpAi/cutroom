import { describe, expect, it } from 'vitest';

import {
  ISSUE_INVALID_VERDICT_CODE,
  ISSUE_NOT_FOUND_CODE,
  ISSUE_OWNER_VERDICT_CODE,
} from '../src/issues/index.js';
import { APPROVER_ACTOR, makeTable, OWNER_ACTOR, record } from './issues-helpers.js';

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

  it('applies a recurring duplicate fingerprint to its primary and folds it once', async () => {
    const table = makeTable();
    const primary = await record(table, {
      text: 'Caption clips.',
      code: 'CR-E5201',
      at: '2026-12-15T09:00:00.000Z',
    });
    const duplicate = await record(table, {
      text: 'Caption clips the frame.',
      code: 'CR-E5202',
      at: '2026-12-15T11:00:00.000Z',
    });
    await table.mergeIssues(duplicate.issue.id, primary.issue.id, { actor: OWNER_ACTOR });
    const repeated = await record(table, {
      text: 'Caption clips the frame.',
      code: 'CR-E5202',
      at: '2026-12-15T12:00:00.000Z',
    });
    expect(repeated.issue.id).toBe(primary.issue.id);
    expect(repeated.issue.count).toBe(3);
    expect(repeated.issue.lastSeen).toBe('2026-12-15T12:00:00.000Z');
    await expect(table.listEvents(primary.issue.id)).resolves.toHaveLength(3);
    await expect(table.listEvents(duplicate.issue.id)).resolves.toEqual([]);
    const audit = await table.audit();
    expect(audit.entries.map((entry) => entry.issue.id)).toEqual([primary.issue.id]);
    expect(audit.entries[0]?.issue.count).toBe(3);
  });

  it('makes a repeated duplicate verdict idempotent and refuses repointing a duplicate', async () => {
    const table = makeTable();
    const primary = await record(table, {
      text: 'Primary issue.',
      code: 'CR-E5203',
      at: '2026-12-15T09:00:00.000Z',
    });
    const duplicate = await record(table, {
      text: 'Duplicate issue.',
      code: 'CR-E5204',
      at: '2026-12-15T10:00:00.000Z',
    });
    const other = await record(table, {
      text: 'Other issue.',
      code: 'CR-E5205',
      at: '2026-12-15T11:00:00.000Z',
    });
    await table.mergeIssues(duplicate.issue.id, primary.issue.id, { actor: OWNER_ACTOR });
    const repeated = await table.mergeIssues(duplicate.issue.id, primary.issue.id, {
      actor: OWNER_ACTOR,
    });
    expect(repeated.state).toBe('duplicate');
    expect(repeated.duplicateOf).toBe(primary.issue.id);
    expect((await table.getIssue(primary.issue.id))?.count).toBe(2);
    await expect(
      table.mergeIssues(duplicate.issue.id, other.issue.id, { actor: OWNER_ACTOR }),
    ).rejects.toMatchObject({ finding: { code: ISSUE_INVALID_VERDICT_CODE } });
    expect((await table.getIssue(other.issue.id))?.count).toBe(1);
  });

  it('records fix, wontfix with reason and needs-info verdicts', async () => {
    const table = makeTable();
    const fixIssue = await record(table, { text: 'Fix me.', code: 'CR-E4301' });
    const wonfFixIssue = await record(table, { text: 'Wont fix me.', code: 'CR-E4302' });
    const needsInfoIssue = await record(table, { text: 'Need info.', code: 'CR-E4303' });

    const fixedForWork = await table.verdict(fixIssue.issue.id, {
      verdict: 'fix',
      actor: OWNER_ACTOR,
      note: 'Becomes a Cutwright task.',
    });
    expect(fixedForWork).toMatchObject({
      state: 'fix',
      verdictBy: 'owner-1',
      verdictNote: 'Becomes a Cutwright task.',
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
});
