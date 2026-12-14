import { randomUUID } from 'node:crypto';

import { CutroomError, finding } from '@cutroom/core';
import type { Finding } from '@cutroom/core';
import type { Actor, StationEventKind, StationState } from '@cutroom/schema';

import { buildStationBundleContents } from '../agents/bundle.js';
import type { StationBundleContents } from '../agents/bundle.js';
import { MAX_AUTO_FIX_ROUNDS, nextStationState } from '../contracts/stations.js';

import { judgeAppliesTo, renderProfileForStation } from './ports.js';
import type {
  StationAgentPurpose,
  StationAgentRunRecord,
  StationDraftInput,
  StationDraftOutcome,
  StationDrafterPorts,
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
 * `awaiting-approval`; only a person approves (C13), and every attempt
 * writes its `agent_runs` row.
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
  if (input.agent.model.trim() === '' || input.agent.account.trim() === '') {
    throw drafterError(
      'CR-E1104',
      `The agent target for station '${input.station}' has no model or account.`,
      'Resolve the ladder step model and account before queueing the job.',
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
  const expectedStates: readonly StationState[] =
    entry.kind === 'draft'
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
    await ports.store.applyStationTransition(transition);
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

  if (entry.kind === 'draft') {
    await applyTransition(
      'start-draft',
      'server',
      'Station agent queued.',
      position.draftVersionId,
      position.rounds,
    );
  } else if (entry.kind === 'revision') {
    const noteCount = (input.notes ?? []).filter(
      (note) => note.resolvedByVersionId === null,
    ).length;
    await applyTransition(
      'start-revision',
      'server',
      `Revision requested with ${String(noteCount)} note(s).`,
      position.draftVersionId,
      position.rounds + 1,
    );
  } else {
    await applyTransition(
      'redo',
      input.actor ?? 'server',
      entry.reason,
      position.draftVersionId,
      position.rounds,
    );
  }

  const firstPurpose: StationAgentPurpose =
    entry.kind === 'draft' ? 'draft' : entry.kind === 'revision' ? 'revision' : 'redo';
  const maxAttempts = MAX_AUTO_FIX_ROUNDS + 1;

  for (let attemptNumber = 1; attemptNumber <= maxAttempts; attemptNumber += 1) {
    if (signalAborted(signal)) {
      return {
        ...baseOutcome(),
        status: 'agent-failed',
        summary: 'Aborted before the station agent attempt ran.',
      };
    }
    const purpose: StationAgentPurpose = attemptNumber === 1 ? firstPurpose : 'auto-fix';
    const runId = createId();
    const { jobId } = await ports.queue.enqueueAgentJob({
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
      account: input.agent.account,
    });
    jobIds.push(jobId);
    const requestReason = entry.kind === 'redo' && attemptNumber === 1 ? entry.reason : undefined;
    const outcome = await ports.runAgentAttempt(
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
    await ports.store.recordAgentRun({
      id: runId,
      jobId,
      role: 'station',
      adapter: input.agent.adapter,
      model: input.agent.model,
      account: input.agent.account,
      stationId: input.stationId,
      inputBundleSha256: outcome.inputBundleSha256,
      outputVersionId: storedVersionId,
      tokensIn: outcome.tokensIn ?? null,
      tokensOut: outcome.tokensOut ?? null,
      seconds: outcome.seconds,
      outcome: runOutcome,
      summary: outcome.summary,
      reportEvents: outcome.reportEvents,
    });

    if (verdict.status === 'agent-failed') {
      // The queue retries this job (architecture section 13); the pass
      // stops where it stands instead of burning fix rounds on an
      // adapter failure that produced no draft.
      return {
        ...baseOutcome(),
        status: 'agent-failed',
        summary: verdict.summary,
      };
    }
    if (verdict.status === 'rejected') {
      return {
        ...baseOutcome(),
        status: 'rejected',
        finding: verdict.finding,
        offendingFiles: verdict.offendingFiles,
      };
    }

    const startsFromDrafting = position.state === 'drafting';
    const draftedEvent: StationEventKind = startsFromDrafting ? 'drafted' : 'revised';
    let roundFindings: Finding[];
    let roundVersionId = position.draftVersionId;
    let outputHashes: Readonly<Record<string, string>> | undefined;

    if (verdict.status === 'lint-failed') {
      // Nothing was stored, so the round shows the previous draft and
      // goes straight to its (already failing) checks: an unlinted
      // spec is never rendered (C4).
      roundFindings = verdict.findings;
      const firstFailure = roundFindings[0];
      await applyTransition(
        draftedEvent,
        `agent:${runId}`,
        firstFailure === undefined
          ? outcome.summary
          : `Agent draft failed lint: ${firstFailure.message}`,
        roundVersionId,
        position.rounds,
      );
      await applyTransition(
        'rendered',
        'server',
        'Render skipped: the draft failed lint.',
        roundVersionId,
        position.rounds,
      );
    } else {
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
        const rendered = await ports.render.renderDraft({
          editId: input.editId,
          stationId: input.stationId,
          station: input.station,
          versionId: roundVersionId,
          profile,
        });
        outputHashes = rendered.outputHashes;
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
      const checkFindings = await ports.runChecks({
        editId: input.editId,
        stationId: input.stationId,
        station: input.station,
        versionId: roundVersionId,
        ...(profile === undefined ? {} : { profile }),
      });
      const judgeFindings =
        ports.judge !== undefined && judgeAppliesTo(input.station)
          ? await ports.judge({
              editId: input.editId,
              stationId: input.stationId,
              station: input.station,
              versionId: roundVersionId,
            })
          : [];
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
 * @throws {CutroomError} `CR-E1103` or `CR-E1104` for an unusable input.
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
