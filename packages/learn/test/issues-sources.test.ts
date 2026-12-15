import { describe, expect, it } from 'vitest';

import {
  ISSUE_INVALID_VERDICT_CODE,
  ISSUE_JOB_FAILED_CODE,
  ISSUE_STATION_ROUND_LIMIT,
  issueFinding,
} from '../src/issues/index.js';
import type { IssueFinding } from '../src/issues/index.js';
import { makeTable } from './issues-helpers.js';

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

  it('refuses negative job attempts', async () => {
    const table = makeTable();
    await expect(
      (async () =>
        table.recordFailedJob({
          jobId: 'job-1',
          jobKind: 'transcribe',
          reason: 'failed',
          attempts: -1,
        }))(),
    ).rejects.toMatchObject({ finding: { code: ISSUE_INVALID_VERDICT_CODE } });
  });

  it('records checks still failing only after 2 agent fix rounds', async () => {
    const table = makeTable();
    const failingFindings: IssueFinding[] = [
      issueFinding('CR-E5201', {
        message: 'Caption line exceeds the safe width.',
        hint: 'Keep caption lines inside the safe width.',
        location: { frame: 42 },
      }),
      issueFinding('CR-E5201', {
        message: 'Another caption line exceeds the safe width.',
        hint: 'Keep caption lines inside the safe width.',
      }),
      issueFinding('CR-E3001', {
        message: 'Preset value is out of range.',
        hint: 'Choose a preset value inside its range.',
      }),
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
