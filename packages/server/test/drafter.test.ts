import { CutwrightError, finding } from '@cutwright/core';
import type { Finding, IssueEventInput } from '@cutwright/core';
import type { Note, StationName } from '@cutwright/schema';
import { describe, expect, it } from 'vitest';

import {
  JUDGE_STATIONS,
  MAX_AUTO_FIX_ROUNDS,
  draftStation,
  judgeAppliesTo,
  nextStationState,
  redoStation,
  renderProfileForStation,
  reviseStation,
} from '../src/index.js';
import type {
  StationAgentAttemptOutcome,
  StationAgentAttemptRequest,
  StationAgentJobPayload,
  StationAgentRunRecord,
  StationChecksInput,
  StationDraftInput,
  StationDrafterPorts,
  StationJudgeInput,
  StationRenderInput,
  StationTransitionRecord,
} from '../src/index.js';

/**
 * One error finding a scripted check returns.
 *
 * @param code - Registered finding code for the failure.
 * @returns The error finding.
 */
function errorFinding(code = 'CR-E1104'): Finding {
  return finding(code, { message: 'A check failed.', hint: 'Fix the draft spec.' });
}

/**
 * One stored open note for revision tests.
 *
 * @param overrides - Field overrides for the note under test.
 * @returns A stored station-scoped open note.
 */
function sampleNote(overrides: Partial<Note> = {}): Note {
  return {
    id: 'note-1',
    stationId: 'station-1',
    authorId: 'user-approver',
    scope: 'station',
    text: 'Soften the ending.',
    resolvedByVersionId: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    ...overrides,
  };
}

/**
 * The recorded side of one scripted ports harness: every call the
 * drafter made, in order, so tests assert behaviour at the boundaries.
 */
interface Harness {
  /** Ports wired to the scripted fakes below. */
  ports: StationDrafterPorts;
  /** Queued agent job payloads, in order. */
  queuePayloads: StationAgentJobPayload[];
  /** Agent attempt requests, in order. */
  attemptRequests: StationAgentAttemptRequest[];
  /** Applied station transitions, in order. */
  transitions: StationTransitionRecord[];
  /** Recorded agent runs, in order. */
  agentRuns: StationAgentRunRecord[];
  /** Recorded issue events, in order. */
  issueEvents: IssueEventInput[];
  /** Render calls, in order. */
  renderCalls: StationRenderInput[];
  /** Lint/check/QA calls, in order. */
  checkCalls: StationChecksInput[];
  /** Judge calls, in order. */
  judgeCalls: StationJudgeInput[];
  /** Stored station state after the applied transitions. */
  storedState: { state: string; rounds: number; draftVersionId: string | null };
}

/**
 * Builds one accepted attempt outcome storing `versionId`.
 *
 * @param versionId - Version the fake output check stored.
 * @returns The attempt outcome.
 */
function acceptedAttempt(versionId: string): StationAgentAttemptOutcome {
  return {
    summary: 'Drafted the station.',
    seconds: 12.5,
    tokensIn: 120,
    tokensOut: 40,
    inputBundleSha256: 'a'.repeat(64),
    reportEvents: [],
    verdict: { status: 'accepted', changedFiles: ['edit.yaml'], versionId, lintFindings: [] },
  };
}

/**
 * Builds one agent-failed attempt outcome that stored no draft.
 *
 * @param summary - Failure summary the fake agent reports.
 * @returns The attempt outcome.
 */
function failedAttempt(summary = 'The agent failed.'): StationAgentAttemptOutcome {
  return {
    summary,
    seconds: 2,
    inputBundleSha256: 'd'.repeat(64),
    reportEvents: [],
    verdict: { status: 'agent-failed', summary },
  };
}

/**
 * Wires scripted ports: agent attempts come from `attempts` in order,
 * lint/check/QA findings from `checks` in order (empty when the script
 * runs out), and judge findings from `judgeFindings` in order. Ids are
 * deterministic (`run-1`, `job-1`, ...) and the clock is fixed.
 *
 * @param attempts - Scripted agent attempt outcomes, one per attempt.
 * @param checks - Scripted lint/check/QA findings, one list per call.
 * @param judgeFindings - Scripted judge findings, one list per call.
 * @returns The harness with its recording ports.
 */
function makeHarness(
  attempts: StationAgentAttemptOutcome[],
  checks: Finding[][] = [],
  judgeFindings: Finding[][] = [],
): Harness {
  const queuePayloads: StationAgentJobPayload[] = [];
  const attemptRequests: StationAgentAttemptRequest[] = [];
  const transitions: StationTransitionRecord[] = [];
  const agentRuns: StationAgentRunRecord[] = [];
  const issueEvents: IssueEventInput[] = [];
  const renderCalls: StationRenderInput[] = [];
  const checkCalls: StationChecksInput[] = [];
  const judgeCalls: StationJudgeInput[] = [];
  const storedState: { state: string; rounds: number; draftVersionId: string | null } = {
    state: 'queued',
    rounds: 0,
    draftVersionId: 'version-1',
  };
  let attemptIndex = 0;
  let checkIndex = 0;
  let judgeIndex = 0;
  let runCounter = 0;
  let jobCounter = 0;
  const ports: StationDrafterPorts = {
    queue: {
      enqueueAgentJob: (payload: StationAgentJobPayload) => {
        queuePayloads.push(payload);
        jobCounter += 1;
        return Promise.resolve({ jobId: `job-${String(jobCounter)}` });
      },
    },
    runAgentAttempt: (request: StationAgentAttemptRequest) => {
      attemptRequests.push(request);
      const outcome = attempts[attemptIndex];
      attemptIndex += 1;
      if (outcome === undefined) {
        return Promise.reject(new Error('script ran out of agent attempts'));
      }
      return Promise.resolve(outcome);
    },
    store: {
      applyStationTransition: (transition: StationTransitionRecord) => {
        transitions.push(transition);
        storedState.state = transition.toState;
        storedState.rounds = transition.rounds;
        storedState.draftVersionId = transition.draftVersionId;
        return Promise.resolve();
      },
      recordAgentRun: (record: StationAgentRunRecord) => {
        agentRuns.push(record);
        return Promise.resolve();
      },
      recordIssueEvent: (event: IssueEventInput) => {
        issueEvents.push(event);
        return Promise.resolve();
      },
    },
    render: {
      renderDraft: (input: StationRenderInput) => {
        renderCalls.push(input);
        return Promise.resolve({ outputHashes: { proxy: 'hash-1' } });
      },
    },
    runChecks: (input: StationChecksInput) => {
      checkCalls.push(input);
      const findings = checks[checkIndex] ?? [];
      checkIndex += 1;
      return Promise.resolve(findings);
    },
    judge: (input: StationJudgeInput) => {
      judgeCalls.push(input);
      const findings = judgeFindings[judgeIndex] ?? [];
      judgeIndex += 1;
      return Promise.resolve(findings);
    },
    createId: () => {
      runCounter += 1;
      return `run-${String(runCounter)}`;
    },
    now: () => '2026-12-14T09:00:00.000Z',
  };
  return {
    ports,
    queuePayloads,
    attemptRequests,
    transitions,
    agentRuns,
    issueEvents,
    renderCalls,
    checkCalls,
    judgeCalls,
    storedState,
  };
}

/**
 * Builds one drafter input for a queued captions station.
 *
 * @param overrides - Field overrides for the case under test.
 * @returns A valid draft input.
 */
function draftInput(overrides: Partial<StationDraftInput> = {}): StationDraftInput {
  return {
    stationId: 'station-1',
    editId: 'edit-1',
    station: 'captions',
    state: 'queued',
    rounds: 0,
    sourceEditDir: '/unused/source-edit',
    parentVersionId: 'version-0',
    draftVersionId: 'version-1',
    skillText: '# Captions skill\n',
    playbookText: '# Playbook\n\n## captions\n\nShort lines.\n\n## look\n\nWarm grade.\n',
    preset: { format: 'reel' },
    agent: { adapter: 'fake', model: 'fake-model', account: 'fake-account', maxSeconds: 600 },
    ...overrides,
  };
}

/**
 * The transition events a harness recorded, in order.
 *
 * @param harness - Harness under test.
 * @returns The event kinds in application order.
 */
function transitionEvents(harness: Harness): string[] {
  return harness.transitions.map((transition) => transition.event);
}

describe('station render and judge maps (P12.05)', () => {
  it('renders drafts for stations 2 to 6, final for 7, and nothing for script', () => {
    expect(renderProfileForStation('script')).toBeUndefined();
    for (const station of ['takes', 'rough-cut', 'look', 'captions', 'graphics-sound'] as const) {
      expect(renderProfileForStation(station), station).toBe('draft');
    }
    expect(renderProfileForStation('final')).toBe('final');
  });

  it('fills the judge hook only for look, captions, graphics-sound and final', () => {
    expect(JUDGE_STATIONS).toEqual(['look', 'captions', 'graphics-sound', 'final']);
    expect(judgeAppliesTo('look')).toBe(true);
    expect(judgeAppliesTo('script')).toBe(false);
    expect(judgeAppliesTo('rough-cut')).toBe(false);
  });
});

describe('station draft loop (P12.05)', () => {
  it('passes a clean draft to awaiting-approval with one queued job and one run', async () => {
    const harness = makeHarness([acceptedAttempt('version-2')]);
    const resolvedNote = sampleNote({
      id: 'note-resolved',
      resolvedByVersionId: 'version-1',
    });
    const result = await draftStation(
      draftInput({ notes: [resolvedNote, sampleNote()] }),
      harness.ports,
    );
    expect(result.status).toBe('awaiting-approval');
    if (result.status !== 'awaiting-approval') {
      throw new Error('expected awaiting-approval');
    }
    expect(result.versionId).toBe('version-2');
    expect(result.showWithFindings).toBe(false);
    expect(result.findings).toEqual([]);
    expect(result.agentRunIds).toEqual(['run-1']);
    expect(transitionEvents(harness)).toEqual([
      'start-draft',
      'drafted',
      'rendered',
      'checks-passed',
    ]);
    expect(harness.transitions[0]).toMatchObject({ actor: 'server', fromState: 'queued' });
    expect(harness.transitions[1]).toMatchObject({
      actor: 'agent:run-1',
      draftVersionId: 'version-2',
    });
    expect(harness.queuePayloads).toEqual([
      expect.objectContaining({
        runId: 'run-1',
        station: 'captions',
        purpose: 'draft',
        attemptNumber: 1,
      }),
    ]);
    expect(harness.agentRuns).toEqual([
      expect.objectContaining({
        id: 'run-1',
        jobId: 'job-1',
        role: 'station',
        adapter: 'fake',
        model: 'fake-model',
        account: 'fake-account',
        stationId: 'station-1',
        outputVersionId: 'version-2',
        tokensIn: 120,
        tokensOut: 40,
        seconds: 12.5,
        outcome: 'changed',
      }),
    ]);
    expect(harness.renderCalls).toEqual([
      expect.objectContaining({ station: 'captions', versionId: 'version-2', profile: 'draft' }),
    ]);
    expect(harness.checkCalls).toHaveLength(1);
    expect(harness.judgeCalls).toHaveLength(1);
    // The bundle carries only this station, open notes only, no findings yet.
    const bundle = harness.attemptRequests[0]?.bundle;
    expect(bundle?.skillText).toContain('Captions skill');
    expect(bundle?.playbookText).toContain('Short lines.');
    expect(bundle?.playbookText).not.toContain('Warm grade.');
    expect(bundle?.notes.map((note) => note.id)).toEqual(['note-1']);
    expect(bundle?.findings).toEqual([]);
    expect(harness.storedState.state).toBe('awaiting-approval');
  });

  it('passes with warning findings and carries them to the approver', async () => {
    const warning = finding('CR-W2103', { message: 'A caption is long.', hint: 'Split it.' });
    const attempt = acceptedAttempt('version-2');
    attempt.verdict = {
      status: 'accepted',
      changedFiles: ['edit.yaml'],
      versionId: 'version-2',
      lintFindings: [warning],
    };
    const harness = makeHarness([attempt], [[warning]]);
    const result = await draftStation(draftInput(), harness.ports);
    expect(result.status).toBe('awaiting-approval');
    if (result.status !== 'awaiting-approval') {
      throw new Error('expected awaiting-approval');
    }
    expect(result.showWithFindings).toBe(false);
    expect(result.findings.map((item) => item.code)).toEqual(['CR-W2103', 'CR-W2103']);
  });

  it('sends a failed check back to the agent and passes on the fix round', async () => {
    const failure = errorFinding();
    const harness = makeHarness(
      [acceptedAttempt('version-2'), acceptedAttempt('version-3')],
      [[failure], []],
      [[], []],
    );
    const result = await draftStation(draftInput(), harness.ports);
    expect(result.status).toBe('awaiting-approval');
    if (result.status !== 'awaiting-approval') {
      throw new Error('expected awaiting-approval');
    }
    expect(result.versionId).toBe('version-3');
    expect(result.rounds).toBe(1);
    expect(transitionEvents(harness)).toEqual([
      'start-draft',
      'drafted',
      'rendered',
      'checks-failed',
      'revised',
      'rendered',
      'checks-passed',
    ]);
    expect(harness.agentRuns.map((run) => run.id)).toEqual(['run-1', 'run-2']);
    expect(harness.queuePayloads[1]).toMatchObject({ purpose: 'auto-fix', attemptNumber: 2 });
    // The fix round reads the findings that failed the first draft, and
    // its sandbox parents on the version the first round stored.
    expect(harness.attemptRequests[1]?.bundle.findings).toEqual([
      {
        code: failure.code,
        severity: failure.severity,
        message: failure.message,
        hint: failure.hint,
      },
    ]);
    expect(harness.attemptRequests[1]?.parentVersionId).toBe('version-2');
    expect(harness.storedState.rounds).toBe(1);
  });

  it('shows the draft with findings marked after two fix rounds still fail', async () => {
    const failures = [errorFinding(), errorFinding(), errorFinding()];
    const harness = makeHarness(
      [acceptedAttempt('version-2'), acceptedAttempt('version-3'), acceptedAttempt('version-4')],
      failures.map((failure) => [failure]),
    );
    const result = await draftStation(draftInput(), harness.ports);
    expect(result.status).toBe('awaiting-approval');
    if (result.status !== 'awaiting-approval') {
      throw new Error('expected awaiting-approval');
    }
    expect(result.showWithFindings).toBe(true);
    expect(result.findings).toEqual([failures[2]]);
    expect(result.versionId).toBe('version-4');
    expect(result.rounds).toBe(MAX_AUTO_FIX_ROUNDS);
    expect(result.agentRunIds).toEqual(['run-1', 'run-2', 'run-3']);
    expect(transitionEvents(harness)).toEqual([
      'start-draft',
      'drafted',
      'rendered',
      'checks-failed',
      'revised',
      'rendered',
      'checks-failed',
      'revised',
      'rendered',
      'checks-passed',
    ]);
    expect(harness.storedState.state).toBe('awaiting-approval');
  });

  it('lets a judge error fail the round and never calls the judge at rough-cut', async () => {
    const judgeFailure = errorFinding();
    const failing = makeHarness(
      [acceptedAttempt('version-2'), acceptedAttempt('version-3')],
      [[], []],
      [[judgeFailure], []],
    );
    const fixed = await draftStation(draftInput(), failing.ports);
    expect(fixed.status).toBe('awaiting-approval');
    expect(failing.judgeCalls).toHaveLength(2);
    expect(failing.attemptRequests[1]?.bundle.findings).toEqual([
      {
        code: judgeFailure.code,
        severity: judgeFailure.severity,
        message: judgeFailure.message,
        hint: judgeFailure.hint,
      },
    ]);

    const roughCut = makeHarness([acceptedAttempt('version-2')]);
    const roughResult = await draftStation(draftInput({ station: 'rough-cut' }), roughCut.ports);
    expect(roughResult.status).toBe('awaiting-approval');
    expect(roughCut.judgeCalls).toEqual([]);
  });

  it('passes the draft stills, notes, QA findings and judge ladder step to the judge hook', async () => {
    const warning = finding('CR-W2103', {
      message: 'A caption is long.',
      hint: 'Split it.',
    });
    const harness = makeHarness([acceptedAttempt('version-2')], [[warning]]);
    const stills = [{ name: 'cut-1.png', data: 'bytes', startFrame: 120, endFrame: 240 }];
    const judgeAgent = {
      adapter: 'fake' as const,
      model: 'vision-judge',
      account: 'judge-account',
      maxSeconds: 90,
    };
    const result = await draftStation(
      draftInput({
        formatId: 'format-1',
        rubricText: 'Check safe zones.',
        rubricVersion: 'rubric-v1',
        stills,
        notes: [sampleNote()],
        judgeAgent,
      }),
      harness.ports,
    );
    expect(result.status).toBe('awaiting-approval');
    expect(harness.judgeCalls).toEqual([
      {
        editId: 'edit-1',
        stationId: 'station-1',
        station: 'captions',
        versionId: 'version-2',
        formatId: 'format-1',
        playbookText: draftInput().playbookText,
        rubricText: 'Check safe zones.',
        rubricVersion: 'rubric-v1',
        notes: [sampleNote()],
        stills,
        qaFindings: [warning],
        sourceEditDir: '/unused/source-edit',
        judgeAgent,
      },
    ]);
  });

  it('skips the render call for the script station and renders final at full profile', async () => {
    const scriptHarness = makeHarness([acceptedAttempt('version-2')]);
    const scriptResult = await draftStation(draftInput({ station: 'script' }), scriptHarness.ports);
    expect(scriptResult.status).toBe('awaiting-approval');
    expect(scriptHarness.renderCalls).toEqual([]);
    expect(transitionEvents(scriptHarness)).toEqual([
      'start-draft',
      'drafted',
      'rendered',
      'checks-passed',
    ]);

    const finalHarness = makeHarness([acceptedAttempt('version-2')]);
    await draftStation(draftInput({ station: 'final' }), finalHarness.ports);
    expect(finalHarness.renderCalls).toEqual([
      expect.objectContaining({ station: 'final', profile: 'final' }),
    ]);
  });

  it('renders the current version when the agent changes nothing', async () => {
    const attempt: StationAgentAttemptOutcome = {
      summary: 'Nothing to fix.',
      seconds: 3,
      inputBundleSha256: 'b'.repeat(64),
      reportEvents: [],
      verdict: { status: 'accepted', changedFiles: [], lintFindings: [] },
    };
    const harness = makeHarness([attempt]);
    const result = await draftStation(draftInput(), harness.ports);
    expect(result.status).toBe('awaiting-approval');
    if (result.status !== 'awaiting-approval') {
      throw new Error('expected awaiting-approval');
    }
    expect(result.versionId).toBe('version-1');
    expect(harness.agentRuns[0]).toMatchObject({ outcome: 'no-change', outputVersionId: null });
    expect(harness.renderCalls[0]).toMatchObject({ versionId: 'version-1', profile: 'draft' });
  });

  it('sends output-check lint findings back without rendering the unstored spec', async () => {
    const lintFailure = errorFinding();
    const lintAttempt: StationAgentAttemptOutcome = {
      summary: 'Drafted a broken spec.',
      seconds: 4,
      inputBundleSha256: 'c'.repeat(64),
      reportEvents: [],
      verdict: { status: 'lint-failed', findings: [lintFailure] },
    };
    const harness = makeHarness([lintAttempt, acceptedAttempt('version-2')]);
    const result = await draftStation(draftInput(), harness.ports);
    expect(result.status).toBe('awaiting-approval');
    if (result.status !== 'awaiting-approval') {
      throw new Error('expected awaiting-approval');
    }
    expect(result.versionId).toBe('version-2');
    // The lint-failed attempt stored nothing, so it records no drafted
    // or rendered transition: the pass stays in drafting until the
    // stored second draft is written.
    expect(transitionEvents(harness)).toEqual([
      'start-draft',
      'drafted',
      'rendered',
      'checks-passed',
    ]);
    expect(harness.queuePayloads[1]).toMatchObject({ purpose: 'auto-fix', attemptNumber: 2 });
    // Only the stored second draft renders; the lint-failed round does not.
    expect(harness.renderCalls).toEqual([
      expect.objectContaining({ versionId: 'version-2', profile: 'draft' }),
    ]);
    expect(harness.checkCalls).toHaveLength(1);
    expect(harness.attemptRequests[1]?.bundle.findings).toEqual([
      {
        code: lintFailure.code,
        severity: lintFailure.severity,
        message: lintFailure.message,
        hint: lintFailure.hint,
      },
    ]);
    expect(harness.agentRuns.map((run) => run.outcome)).toEqual(['failed', 'changed']);
  });

  it('stops resumably in drafting when lint failures run out the attempts', async () => {
    const lintAttempt: StationAgentAttemptOutcome = {
      summary: 'Drafted a broken spec.',
      seconds: 4,
      inputBundleSha256: 'c'.repeat(64),
      reportEvents: [],
      verdict: { status: 'lint-failed', findings: [errorFinding()] },
    };
    const harness = makeHarness([lintAttempt, lintAttempt, lintAttempt]);
    const result = await draftStation(draftInput(), harness.ports);
    // No draft was ever stored, so nothing is shown at
    // awaiting-approval bearing the unstored spec's findings. The
    // previous draft still shows, in drafting, resumable.
    expect(result.status).toBe('agent-failed');
    if (result.status !== 'agent-failed') {
      throw new Error('expected agent-failed');
    }
    expect(result.summary).toContain('failed lint');
    expect(result.state).toBe('drafting');
    expect(result.agentRunIds).toEqual(['run-1', 'run-2', 'run-3']);
    expect(transitionEvents(harness)).toEqual(['start-draft']);
    expect(harness.renderCalls).toEqual([]);
    expect(harness.checkCalls).toEqual([]);
    expect(harness.storedState.state).toBe('drafting');
    expect(harness.storedState.draftVersionId).toBe('version-1');
  });

  it('retries a failing agent in-pass and stops without rendering when attempts run out', async () => {
    const firstAttempt = failedAttempt();
    firstAttempt.reportEvents = [{ kind: 'bug', text: 'The tool broke.' }];
    const harness = makeHarness([firstAttempt, failedAttempt(), failedAttempt()]);
    const result = await draftStation(draftInput(), harness.ports);
    expect(result.status).toBe('agent-failed');
    if (result.status !== 'agent-failed') {
      throw new Error('expected agent-failed');
    }
    expect(result.summary).toBe('The agent failed.');
    // Every retry queues a new job and writes a run, staying in drafting.
    expect(result.agentRunIds).toEqual(['run-1', 'run-2', 'run-3']);
    expect(result.jobIds).toEqual(['job-1', 'job-2', 'job-3']);
    expect(harness.queuePayloads.map((payload) => payload.purpose)).toEqual([
      'draft',
      'draft',
      'draft',
    ]);
    expect(harness.queuePayloads.map((payload) => payload.attemptNumber)).toEqual([1, 2, 3]);
    expect(transitionEvents(harness)).toEqual(['start-draft']);
    expect(harness.renderCalls).toEqual([]);
    expect(harness.checkCalls).toEqual([]);
    expect(harness.agentRuns).toHaveLength(3);
    expect(harness.agentRuns[0]).toMatchObject({ outcome: 'failed', outputVersionId: null });
    // The agent's issue report has no `agent_runs` column, so the loop
    // stores it as an issue event instead of dropping it.
    expect(harness.issueEvents).toEqual([{ kind: 'bug', text: 'The tool broke.' }]);
    expect(harness.storedState.state).toBe('drafting');
  });

  it('passes when an agent failure is retried in-pass with a new job', async () => {
    const harness = makeHarness([failedAttempt(), acceptedAttempt('version-2')]);
    const result = await draftStation(draftInput(), harness.ports);
    expect(result.status).toBe('awaiting-approval');
    if (result.status !== 'awaiting-approval') {
      throw new Error('expected awaiting-approval');
    }
    expect(result.versionId).toBe('version-2');
    expect(result.agentRunIds).toEqual(['run-1', 'run-2']);
    expect(transitionEvents(harness)).toEqual([
      'start-draft',
      'drafted',
      'rendered',
      'checks-passed',
    ]);
    expect(harness.queuePayloads.map((payload) => payload.purpose)).toEqual(['draft', 'draft']);
    expect(harness.agentRuns.map((run) => run.outcome)).toEqual(['failed', 'changed']);
    expect(harness.storedState.state).toBe('awaiting-approval');
  });

  it('resumes from drafting after an agent-failed pass instead of stranding the station', async () => {
    const harness = makeHarness([
      failedAttempt(),
      failedAttempt(),
      failedAttempt(),
      acceptedAttempt('version-2'),
    ]);
    const first = await draftStation(draftInput(), harness.ports);
    expect(first.status).toBe('agent-failed');
    expect(first.state).toBe('drafting');
    expect(transitionEvents(harness)).toEqual(['start-draft']);

    const resumed = await draftStation(draftInput({ state: 'drafting' }), harness.ports);
    expect(resumed.status).toBe('awaiting-approval');
    if (resumed.status !== 'awaiting-approval') {
      throw new Error('expected awaiting-approval');
    }
    expect(resumed.versionId).toBe('version-2');
    // The entry event is not replayed: the frozen table has no
    // start-draft from drafting, and the first pass already recorded it.
    expect(transitionEvents(harness)).toEqual([
      'start-draft',
      'drafted',
      'rendered',
      'checks-passed',
    ]);
    expect(harness.queuePayloads[3]).toMatchObject({ purpose: 'draft', attemptNumber: 1 });
    expect(harness.agentRuns).toHaveLength(4);
    expect(harness.storedState.state).toBe('awaiting-approval');
  });

  it('resumes from revising when a fix-round agent failure strands a draft pass', async () => {
    const failure = errorFinding();
    const harness = makeHarness(
      [
        acceptedAttempt('version-2'),
        failedAttempt(),
        failedAttempt(),
        acceptedAttempt('version-3'),
      ],
      [[failure], []],
    );
    const first = await draftStation(draftInput(), harness.ports);
    expect(first.status).toBe('agent-failed');
    expect(first.state).toBe('revising');
    expect(first.rounds).toBe(1);
    expect(transitionEvents(harness)).toEqual([
      'start-draft',
      'drafted',
      'rendered',
      'checks-failed',
    ]);
    expect(harness.queuePayloads.map((payload) => payload.purpose)).toEqual([
      'draft',
      'auto-fix',
      'auto-fix',
    ]);

    const resumed = await draftStation(
      draftInput({
        state: 'revising',
        rounds: 1,
        parentVersionId: 'version-2',
        draftVersionId: 'version-2',
      }),
      harness.ports,
    );
    expect(resumed.status).toBe('awaiting-approval');
    if (resumed.status !== 'awaiting-approval') {
      throw new Error('expected awaiting-approval');
    }
    expect(resumed.versionId).toBe('version-3');
    expect(resumed.rounds).toBe(1);
    expect(transitionEvents(harness)).toEqual([
      'start-draft',
      'drafted',
      'rendered',
      'checks-failed',
      'revised',
      'rendered',
      'checks-passed',
    ]);
    expect(harness.queuePayloads[3]).toMatchObject({ purpose: 'auto-fix', attemptNumber: 1 });
    expect(harness.attemptRequests[3]?.parentVersionId).toBe('version-2');
  });

  it('stops retrying when the signal aborts mid-pass and can still resume', async () => {
    const harness = makeHarness([failedAttempt(), acceptedAttempt('version-2')]);
    const controller = new AbortController();
    const scriptedRun = harness.ports.runAgentAttempt;
    harness.ports.runAgentAttempt = (request: StationAgentAttemptRequest, signal?: AbortSignal) => {
      const outcomePromise = scriptedRun(request, signal);
      controller.abort();
      return outcomePromise;
    };
    const first = await draftStation(draftInput(), harness.ports, controller.signal);
    expect(first.status).toBe('agent-failed');
    expect(first.agentRunIds).toEqual(['run-1']);
    expect(first.jobIds).toEqual(['job-1']);
    expect(harness.queuePayloads).toHaveLength(1);
    expect(harness.storedState.state).toBe('drafting');

    const resumed = await draftStation(draftInput({ state: 'drafting' }), harness.ports);
    expect(resumed.status).toBe('awaiting-approval');
    expect(transitionEvents(harness)).toEqual([
      'start-draft',
      'drafted',
      'rendered',
      'checks-passed',
    ]);
  });

  it('retries runner throws in-pass and resumes from drafting when they run out', async () => {
    const harness = makeHarness([acceptedAttempt('version-2')]);
    let runnerCalls = 0;
    // Every attempt of the first pass throws; the resumed pass succeeds.
    const failingCalls = MAX_AUTO_FIX_ROUNDS + 1;
    harness.ports.runAgentAttempt = (request: StationAgentAttemptRequest) => {
      harness.attemptRequests.push(request);
      runnerCalls += 1;
      if (runnerCalls <= failingCalls) {
        return Promise.reject(new Error('The adapter crashed.'));
      }
      return Promise.resolve(acceptedAttempt('version-2'));
    };
    const first = await draftStation(draftInput(), harness.ports);
    expect(first.status).toBe('agent-failed');
    if (first.status !== 'agent-failed') {
      throw new Error('expected agent-failed');
    }
    expect(first.summary).toBe('The adapter crashed.');
    expect(first.jobIds).toEqual(['job-1', 'job-2', 'job-3']);
    expect(first.agentRunIds).toEqual([]);
    // A threw attempt produced no outcome facts, so no run row is faked.
    expect(harness.agentRuns).toEqual([]);
    expect(harness.storedState.state).toBe('drafting');

    const resumed = await draftStation(draftInput({ state: 'drafting' }), harness.ports);
    expect(resumed.status).toBe('awaiting-approval');
    expect(transitionEvents(harness)).toEqual([
      'start-draft',
      'drafted',
      'rendered',
      'checks-passed',
    ]);
    expect(harness.agentRuns).toHaveLength(1);
  });

  it('retries enqueue throws in-pass and resumes from drafting when they run out', async () => {
    const harness = makeHarness([acceptedAttempt('version-2')]);
    const scriptedEnqueue = harness.ports.queue.enqueueAgentJob.bind(harness.ports.queue);
    let enqueueCalls = 0;
    // Every attempt of the first pass fails to queue; the resumed pass queues.
    const failingCalls = MAX_AUTO_FIX_ROUNDS + 1;
    harness.ports.queue.enqueueAgentJob = (payload: StationAgentJobPayload) => {
      enqueueCalls += 1;
      if (enqueueCalls <= failingCalls) {
        return Promise.reject(new Error('The queue is unavailable.'));
      }
      return scriptedEnqueue(payload);
    };
    const first = await draftStation(draftInput(), harness.ports);
    expect(first.status).toBe('agent-failed');
    if (first.status !== 'agent-failed') {
      throw new Error('expected agent-failed');
    }
    expect(first.summary).toBe('The queue is unavailable.');
    expect(first.jobIds).toEqual([]);
    expect(first.agentRunIds).toEqual([]);
    expect(harness.agentRuns).toEqual([]);
    expect(harness.queuePayloads).toEqual([]);
    expect(transitionEvents(harness)).toEqual(['start-draft']);
    expect(harness.storedState.state).toBe('drafting');

    const resumed = await draftStation(draftInput({ state: 'drafting' }), harness.ports);
    expect(resumed.status).toBe('awaiting-approval');
    expect(transitionEvents(harness)).toEqual([
      'start-draft',
      'drafted',
      'rendered',
      'checks-passed',
    ]);
  });

  it('stops when the output check rejects files outside the station', async () => {
    const rejection = finding('CR-E9301', {
      message: 'The agent changed files outside its station: refs/evil.yaml.',
      hint: 'Change only the station files.',
    });
    const attempt: StationAgentAttemptOutcome = {
      summary: 'Wrote outside.',
      seconds: 2,
      inputBundleSha256: 'e'.repeat(64),
      reportEvents: [],
      verdict: {
        status: 'rejected',
        finding: rejection,
        issueEvent: { kind: 'wrong', code: 'CR-E9301', text: rejection.message },
        offendingFiles: ['refs/evil.yaml'],
      },
    };
    const harness = makeHarness([attempt]);
    const result = await draftStation(draftInput(), harness.ports);
    expect(result.status).toBe('rejected');
    if (result.status !== 'rejected') {
      throw new Error('expected rejected');
    }
    expect(result.finding.code).toBe('CR-E9301');
    expect(result.offendingFiles).toEqual(['refs/evil.yaml']);
    expect(result.issueEvent).toEqual({
      kind: 'wrong',
      code: 'CR-E9301',
      text: rejection.message,
    });
    // The loop records the issue event through the store before returning,
    // so it survives even if nobody reads it off the outcome.
    expect(harness.issueEvents).toEqual([
      { kind: 'wrong', code: 'CR-E9301', text: rejection.message },
    ]);
    expect(harness.renderCalls).toEqual([]);
    expect(harness.agentRuns[0]).toMatchObject({ outcome: 'failed', outputVersionId: null });
  });

  it('queues a revision with the notes when changes are requested', async () => {
    const harness = makeHarness([acceptedAttempt('version-2')]);
    const result = await reviseStation(
      draftInput({ state: 'changes-requested', notes: [sampleNote()] }),
      harness.ports,
    );
    expect(result.status).toBe('awaiting-approval');
    expect(transitionEvents(harness)).toEqual([
      'start-revision',
      'revised',
      'rendered',
      'checks-passed',
    ]);
    expect(harness.queuePayloads[0]).toMatchObject({ purpose: 'revision' });
    expect(harness.attemptRequests[0]?.bundle.notes.map((note) => note.id)).toEqual(['note-1']);
    expect(harness.transitions[0]?.actor).toBe('server');
    expect(harness.transitions[0]?.reason).toContain('1');
    expect(harness.storedState.rounds).toBe(1);
  });

  it('refuses a revision with no open note before queueing a paid job', async () => {
    const harness = makeHarness([acceptedAttempt('version-2')]);
    const resolvedNote = sampleNote({ resolvedByVersionId: 'version-1' });
    await expect(
      reviseStation(draftInput({ state: 'changes-requested', notes: [] }), harness.ports),
    ).rejects.toMatchObject({ finding: { code: 'CR-E1103' } });
    await expect(
      reviseStation(
        draftInput({ state: 'changes-requested', notes: [resolvedNote] }),
        harness.ports,
      ),
    ).rejects.toMatchObject({ finding: { code: 'CR-E1103' } });
    expect(harness.transitions).toEqual([]);
    expect(harness.queuePayloads).toEqual([]);
    expect(harness.storedState.state).toBe('queued');
  });

  it('queues a fresh draft with the reason on redo', async () => {
    const harness = makeHarness([acceptedAttempt('version-2')]);
    const result = await redoStation(
      { ...draftInput({ state: 'awaiting-approval' }), reason: 'Wrong opening.' },
      harness.ports,
    );
    expect(result.status).toBe('awaiting-approval');
    expect(transitionEvents(harness)).toEqual(['redo', 'drafted', 'rendered', 'checks-passed']);
    expect(harness.transitions[0]).toMatchObject({
      actor: 'server',
      reason: 'Wrong opening.',
    });
    expect(harness.queuePayloads[0]).toMatchObject({ purpose: 'redo' });
    expect(harness.attemptRequests[0]).toMatchObject({ reason: 'Wrong opening.' });
    expect(harness.attemptRequests[0]?.bundle.findings).toEqual([]);
  });

  it('refuses a draft, revision or redo from the wrong state and an empty redo reason', async () => {
    const harness = makeHarness([acceptedAttempt('version-2')]);
    await expect(
      draftStation(draftInput({ state: 'approved' }), harness.ports),
    ).rejects.toMatchObject({ finding: { code: 'CR-E1104' } });
    await expect(
      reviseStation(draftInput({ state: 'queued' }), harness.ports),
    ).rejects.toMatchObject({ finding: { code: 'CR-E1104' } });
    await expect(
      redoStation({ ...draftInput({ state: 'approved' }), reason: 'Again.' }, harness.ports),
    ).rejects.toMatchObject({ finding: { code: 'CR-E1104' } });
    await expect(
      redoStation({ ...draftInput({ state: 'awaiting-approval' }), reason: ' ' }, harness.ports),
    ).rejects.toMatchObject({ finding: { code: 'CR-E1103' } });
    // Resume accepts only the mid-pass stop states, not a state that
    // is waiting on a person.
    await expect(
      draftStation(draftInput({ state: 'awaiting-approval' }), harness.ports),
    ).rejects.toMatchObject({ finding: { code: 'CR-E1104' } });
    expect(harness.transitions).toEqual([]);
    expect(harness.queuePayloads).toEqual([]);
  });

  it('refuses an empty agent target and an empty skill before queueing anything', async () => {
    const harness = makeHarness([acceptedAttempt('version-2')]);
    await expect(
      draftStation(
        draftInput({
          agent: { adapter: 'fake', model: ' ', account: 'fake-account', maxSeconds: 600 },
        }),
        harness.ports,
      ),
    ).rejects.toMatchObject({ finding: { code: 'CR-E1104' } });
    await expect(draftStation(draftInput({ skillText: ' ' }), harness.ports)).rejects.toMatchObject(
      { finding: { code: 'CR-E1103' } },
    );
    await expect(
      draftStation(
        draftInput({
          agent: { adapter: 'fake', model: 'fake-model', account: 'fake-account', maxSeconds: 0 },
        }),
        harness.ports,
      ),
    ).rejects.toMatchObject({ finding: { code: 'CR-E1104' } });
    expect(harness.queuePayloads).toEqual([]);
    expect(harness.transitions).toEqual([]);
  });

  it('allows a ladder step with no account for a single-account CLI', async () => {
    // `LadderStep.account` is optional in `@cutwright/agents`; the loop
    // queues and records an empty account instead of refusing.
    const harness = makeHarness([acceptedAttempt('version-2')]);
    const result = await draftStation(
      draftInput({ agent: { adapter: 'fake', model: 'fake-model', maxSeconds: 600 } }),
      harness.ports,
    );
    expect(result.status).toBe('awaiting-approval');
    expect(harness.queuePayloads[0]).toMatchObject({ account: '' });
    expect(harness.agentRuns[0]).toMatchObject({ account: '' });
  });

  it('threads the signal to render, checks and judge and stops when it aborts during checks', async () => {
    const harness = makeHarness([acceptedAttempt('version-2')], [[]]);
    const controller = new AbortController();
    const seenSignals: unknown[] = [];
    const scriptedRender = harness.ports.render.renderDraft.bind(harness.ports.render);
    harness.ports.render.renderDraft = (input: StationRenderInput, signal?: AbortSignal) => {
      seenSignals.push(signal);
      return scriptedRender(input, signal);
    };
    harness.ports.runChecks = (input: StationChecksInput, signal?: AbortSignal) => {
      seenSignals.push(signal);
      controller.abort();
      return Promise.resolve([]);
    };
    harness.ports.judge = (input: StationJudgeInput, signal?: AbortSignal) => {
      seenSignals.push(signal);
      return Promise.resolve([]);
    };
    const result = await draftStation(draftInput(), harness.ports, controller.signal);
    expect(result.status).toBe('agent-failed');
    // Render and checks received the pass signal; the pass stopped
    // before recording any checks verdict after the abort.
    expect(seenSignals).toEqual([controller.signal, controller.signal]);
    expect(transitionEvents(harness)).toEqual(['start-draft', 'drafted', 'rendered']);
    expect(harness.storedState.state).toBe('checking');

    // The same entry point resumes from checking by re-running only
    // the checks stage against the stored draft: no new agent job.
    const resumed = await draftStation(
      draftInput({ state: 'checking', parentVersionId: 'version-2', draftVersionId: 'version-2' }),
      harness.ports,
    );
    expect(resumed.status).toBe('awaiting-approval');
    if (resumed.status !== 'awaiting-approval') {
      throw new Error('expected awaiting-approval');
    }
    expect(resumed.versionId).toBe('version-2');
    expect(transitionEvents(harness)).toEqual([
      'start-draft',
      'drafted',
      'rendered',
      'checks-passed',
    ]);
    expect(harness.queuePayloads).toHaveLength(1);
    expect(harness.agentRuns).toHaveLength(1);
  });

  it('resumes from rendering when a render throw strands the station', async () => {
    const harness = makeHarness([acceptedAttempt('version-2')]);
    const scriptedRender = harness.ports.render.renderDraft.bind(harness.ports.render);
    let renderCalls = 0;
    harness.ports.render.renderDraft = (input: StationRenderInput, signal?: AbortSignal) => {
      renderCalls += 1;
      if (renderCalls === 1) {
        return Promise.reject(new Error('The renderer crashed.'));
      }
      return scriptedRender(input, signal);
    };
    const first = await draftStation(draftInput(), harness.ports);
    expect(first.status).toBe('agent-failed');
    if (first.status !== 'agent-failed') {
      throw new Error('expected agent-failed');
    }
    expect(first.summary).toBe('The renderer crashed.');
    expect(first.state).toBe('rendering');
    expect(transitionEvents(harness)).toEqual(['start-draft', 'drafted']);
    expect(harness.storedState.state).toBe('rendering');

    const resumed = await draftStation(
      draftInput({ state: 'rendering', parentVersionId: 'version-2', draftVersionId: 'version-2' }),
      harness.ports,
    );
    expect(resumed.status).toBe('awaiting-approval');
    if (resumed.status !== 'awaiting-approval') {
      throw new Error('expected awaiting-approval');
    }
    expect(resumed.versionId).toBe('version-2');
    // The resume re-renders the stored draft; no new agent job runs.
    expect(transitionEvents(harness)).toEqual([
      'start-draft',
      'drafted',
      'rendered',
      'checks-passed',
    ]);
    expect(harness.queuePayloads).toHaveLength(1);
    expect(harness.agentRuns).toHaveLength(1);
    expect(harness.checkCalls).toHaveLength(1);
  });

  it('returns agent-failed without queueing when the signal is already aborted', async () => {
    const harness = makeHarness([acceptedAttempt('version-2')]);
    const controller = new AbortController();
    controller.abort();
    const result = await draftStation(draftInput(), harness.ports, controller.signal);
    expect(result.status).toBe('agent-failed');
    expect(harness.queuePayloads).toEqual([]);
    expect(harness.transitions).toEqual([]);
    expect(harness.agentRuns).toEqual([]);
  });

  it('runs the story fixture stations through fake drafts and approvals', async () => {
    // Stories default to script (optional), rough-cut, captions,
    // graphics-sound and final (factory.md section 3).
    const storyStations: StationName[] = [
      'script',
      'rough-cut',
      'captions',
      'graphics-sound',
      'final',
    ];
    const profiles: (string | undefined)[] = [];
    let approvedCount = 0;
    for (const station of storyStations) {
      const harness = makeHarness([acceptedAttempt('version-2')]);
      harness.storedState.state = 'queued';
      const result = await draftStation(draftInput({ station }), harness.ports);
      expect(result.status, station).toBe('awaiting-approval');
      profiles.push(harness.renderCalls[0]?.profile);
      // A person approves; the loop itself never reaches approved.
      const approveTo = nextStationState('awaiting-approval', 'approve');
      expect(approveTo).toBe('approved');
      expect(transitionEvents(harness)).not.toContain('approve');
      approvedCount += 1;
      expect(harness.agentRuns).toHaveLength(1);
      expect(harness.agentRuns[0]).toMatchObject({ stationId: 'station-1', outcome: 'changed' });
    }
    expect(approvedCount).toBe(storyStations.length);
    expect(profiles).toEqual([undefined, 'draft', 'draft', 'draft', 'final']);
  });

  it('throws typed errors only, never a bare failure, for a missing version', async () => {
    const harness = makeHarness([acceptedAttempt('version-2')]);
    const rejection = await draftStation(
      draftInput({ parentVersionId: null, draftVersionId: null }),
      harness.ports,
    ).catch((error: unknown) => error);
    expect(rejection).toBeInstanceOf(CutwrightError);
    if (rejection instanceof CutwrightError) {
      expect(rejection.finding.code).toBe('CR-E1103');
    }
  });
});
