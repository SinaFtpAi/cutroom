import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CutwrightError, finding, toFrame } from '@cutwright/core';
import type { Finding } from '@cutwright/core';
import type { Note } from '@cutwright/schema';
import { describe, expect, it } from 'vitest';

import { JudgeScoreTable, judgeRubricVersion } from '../../learn/src/judge/index.js';
import {
  JUDGE_OUTPUT_INVALID_CODE,
  JUDGE_PROBLEM_CODE,
  createStationJudgeRunner,
} from '../src/drafter/index.js';
import type {
  StationJudgeAttemptOutcome,
  StationJudgeAttemptRequest,
  StationJudgeInput,
  StationJudgeJobPayload,
  StationJudgeRunRecord,
  StationJudgeStepPorts,
} from '../src/drafter/index.js';

/** Fixtures folder holding recorded judge outputs. */
const judgeFixturesDir = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'tests',
  'fixtures',
  'judge',
);

/**
 * Reads one recorded judge output fixture.
 *
 * @param name - Fixture name under `tests/fixtures/judge`.
 * @returns The recorded final message text.
 */
function judgeFixture(name: string): string {
  return readFileSync(join(judgeFixturesDir, name), 'utf8');
}

/**
 * Builds one stored note for judge input tests.
 *
 * @param overrides - Fields to replace on the default range note.
 * @returns A stored note.
 */
function sampleNote(overrides: Partial<Note> = {}): Note {
  return {
    id: 'note-range',
    stationId: 'station-1',
    authorId: 'user-approver',
    scope: 'range',
    startFrame: 120,
    endFrame: 240,
    text: 'Keep the caption clear of the face.',
    resolvedByVersionId: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    ...overrides,
  };
}

/**
 * Builds one QA finding for judge input tests.
 *
 * @returns An error finding at frame 140.
 */
function sampleQaFinding(): Finding {
  return finding('CR-E1104', {
    message: 'The caption overflows the safe zone.',
    hint: 'Move the caption inside the safe zone.',
    location: { frame: toFrame(140) },
  });
}

/**
 * Builds one complete judge input for tests.
 *
 * @param overrides - Fields to replace on the default input.
 * @returns The judge input.
 */
function judgeInput(overrides: Partial<StationJudgeInput> = {}): StationJudgeInput {
  return {
    editId: 'edit-1',
    stationId: 'station-1',
    station: 'captions',
    versionId: 'version-2',
    formatId: 'format-1',
    playbookText: '## captions\n\nKeep caption words short.\n',
    rubricText: 'Check safe zones and faces.',
    notes: [
      sampleNote(),
      sampleNote({
        id: 'note-anchor',
        scope: 'frame',
        startFrame: 150,
        endFrame: undefined,
        text: 'This anchor frame shows the overlap.',
      }),
      sampleNote({
        id: 'note-resolved',
        text: 'Already fixed wording.',
        resolvedByVersionId: 'version-2',
      }),
    ],
    stills: [{ name: 'cut-1.png', data: 'image-bytes', startFrame: 120, endFrame: 240 }],
    qaFindings: [sampleQaFinding()],
    sourceEditDir: '/tmp/cutwright-source-edit',
    judgeAgent: {
      adapter: 'fake',
      model: 'vision-judge',
      account: 'judge-account',
      maxSeconds: 120,
    },
    ...overrides,
  };
}

/**
 * The recording judge step harness: queue payloads, attempt requests,
 * run records, stored scores and signals, with a scripted outcome.
 */
interface JudgeHarness {
  ports: StationJudgeStepPorts;
  scores: JudgeScoreTable;
  queuePayloads: StationJudgeJobPayload[];
  attemptRequests: StationJudgeAttemptRequest[];
  runRecords: StationJudgeRunRecord[];
  queueSignals: (AbortSignal | undefined)[];
  attemptSignals: (AbortSignal | undefined)[];
  setOutcome(outcome: StationJudgeAttemptOutcome): void;
  outcome: StationJudgeAttemptOutcome;
}

/**
 * Builds a recording judge step harness with a scripted attempt outcome.
 *
 * @returns The harness.
 */
function makeJudgeHarness(): JudgeHarness {
  let tick = 0;
  let scoreCount = 0;
  const queuePayloads: StationJudgeJobPayload[] = [];
  const attemptRequests: StationJudgeAttemptRequest[] = [];
  const runRecords: StationJudgeRunRecord[] = [];
  const queueSignals: (AbortSignal | undefined)[] = [];
  const attemptSignals: (AbortSignal | undefined)[] = [];
  const scores = new JudgeScoreTable({
    now: () => new Date(Date.parse('2026-12-15T10:00:00.000Z') + tick++ * 1000),
    idFactory: () => {
      scoreCount += 1;
      return `judge-score-${String(scoreCount)}`;
    },
  });
  const harness: JudgeHarness = {
    ports: {
      queue: {
        enqueueJudgeJob: (payload, signal) => {
          queuePayloads.push(payload);
          queueSignals.push(signal);
          return Promise.resolve({ jobId: 'judge-job-1' });
        },
      },
      runJudgeAttempt: (request, signal) => {
        attemptRequests.push(request);
        attemptSignals.push(signal);
        return Promise.resolve(harness.outcome);
      },
      scores,
      recordJudgeRun: (record) => {
        runRecords.push(record);
        return Promise.resolve();
      },
      createId: () => 'judge-run-1',
    },
    scores,
    queuePayloads,
    attemptRequests,
    runRecords,
    queueSignals,
    attemptSignals,
    outcome: {
      summary: judgeFixture('clean-captions.json'),
      seconds: 4.2,
      tokensIn: 200,
      tokensOut: 80,
      inputBundleSha256: 'b'.repeat(64),
    },
    setOutcome(outcome): void {
      harness.outcome = outcome;
    },
  };
  return harness;
}

/**
 * Extracts the finding code of a rejected promise.
 *
 * @param promise - Promise expected to reject with a CutwrightError.
 * @returns The thrown finding code.
 */
async function rejectedCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof CutwrightError) {
      return error.finding.code;
    }
    throw error;
  }
  throw new Error('expected the judge step to reject');
}

describe('station judge step (P13.02)', () => {
  it('runs the judge ladder step with stills, notes, QA and rubric and stores the score', async () => {
    const harness = makeJudgeHarness();
    harness.setOutcome({
      ...harness.outcome,
      summary: judgeFixture('flagged-graphics.json'),
    });
    const runner = createStationJudgeRunner(harness.ports);
    const controller = new AbortController();
    const input = judgeInput();
    const findings = await runner(input, controller.signal);

    expect(harness.queuePayloads).toEqual([
      {
        pool: 'agent',
        kind: 'judge-agent',
        role: 'judge',
        runId: 'judge-run-1',
        editId: 'edit-1',
        stationId: 'station-1',
        station: 'captions',
        versionId: 'version-2',
        adapter: 'fake',
        model: 'vision-judge',
        account: 'judge-account',
      },
    ]);
    expect(harness.queueSignals).toEqual([controller.signal]);
    expect(harness.attemptSignals).toEqual([controller.signal]);

    const request = harness.attemptRequests[0];
    expect(request).toMatchObject({
      jobId: 'judge-job-1',
      runId: 'judge-run-1',
      role: 'judge',
      editId: 'edit-1',
      stationId: 'station-1',
      station: 'captions',
      versionId: 'version-2',
      sourceEditDir: '/tmp/cutwright-source-edit',
      agent: input.judgeAgent,
    });
    expect(request?.bundle.rubricVersion).toBe(
      judgeRubricVersion(input.playbookText, input.rubricText),
    );
    expect(request?.bundle.notes.map((note) => note.id)).toEqual(['note-anchor', 'note-range']);
    expect(request?.bundle.stills).toEqual([
      { name: 'cut-1.png', data: 'image-bytes', startFrame: 120, endFrame: 240 },
    ]);
    expect(request?.bundle.qaFindings).toHaveLength(1);
    expect(request?.bundle.promptText).toContain('cut-1.png: frames 120 to 240');
    expect(request?.bundle.promptText).toContain('note-anchor (anchor frame 150)');
    expect(request?.bundle.promptText).toContain('CR-E1104 at frame 140');
    expect(request?.bundle.promptText).toContain('Check safe zones and faces.');
    expect(request?.bundle.promptText).not.toContain('Already fixed wording.');

    const storedRows = await harness.scores.list();
    expect(storedRows).toEqual([
      {
        id: 'judge-score-1',
        stationId: 'station-1',
        versionId: 'version-2',
        rubricVersion: judgeRubricVersion(input.playbookText, input.rubricText),
        score: 6.5,
        problems: [
          {
            message: "The counter covers the speaker's face.",
            startFrame: 120,
            endFrame: 150,
            rule: "Never cover the speaker's face with a counter.",
          },
          {
            message: 'The caption is wider than the safe zone.',
            startFrame: 240,
            endFrame: 300,
            rule: 'Keep captions inside the safe zone.',
          },
        ],
        agreedWithApprover: null,
        createdAt: '2026-12-15T10:00:00.000Z',
      },
    ]);
    expect(harness.runRecords).toEqual([
      {
        id: 'judge-run-1',
        jobId: 'judge-job-1',
        role: 'judge',
        adapter: 'fake',
        model: 'vision-judge',
        account: 'judge-account',
        stationId: 'station-1',
        inputBundleSha256: 'b'.repeat(64),
        tokensIn: 200,
        tokensOut: 80,
        seconds: 4.2,
        outcome: 'no-change',
      },
    ]);

    expect(findings).toHaveLength(2);
    expect(findings[0]).toMatchObject({
      code: JUDGE_PROBLEM_CODE,
      severity: 'error',
      message: "The counter covers the speaker's face.",
      location: { frame: 120 },
      data: {
        rule: "Never cover the speaker's face with a counter.",
        startFrame: 120,
        endFrame: 150,
      },
    });
    expect(findings[0]?.hint).toContain("Never cover the speaker's face with a counter.");
    expect(findings[1]).toMatchObject({
      code: JUDGE_PROBLEM_CODE,
      message: 'The caption is wider than the safe zone.',
      location: { frame: 240 },
      data: {
        rule: 'Keep captions inside the safe zone.',
        startFrame: 240,
        endFrame: 300,
      },
    });

    // The judge step records only its score, run and findings; it has no
    // station transition port and never approves or moves the station.
    expect(Object.keys(harness.ports).sort()).toEqual([
      'createId',
      'queue',
      'recordJudgeRun',
      'runJudgeAttempt',
      'scores',
    ]);

    // When the approver rejects this flagged draft, the judge agreed,
    // and the agreement report shows it per format and station.
    await harness.scores.recordApproverDecision({
      stationId: 'station-1',
      versionId: 'version-2',
      decision: 'request-changes',
    });
    const agreement = await harness.scores.agreement();
    expect(agreement.overall.display).toBe('100%');
    expect(agreement.byFormat['format-1']?.display).toBe('100%');
    expect(agreement.byStation.captions?.display).toBe('100%');
  });

  it('throws CR-E9801 and stores no score when the judge output fails the schema', async () => {
    const harness = makeJudgeHarness();
    harness.setOutcome({
      ...harness.outcome,
      summary: judgeFixture('invalid-score.json'),
    });
    const runner = createStationJudgeRunner(harness.ports);
    const rejected = await runner(judgeInput()).catch((error: unknown) => error);
    expect(rejected).toBeInstanceOf(CutwrightError);
    if (rejected instanceof CutwrightError) {
      expect(rejected.finding.code).toBe(JUDGE_OUTPUT_INVALID_CODE);
      expect(rejected.finding.message).toContain('invalid output');
      expect(rejected.finding.data).toMatchObject({
        issues: [expect.objectContaining({ path: 'score' })],
      });
    }
    expect(await harness.scores.list()).toEqual([]);
    expect(harness.runRecords).toEqual([
      expect.objectContaining({ id: 'judge-run-1', role: 'judge', outcome: 'failed' }),
    ]);
  });

  it('parses a recorded fenced final message and returns its rule findings', async () => {
    const harness = makeJudgeHarness();
    harness.setOutcome({
      ...harness.outcome,
      summary: judgeFixture('fenced-captions.txt'),
    });
    const runner = createStationJudgeRunner(harness.ports);
    const findings = await runner(judgeInput());
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      code: JUDGE_PROBLEM_CODE,
      message: 'The caption is unreadable on the bright wall.',
      location: { frame: 30 },
      data: {
        rule: 'Use readable caption contrast.',
        startFrame: 30,
        endFrame: 45,
      },
    });
    const rows = await harness.scores.list();
    expect(rows[0]?.score).toBe(8);
    expect(rows[0]?.rubricVersion).toMatch(/^[0-9a-f]{64}$/u);
  });

  it('returns no findings for a clean draft and stores a clean score', async () => {
    const harness = makeJudgeHarness();
    const runner = createStationJudgeRunner(harness.ports);
    const findings = await runner(judgeInput());
    expect(findings).toEqual([]);
    const rows = await harness.scores.list();
    expect(rows[0]).toMatchObject({ score: 9, problems: [], agreedWithApprover: null });
  });

  it('uses the explicit rubric version and allows a default account', async () => {
    const harness = makeJudgeHarness();
    const runner = createStationJudgeRunner(harness.ports);
    await runner(
      judgeInput({
        rubricVersion: 'rubric-v7',
        judgeAgent: { adapter: 'fake', model: 'vision-judge', maxSeconds: 60 },
      }),
    );
    expect(harness.queuePayloads[0]).toMatchObject({ account: '', model: 'vision-judge' });
    const rows = await harness.scores.list();
    expect(rows[0]?.rubricVersion).toBe('rubric-v7');
  });

  it('refuses a missing judge ladder step, bad target or missing format before queueing', async () => {
    const harness = makeJudgeHarness();
    const runner = createStationJudgeRunner(harness.ports);
    await expect(rejectedCode(runner(judgeInput({ judgeAgent: undefined })))).resolves.toBe(
      'CR-E1103',
    );
    await expect(
      rejectedCode(
        runner(
          judgeInput({
            judgeAgent: { adapter: 'fake', model: ' ', account: 'a', maxSeconds: 60 },
          }),
        ),
      ),
    ).resolves.toBe('CR-E1104');
    await expect(
      rejectedCode(
        runner(
          judgeInput({
            judgeAgent: { adapter: 'fake', model: 'vision', account: 'a', maxSeconds: 0 },
          }),
        ),
      ),
    ).resolves.toBe('CR-E1104');
    await expect(rejectedCode(runner(judgeInput({ formatId: undefined })))).resolves.toBe(
      'CR-E1103',
    );
    await expect(rejectedCode(runner(judgeInput({ station: 'script' })))).resolves.toBe('CR-E1104');
    expect(harness.queuePayloads).toEqual([]);
    expect(harness.attemptRequests).toEqual([]);
    expect(await harness.scores.list()).toEqual([]);
  });
});
