import { randomUUID } from 'node:crypto';

import { CutroomError, finding } from '@cutroom/core';
import type { Finding } from '@cutroom/core';
import type { Actor, StationEventKind, StationState } from '@cutroom/schema';

import { buildStationBundleContents } from '../agents/bundle.js';
import type { StationBundleContents } from '../agents/bundle.js';
import { MAX_AUTO_FIX_ROUNDS, nextStationState } from '../contracts/stations.js';

import { judgeAppliesTo, renderProfileForStation } from './ports.js';
import type {
  StationAgentAttemptOutcome,
  StationAgentPurpose,
  StationAgentRunRecord,
  StationDraftInput,
  StationDraftOutcome,
  StationDrafterPorts,
  StationJudgeInput,
  StationRedoInput,
  StationRenderProfile,
  StationTransitionRecord,
} from './ports.js';

/**
 * The station agent loop (P12.05; `plan/factory.md` section 3.2): one
 * drafting pass for one station — queue an agent job, run it in its
 * sandbox, render the stored draft with the station's profile, run
 * lint, check and QA and the judge hook, and send failures back to
 * the agent for at most {@link MAX_AUTO_FIX_ROUNDS} fix rounds before
 * showing the draft with its findings marked. The pass ends at
 * `awaiting-approval`; only a person approves (C13), and every completed
 * attempt writes its `agent_runs` row. An agent, queue or runner failure
 * retries in-pass with a new job (bounded by the same attempt count)
 * while staying in `drafting` or `revising`; when the attempts run out
 * the pass returns `agent-failed` there, and the same entry point
 * resumes it from that state without replaying the entry event. A pass
 * stopped in `rendering` or `checking` (abort or a render/checks throw)
 * resumes by re-running only that stage against its stored draft. A
 * rejected output check records its `CR-E9301` issue event through the
 * store port before the pass returns. A lint failure stored no draft,
 * so it records no drafted or rendered transition: the pass stays in
 * `drafting` or `revising` and sends the lint findings to the next
 * attempt, stopping resumably there when the attempts run out.
 *
 * This module owns only the loop: queueing, the sandboxed run, the
 * store, rendering and checks are caller ports (see `ports.ts`), so
 * the same loop runs against the real worker pools in production and
 * scripted fakes in tests. State moves go through the frozen
 * `STATION_TRANSITIONS` table; an event the table does not allow from
 * the current state throws instead of being recorded.
 */

/**
 * Builds a typed loop failure in the one shape callers here throw.
 *
 * @param code - Registered finding code (`CR-E1103` or `CR-E1104`).
 * @param message - One sentence naming the problem.
 * @param hint - The exact fix.
 * @returns The error to throw.
 */
function drafterError(code: string, message: string, hint: string): CutroomError {
  return new CutroomError(finding(code, { message, hint }));
}

/**
 * Whether a caller signal has aborted by now. Read through a helper
 * because a pass checks the signal, awaits port work, then checks it
 * again: the second read must see a late abort, which a direct
 * property read narrowed by the first read cannot express.
 *
 * @param signal - Signal to read, when the caller gave one.
 * @returns Whether the signal has aborted.
 */
function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Summarises a queue or runner throw for an `agent-failed` outcome. A
 * typed error keeps its finding code, because the code is the part a
 * person triaging the failure needs; any other throw keeps its message.
 * The outcome is the only channel left once the attempts run out, so
 * the summary must never be empty.
 *
 * @param error - Whatever the queue or runner threw.
 * @returns A one-line failure summary for the outcome.
 */
function attemptFailureSummary(error: unknown): string {
  if (error instanceof CutroomError) {
    return `${error.finding.code}: ${error.finding.message}`;
  }
  const message = error instanceof Error ? error.message : String(error);
  return message.trim() === ''
    ? 'The station agent attempt failed before it produced a draft.'
    : message;
}

/**
 * The mutable position of one drafting pass: the state machine's
 * current state, the rounds recorded so far, and the version the
 * station currently shows. Every applied transition updates all
 * three, so the next event always validates against the true state.
 */
interface PassPosition {
  /** Current station state. */
  state: StationState;
  /** Revision rounds recorded so far. */
  rounds: number;
  /** Version the station currently shows as its draft. */
  draftVersionId: string;
  /** Latest stored edit version; the next sandbox parents on it. */
  parentVersionId: string | null;
}

/**
 * Validates a pass input before anything is queued or recorded: the
 * station must start from the state the entry point expects, the
 * ladder step must be filled, and there must be a version to draft
 * from. Failures throw before the first transition, so a refused
 * pass leaves the station untouched.
 *
 * @param input - Pass input to validate.
 * @param expectedStates - States the entry point accepts.
 * @param entryName - Entry point name for the message.
 * @throws {CutroomError} `CR-E1103` when a required value is missing;
 *   `CR-E1104` when the state or ladder step is not usable.
 * @returns The version the station currently shows (its draft version,
 *   or the edit's latest version when it has no draft yet).
 */
function validateDraftInput(
  input: StationDraftInput,
  expectedStates: readonly StationState[],
  entryName: string,
): string {
  if (input.stationId.trim() === '' || input.editId.trim() === '') {
    throw drafterError(
      'CR-E1103',
      'The station drafting pass needs a station id and an edit id.',
      'Pass the station row id and its edit id from the stored station.',
    );
  }
  if (!expectedStates.includes(input.state)) {
    throw drafterError(
      'CR-E1104',
      `${entryName} cannot start station '${input.station}' from state '${input.state}'.`,
      `Start it from state ${expectedStates.join(' or ')}.`,
    );
  }
  // A blank account is allowed: `LadderStep.account` is optional for
  // CLIs with a single signed-in account, and the loop queues an empty
  // account for that case. The model is never optional.
  if (input.agent.model.trim() === '') {
    throw drafterError(
      'CR-E1104',
      `The agent target for station '${input.station}' has no model.`,
      'Resolve the ladder step model before queueing the job.',
    );
  }
  if (!Number.isFinite(input.agent.maxSeconds) || input.agent.maxSeconds <= 0) {
    throw drafterError(
      'CR-E1104',
      `The agent target for station '${input.station}' has no positive time limit.`,
      'Set a positive maxSeconds on the ladder step.',
    );
  }
  const shownVersionId = input.draftVersionId ?? input.parentVersionId;
  if (shownVersionId === null) {
    throw drafterError(
      'CR-E1103',
      `Station '${input.station}' has no version to draft from.`,
      'Store the edit first version, then start the station.',
    );
  }
  if (!Number.isInteger(input.rounds) || input.rounds < 0) {
    throw drafterError(
      'CR-E1104',
      `Station '${input.station}' rounds must be a nonnegative whole number.`,
      'Pass the rounds count stored on the station row.',
    );
  }
  return shownVersionId;
}

/**
 * Builds the bundle for one attempt: this station's parts plus the
 * findings of the last failed round (empty on the first attempt), so
 * a fix round reads exactly what it must fix.
 *
 * @param input - Pass input with the bundle parts.
 * @param findings - Findings of the previous round, if any.
 * @returns The selected bundle contents for the sandbox writer.
 * @throws {CutroomError} `CR-E1103` when the skill text is empty,
 *   from the bundle builder.
 */
function buildAttemptBundle(input: StationDraftInput, findings: Finding[]): StationBundleContents {
  return buildStationBundleContents({
    station: input.station,
    skillText: input.skillText,
    playbookText: input.playbookText,
    preset: input.preset,
    ...(input.examples === undefined ? {} : { examples: input.examples }),
    ...(input.notes === undefined ? {} : { notes: input.notes }),
    ...(input.stills === undefined ? {} : { stills: input.stills }),
    ...(input.transcriptText === undefined ? {} : { transcriptText: input.transcriptText }),
    findings,
  });
}

/**
 * Builds the judge request for one rendered and checked draft, passing
 * the judge everything it reads: stills at cuts, notes with their
 * ranges and anchors, the QA findings that just ran, the format rubric
 * and the judge-role ladder step.
 *
 * @param input - Pass input carrying the draft context.
 * @param versionId - Draft version that was rendered and checked.
 * @param qaFindings - QA findings from the checks that just ran.
 * @returns The judge input for the hook.
 */
function buildJudgeInput(
  input: StationDraftInput,
  versionId: string,
  qaFindings: Finding[],
): StationJudgeInput {
  return {
    editId: input.editId,
    stationId: input.stationId,
    station: input.station,
    versionId,
    playbookText: input.playbookText,
    rubricText: input.rubricText ?? '',
    notes: input.notes ?? [],
    stills: input.stills ?? [],
    qaFindings,
    sourceEditDir: input.sourceEditDir,
    ...(input.formatId === undefined ? {} : { formatId: input.formatId }),
    ...(input.rubricVersion === undefined ? {} : { rubricVersion: input.rubricVersion }),
    ...(input.judgeAgent === undefined ? {} : { judgeAgent: input.judgeAgent }),
  };
}

/**
 * The position a pass starts from.
 *
 * @param input - Validated pass input.
 * @param shownVersionId - Version the station currently shows, from
 *   {@link validateDraftInput}.
 * @returns The starting pass position.
 */
function startingPosition(input: StationDraftInput, shownVersionId: string): PassPosition {
  return {
    state: input.state,
    rounds: input.rounds,
    draftVersionId: shownVersionId,
    parentVersionId: input.parentVersionId,
  };
}

/**
 * Runs one drafting pass from its entry transition to
 * `awaiting-approval` or a terminal stop. Longer than a plain helper
 * because it owns the whole round pipeline: entry, attempts, render,
 * checks, judge and the bounded fix rounds, in state-machine order.
 *
 * @param input - Pass input (station, bundle parts, ladder step).
 * @param ports - Caller effects for queue, run, store, render, checks.
 * @param entry - Entry kind: fresh draft, requested revision or redo.
 * @param signal - Caller cancellation, forwarded to the attempt runs.
 * @returns The pass outcome described on {@link StationDraftOutcome}.
 * @throws {CutroomError} `CR-E1103` or `CR-E1104` for an unusable
 *   input or a transition the state table does not allow; bundle
 *   builder codes propagate unchanged.
 */
async function runStationPass(
  input: StationDraftInput,
  ports: StationDrafterPorts,
  entry: { kind: 'draft' } | { kind: 'revision' } | { kind: 'redo'; reason: string },
  signal?: AbortSignal,
): Promise<StationDraftOutcome> {
  // A pass that stopped mid-flight (agent failure, abort, queue or
  // runner throw, or a rejected output check) recorded its entry event
  // before it stopped, and the frozen table has no entry event from
  // those states. Resuming therefore accepts drafting, revising,
  // rendering and checking for every entry point and skips the entry
  // transition below; a revising station can come from any entry
  // point's fix round, so matching the resume state to the original
  // entry would strand exactly those. A pass resumed in rendering or
  // checking re-runs only the render/checks stage (see the prelude
  // before the attempt loop), because its draft is already stored.
  const resumed =
    input.state === 'drafting' ||
    input.state === 'revising' ||
    input.state === 'rendering' ||
    input.state === 'checking';
  const expectedStates: readonly StationState[] = resumed
    ? ['drafting', 'revising', 'rendering', 'checking']
    : entry.kind === 'draft'
      ? ['queued']
      : entry.kind === 'revision'
        ? ['changes-requested']
        : ['awaiting-approval', 'changes-requested'];
  const shownVersionId = validateDraftInput(
    input,
    expectedStates,
    entry.kind === 'draft' ? 'Draft' : entry.kind === 'revision' ? 'Revision' : 'Redo',
  );
  if (entry.kind === 'redo' && entry.reason.trim() === '') {
    throw drafterError(
      'CR-E1103',
      'A redo needs a reason.',
      'Write the one-line reason the draft is thrown away.',
    );
  }
  const position = startingPosition(input, shownVersionId);
  const createId = ports.createId ?? ((): string => randomUUID());
  const now = ports.now ?? ((): string => new Date().toISOString());
  const profile: StationRenderProfile | undefined = renderProfileForStation(input.station);
  const agentRunIds: string[] = [];
  const jobIds: string[] = [];

  /**
   * Applies one state-machine event through the store port.
   *
   * @param event - Event to apply.
   * @param actor - Who moved the station.
   * @param reason - One-line why.
   * @param draftVersionId - Draft version after the move.
   * @param rounds - Rounds after the move.
   * @throws {CutroomError} `CR-E1104` when the table allows no such move.
   */
  async function applyTransition(
    event: StationEventKind,
    actor: Actor,
    reason: string,
    draftVersionId: string,
    rounds: number,
  ): Promise<void> {
    const toState = nextStationState(position.state, event);
    if (toState === undefined) {
      throw drafterError(
        'CR-E1104',
        `Station '${input.station}' cannot take event '${event}' from state '${position.state}'.`,
        'Follow the station state table in factory.md section 3.2.',
      );
    }
    const transition: StationTransitionRecord = {
      stationId: input.stationId,
      fromState: position.state,
      toState,
      event,
      actor,
      reason,
      changedRanges: null,
      at: now(),
      draftVersionId,
      rounds,
    };
    await ports.store.applyStationTransition(transition, signal);
    position.state = toState;
    position.rounds = rounds;
    position.draftVersionId = draftVersionId;
  }

  /**
   * Builds the outcome fields every exit carries.
   *
   * @returns The shared outcome fields at the current position.
   */
  function baseOutcome(): {
    stationId: string;
    station: typeof input.station;
    state: StationState;
    agentRunIds: string[];
    jobIds: string[];
    rounds: number;
  } {
    return {
      stationId: input.stationId,
      station: input.station,
      state: position.state,
      agentRunIds: [...agentRunIds],
      jobIds: [...jobIds],
      rounds: position.rounds,
    };
  }

  // The first bundle builds before the entry transition, so an empty
  // skill refuses the pass with the station untouched. Later bundles
  // rebuild per attempt with the last round's findings.
  let attemptFindings: Finding[] = [];
  let currentBundle = buildAttemptBundle(input, attemptFindings);

  if (signalAborted(signal)) {
    // Nothing queued and no transition recorded: the caller retries
    // the pass once the signal clears, from the unchanged state.
    return {
      ...baseOutcome(),
      status: 'agent-failed',
      summary: 'Aborted before the station agent attempt ran.',
    };
  }

  // A resumed pass recorded its entry event before it stopped, so it
  // must not record it again: the frozen table has no such event from
  // drafting or revising, and replaying one would strand the resume.
  if (!resumed && entry.kind === 'draft') {
    await applyTransition(
      'start-draft',
      'server',
      'Station agent queued.',
      position.draftVersionId,
      position.rounds,
    );
  } else if (!resumed && entry.kind === 'revision') {
    const noteCount = (input.notes ?? []).filter(
      (note) => note.resolvedByVersionId === null,
    ).length;
    if (noteCount === 0) {
      // A revision with nothing to answer would queue a paid agent job
      // for no person's request. Refuse before any transition, so the
      // station stays in changes-requested for a real note to open.
      throw drafterError(
        'CR-E1103',
        `Station '${input.station}' has no open note to revise for.`,
        'Add an open note to the station, then start the revision.',
      );
    }
    await applyTransition(
      'start-revision',
      'server',
      `Revision requested with ${String(noteCount)} note(s).`,
      position.draftVersionId,
      position.rounds + 1,
    );
  } else if (!resumed && entry.kind === 'redo') {
    await applyTransition(
      'redo',
      input.actor ?? 'server',
      entry.reason,
      position.draftVersionId,
      position.rounds,
    );
  }

  const entryPurpose: StationAgentPurpose =
    entry.kind === 'draft' ? 'draft' : entry.kind === 'revision' ? 'revision' : 'redo';
  // A pass resumed in revising is continuing fix work the first pass
  // already started, so its first new attempt is an auto-fix; a pass
  // resumed in drafting continues its original entry purpose.
  const firstPurpose: StationAgentPurpose =
    resumed && position.state === 'revising' ? 'auto-fix' : entryPurpose;
  const maxAttempts = MAX_AUTO_FIX_ROUNDS + 1;
  // The purpose of the next attempt. An agent, queue or runner failure
  // retries the same purpose with a new job (the attempt produced no
  // draft to fix); lint and check failures queue an auto-fix next.
  let nextPurpose: StationAgentPurpose = firstPurpose;
  let lastFailureSummary = '';

  // Resume prelude for a pass that stopped while rendering or
  // checking: its draft is already stored and recorded as drafted, so
  // a fresh agent attempt would redo paid work. Re-run only the stage
  // it stopped in (render, then checks and judge); a checks failure
  // falls through to the attempt loop as the next auto-fix round.
  if (resumed && (input.state === 'rendering' || input.state === 'checking')) {
    let resumedOutputHashes: Readonly<Record<string, string>> | undefined;
    if (input.state === 'rendering') {
      try {
        if (profile !== undefined) {
          const rendered = await ports.render.renderDraft(
            {
              editId: input.editId,
              stationId: input.stationId,
              station: input.station,
              versionId: position.draftVersionId,
              profile,
            },
            signal,
          );
          resumedOutputHashes = rendered.outputHashes;
        }
      } catch (error: unknown) {
        return {
          ...baseOutcome(),
          status: 'agent-failed',
          summary: attemptFailureSummary(error),
        };
      }
      if (signalAborted(signal)) {
        return {
          ...baseOutcome(),
          status: 'agent-failed',
          summary: 'Aborted while the station draft was rendering.',
        };
      }
      await applyTransition(
        'rendered',
        'server',
        profile === undefined
          ? 'Script draft ready; no render needed.'
          : `Rendered ${profile} draft.`,
        position.draftVersionId,
        position.rounds,
      );
    }
    let resumedFindings: Finding[];
    try {
      const resumedCheckFindings = await ports.runChecks(
        {
          editId: input.editId,
          stationId: input.stationId,
          station: input.station,
          versionId: position.draftVersionId,
          ...(profile === undefined ? {} : { profile }),
        },
        signal,
      );
      if (signalAborted(signal)) {
        return {
          ...baseOutcome(),
          status: 'agent-failed',
          summary: 'Aborted while the station draft was being checked.',
        };
      }
      const resumedJudgeFindings =
        ports.judge !== undefined && judgeAppliesTo(input.station)
          ? await ports.judge(
              buildJudgeInput(input, position.draftVersionId, resumedCheckFindings),
              signal,
            )
          : [];
      resumedFindings = [...resumedCheckFindings, ...resumedJudgeFindings];
    } catch (error: unknown) {
      return {
        ...baseOutcome(),
        status: 'agent-failed',
        summary: attemptFailureSummary(error),
      };
    }
    if (signalAborted(signal)) {
      return {
        ...baseOutcome(),
        status: 'agent-failed',
        summary: 'Aborted while the station draft was being checked.',
      };
    }
    if (!resumedFindings.some((item) => item.severity === 'error')) {
      await applyTransition(
        'checks-passed',
        'server',
        'Lint, check, QA and judge passed.',
        position.draftVersionId,
        position.rounds,
      );
      return {
        ...baseOutcome(),
        status: 'awaiting-approval',
        versionId: position.draftVersionId,
        findings: resumedFindings,
        showWithFindings: false,
        ...(resumedOutputHashes === undefined ? {} : { outputHashes: resumedOutputHashes }),
      };
    }
    const firstResumedError = resumedFindings.find((item) => item.severity === 'error');
    await applyTransition(
      'checks-failed',
      'server',
      firstResumedError === undefined
        ? 'Checks failed.'
        : `Checks failed: ${firstResumedError.code} ${firstResumedError.message}`,
      position.draftVersionId,
      position.rounds + 1,
    );
    nextPurpose = 'auto-fix';
    attemptFindings = resumedFindings;
    currentBundle = buildAttemptBundle(input, attemptFindings);
  }

  for (let attemptNumber = 1; attemptNumber <= maxAttempts; attemptNumber += 1) {
    if (signalAborted(signal)) {
      return {
        ...baseOutcome(),
        status: 'agent-failed',
        summary:
          lastFailureSummary === ''
            ? 'Aborted before the station agent attempt ran.'
            : lastFailureSummary,
      };
    }
    const purpose = nextPurpose;
    const runId = createId();
    let jobId: string;
    try {
      ({ jobId } = await ports.queue.enqueueAgentJob(
        {
          pool: 'agent',
          kind: 'station-agent',
          runId,
          editId: input.editId,
          stationId: input.stationId,
          station: input.station,
          purpose,
          attemptNumber,
          adapter: input.agent.adapter,
          model: input.agent.model,
          account: input.agent.account ?? '',
        },
        signal,
      ));
    } catch (error: unknown) {
      // Queueing failed before any job existed. Retry in-pass with a
      // new job while attempts remain, staying in drafting or
      // revising; when they run out the pass stops resumably there
      // instead of stranding the station in a state no entry accepts.
      lastFailureSummary = attemptFailureSummary(error);
      if (attemptNumber === maxAttempts || signalAborted(signal)) {
        return {
          ...baseOutcome(),
          status: 'agent-failed',
          summary: lastFailureSummary,
        };
      }
      continue;
    }
    jobIds.push(jobId);
    const requestReason =
      entry.kind === 'redo' && purpose === firstPurpose ? entry.reason : undefined;
    let outcome: StationAgentAttemptOutcome;
    try {
      outcome = await ports.runAgentAttempt(
        {
          jobId,
          runId,
          editId: input.editId,
          stationId: input.stationId,
          station: input.station,
          purpose,
          attemptNumber,
          parentVersionId: position.parentVersionId,
          sourceEditDir: input.sourceEditDir,
          bundle: currentBundle,
          agent: input.agent,
          ...(requestReason === undefined ? {} : { reason: requestReason }),
          ...(signal === undefined ? {} : { signal }),
        },
        signal,
      );
    } catch (error: unknown) {
      // The runner threw before any outcome facts existed, so no run
      // row is faked for this attempt. Retry in-pass like a queue
      // failure, and stop resumably in drafting or revising when the
      // attempts (or the caller's patience) run out.
      lastFailureSummary = attemptFailureSummary(error);
      if (attemptNumber === maxAttempts || signalAborted(signal)) {
        return {
          ...baseOutcome(),
          status: 'agent-failed',
          summary: lastFailureSummary,
        };
      }
      continue;
    }
    agentRunIds.push(runId);

    const verdict = outcome.verdict;
    const storedVersionId =
      verdict.status === 'accepted' && verdict.versionId !== undefined ? verdict.versionId : null;
    const runOutcome: StationAgentRunRecord['outcome'] =
      verdict.status === 'accepted'
        ? storedVersionId === null
          ? 'no-change'
          : 'changed'
        : 'failed';
    // Issue reports the agent made have no `agent_runs` column, so
    // the loop stores each one as an issue event instead of dropping
    // it with the run row.
    for (const reportEvent of outcome.reportEvents) {
      await ports.store.recordIssueEvent(reportEvent, signal);
    }
    await ports.store.recordAgentRun(
      {
        id: runId,
        jobId,
        role: 'station',
        adapter: input.agent.adapter,
        model: input.agent.model,
        account: input.agent.account ?? '',
        stationId: input.stationId,
        inputBundleSha256: outcome.inputBundleSha256,
        outputVersionId: storedVersionId,
        tokensIn: outcome.tokensIn ?? null,
        tokensOut: outcome.tokensOut ?? null,
        seconds: outcome.seconds,
        outcome: runOutcome,
      },
      signal,
    );

    if (verdict.status === 'agent-failed') {
      // The attempt produced no draft. Retry in-pass with a new job
      // and the same purpose while attempts remain, staying in
      // drafting or revising; when they run out the pass stops there
      // and the same entry point resumes it from that state.
      lastFailureSummary = verdict.summary;
      if (attemptNumber === maxAttempts || signalAborted(signal)) {
        return {
          ...baseOutcome(),
          status: 'agent-failed',
          summary: verdict.summary,
        };
      }
      continue;
    }
    if (verdict.status === 'rejected') {
      // Record the CR-E9301 issue event through the store before
      // returning: the verdict is the only place it exists, and
      // dropping it would lose the rejection record. A rejection is
      // never retried in-pass; the pass stops in drafting or
      // revising, where the same entry point can resume it.
      await ports.store.recordIssueEvent(verdict.issueEvent, signal);
      return {
        ...baseOutcome(),
        status: 'rejected',
        finding: verdict.finding,
        issueEvent: verdict.issueEvent,
        offendingFiles: verdict.offendingFiles,
      };
    }
    if (signalAborted(signal)) {
      // The caller cancelled during the attempt. Stop before any
      // drafted or rendered transition, in drafting or revising,
      // where the same entry point resumes the pass.
      return {
        ...baseOutcome(),
        status: 'agent-failed',
        summary: 'Aborted before the station draft was rendered.',
      };
    }

    const startsFromDrafting = position.state === 'drafting';
    const draftedEvent: StationEventKind = startsFromDrafting ? 'drafted' : 'revised';
    let roundFindings: Finding[];
    let roundVersionId = position.draftVersionId;
    let outputHashes: Readonly<Record<string, string>> | undefined;

    if (verdict.status === 'lint-failed') {
      // Nothing was stored, so no draft was written and no render
      // started: recording drafted or rendered events here would
      // corrupt the station history. Stay in drafting or revising,
      // send the lint findings back to the agent, and retry. When
      // the attempts run out the pass stops resumably there, with
      // the previous draft still showing and no findings of the
      // unstored spec attached to it.
      const firstFailure = verdict.findings[0];
      lastFailureSummary =
        firstFailure === undefined
          ? outcome.summary
          : `Agent draft failed lint: ${firstFailure.message}`;
      if (attemptNumber === maxAttempts) {
        return {
          ...baseOutcome(),
          status: 'agent-failed',
          summary: lastFailureSummary,
        };
      }
      nextPurpose = 'auto-fix';
      attemptFindings = verdict.findings;
      currentBundle = buildAttemptBundle(input, attemptFindings);
      continue;
    }
    {
      if (storedVersionId !== null) {
        roundVersionId = storedVersionId;
        position.parentVersionId = storedVersionId;
      }
      await applyTransition(
        draftedEvent,
        `agent:${runId}`,
        outcome.summary,
        roundVersionId,
        position.rounds,
      );
      if (profile !== undefined) {
        try {
          const rendered = await ports.render.renderDraft(
            {
              editId: input.editId,
              stationId: input.stationId,
              station: input.station,
              versionId: roundVersionId,
              profile,
            },
            signal,
          );
          outputHashes = rendered.outputHashes;
        } catch (error: unknown) {
          // The render threw with the draft already recorded as
          // drafted. Stop in rendering, where the resume prelude
          // re-runs the render stage, instead of propagating a bare
          // throw that strands the station.
          return {
            ...baseOutcome(),
            status: 'agent-failed',
            summary: attemptFailureSummary(error),
          };
        }
        if (signalAborted(signal)) {
          // Cancelled during the render: stop before recording the
          // rendered transition the caller no longer waits for.
          return {
            ...baseOutcome(),
            status: 'agent-failed',
            summary: 'Aborted while the station draft was rendering.',
          };
        }
      }
      await applyTransition(
        'rendered',
        'server',
        profile === undefined
          ? 'Script draft ready; no render needed.'
          : `Rendered ${profile} draft.`,
        roundVersionId,
        position.rounds,
      );
      let checkFindings: Finding[];
      let judgeFindings: Finding[];
      try {
        checkFindings = await ports.runChecks(
          {
            editId: input.editId,
            stationId: input.stationId,
            station: input.station,
            versionId: roundVersionId,
            ...(profile === undefined ? {} : { profile }),
          },
          signal,
        );
      } catch (error: unknown) {
        // Checks threw with the draft already rendered. Stop in
        // checking, where the resume prelude re-runs the checks
        // stage, instead of stranding the station on a bare throw.
        return {
          ...baseOutcome(),
          status: 'agent-failed',
          summary: attemptFailureSummary(error),
        };
      }
      if (signalAborted(signal)) {
        // Cancelled during checks: do not spend a judge run, and do
        // not record a checks verdict nobody is waiting for.
        return {
          ...baseOutcome(),
          status: 'agent-failed',
          summary: 'Aborted while the station draft was being checked.',
        };
      }
      try {
        judgeFindings =
          ports.judge !== undefined && judgeAppliesTo(input.station)
            ? await ports.judge(buildJudgeInput(input, roundVersionId, checkFindings), signal)
            : [];
      } catch (error: unknown) {
        return {
          ...baseOutcome(),
          status: 'agent-failed',
          summary: attemptFailureSummary(error),
        };
      }
      if (signalAborted(signal)) {
        // Cancelled during checks or judging: the signal reached
        // those ports above, and the pass stops here instead of
        // recording a checks verdict nobody is waiting for.
        return {
          ...baseOutcome(),
          status: 'agent-failed',
          summary: 'Aborted while the station draft was being checked.',
        };
      }
      roundFindings = [...verdict.lintFindings, ...checkFindings, ...judgeFindings];
    }

    const hasErrors = roundFindings.some((item) => item.severity === 'error');
    if (!hasErrors) {
      await applyTransition(
        'checks-passed',
        'server',
        'Lint, check, QA and judge passed.',
        roundVersionId,
        position.rounds,
      );
      return {
        ...baseOutcome(),
        status: 'awaiting-approval',
        versionId: roundVersionId,
        findings: roundFindings,
        showWithFindings: false,
        ...(outputHashes === undefined ? {} : { outputHashes }),
      };
    }
    if (attemptNumber < maxAttempts) {
      const firstError = roundFindings.find((item) => item.severity === 'error');
      await applyTransition(
        'checks-failed',
        'server',
        firstError === undefined
          ? 'Checks failed.'
          : `Checks failed: ${firstError.code} ${firstError.message}`,
        roundVersionId,
        position.rounds + 1,
      );
      nextPurpose = 'auto-fix';
      attemptFindings = roundFindings;
      currentBundle = buildAttemptBundle(input, attemptFindings);
      continue;
    }
    // Fix rounds ran out: the draft is shown with its findings marked,
    // never hidden (factory.md section 3.2).
    await applyTransition(
      'checks-passed',
      'server',
      `Checks still failing after ${String(MAX_AUTO_FIX_ROUNDS)} fix rounds; showing the draft with findings marked.`,
      roundVersionId,
      position.rounds,
    );
    return {
      ...baseOutcome(),
      status: 'awaiting-approval',
      versionId: roundVersionId,
      findings: roundFindings,
      showWithFindings: true,
      ...(outputHashes === undefined ? {} : { outputHashes }),
    };
  }

  // Every attempt returns or continues, and the last attempt cannot
  // continue, so the loop never falls through. This throw only keeps
  // the type checker honest if the round bound ever changes.
  throw drafterError(
    'CR-E1104',
    `Station '${input.station}' drafting pass ended without a verdict.`,
    'Report this as a Cutroom bug with the station id and attempt count.',
  );
}

/**
 * Queues and runs the first draft of a queued station: the station
 * enters `drafting`, the agent drafts in its sandbox, the stored
 * draft renders and checks, and failures go back to the agent for at
 * most {@link MAX_AUTO_FIX_ROUNDS} fix rounds before the draft shows
 * with its findings marked at `awaiting-approval`.
 *
 * @param input - Station, bundle parts and ladder step for the pass.
 * @param ports - Caller effects for queue, run, store, render, checks.
 * @param signal - Caller cancellation, forwarded to the attempt runs.
 * @returns The pass outcome; `awaiting-approval` waits for a person.
 * @throws {CutroomError} `CR-E1103` or `CR-E1104` for an unusable
 *   input (wrong starting state, empty ladder step, no version).
 */
export function draftStation(
  input: StationDraftInput,
  ports: StationDrafterPorts,
  signal?: AbortSignal,
): Promise<StationDraftOutcome> {
  return runStationPass(input, ports, { kind: 'draft' }, signal);
}

/**
 * Queues and runs a revision for a station in `changes-requested`:
 * the open notes enter the bundle, the agent revises, and the loop
 * renders, checks and judges as for a fresh draft, with the same
 * bounded fix rounds on failure.
 *
 * @param input - Station, bundle parts (notes included) and ladder step.
 * @param ports - Caller effects for queue, run, store, render, checks.
 * @param signal - Caller cancellation, forwarded to the attempt runs.
 * @returns The pass outcome; `awaiting-approval` waits for a person.
 * @throws {CutroomError} `CR-E1103` when the station has no open note
 *   to revise for (a resumed pass in `revising` needs none: it already
 *   recorded its entry event); `CR-E1104` for an unusable input.
 */
export function reviseStation(
  input: StationDraftInput,
  ports: StationDrafterPorts,
  signal?: AbortSignal,
): Promise<StationDraftOutcome> {
  return runStationPass(input, ports, { kind: 'revision' }, signal);
}

/**
 * Queues a fresh draft after a person redoes a station in
 * `awaiting-approval` or `changes-requested`: the reason is recorded
 * on the redo event and handed to the agent, and the pass runs like a
 * fresh draft (but without a `start-draft` event — `redo` already
 * moved the station to `drafting`).
 *
 * @param input - Pass input plus the one-line redo reason.
 * @param ports - Caller effects for queue, run, store, render, checks.
 * @param signal - Caller cancellation, forwarded to the attempt runs.
 * @returns The pass outcome; `awaiting-approval` waits for a person.
 * @throws {CutroomError} `CR-E1103` when the reason is empty;
 *   `CR-E1104` for an unusable input or starting state.
 */
export function redoStation(
  input: StationRedoInput,
  ports: StationDrafterPorts,
  signal?: AbortSignal,
): Promise<StationDraftOutcome> {
  return runStationPass(input, ports, { kind: 'redo', reason: input.reason }, signal);
}
