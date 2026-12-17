import { CutwrightError, finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';
import type { StationState } from '@cutwright/schema';

import { buildStationBundleContents } from '../agents/bundle.js';
import type { StationBundleContents } from '../agents/bundle.js';

import type { StationDraftInput, StationJudgeInput } from './ports.js';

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
export function drafterError(code: string, message: string, hint: string): CutwrightError {
  return new CutwrightError(finding(code, { message, hint }));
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
export function signalAborted(signal: AbortSignal | undefined): boolean {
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
export function attemptFailureSummary(error: unknown): string {
  if (error instanceof CutwrightError) {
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
export interface PassPosition {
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
 * @throws {CutwrightError} `CR-E1103` when a required value is missing;
 *   `CR-E1104` when the state or ladder step is not usable.
 * @returns The version the station currently shows (its draft version,
 *   or the edit's latest version when it has no draft yet).
 */
export function validateDraftInput(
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
 * @throws {CutwrightError} `CR-E1103` when the skill text is empty,
 *   from the bundle builder.
 */
export function buildAttemptBundle(
  input: StationDraftInput,
  findings: Finding[],
): StationBundleContents {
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
export function buildJudgeInput(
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
export function startingPosition(input: StationDraftInput, shownVersionId: string): PassPosition {
  return {
    state: input.state,
    rounds: input.rounds,
    draftVersionId: shownVersionId,
    parentVersionId: input.parentVersionId,
  };
}
