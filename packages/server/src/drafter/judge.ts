import { randomUUID } from 'node:crypto';

import { CutwrightError, finding, toFrame } from '@cutwright/core';
import type { Finding } from '@cutwright/core';
import type { StationName } from '@cutwright/schema';

import {
  JUDGE_STATIONS,
  buildJudgeBundle,
  parseJudgeOutputText,
} from '../../../learn/src/judge/index.js';
import type {
  JudgeOutputIssue,
  JudgeProblem,
  JudgeStation,
} from '../../../learn/src/judge/index.js';

import type { StationJudgeJobPayload, StationJudgeStepPorts } from './judge-ports.js';
import type { StationAgentTarget, StationJudgeInput, StationJudgeRunner } from './ports.js';

/**
 * The concrete judge step (P13.02, F-131; fills the P12.05 judge hook):
 * queue one `judge` role agent job on the judge ladder step, hand it the
 * draft's stills at cuts, notes' ranges and anchors, QA reports and the
 * playbook rubric, validate its JSON output, store the score and its
 * problems in `judge_scores`, record the judge run, and return one error
 * finding per problem so the drafter's bounded fix loop can send the
 * draft back. The judge never approves and has no station transition
 * port: it cannot change a station state itself.
 */

/** Finding code when the judge output fails the output schema (CR-E9801). */
export const JUDGE_OUTPUT_INVALID_CODE = 'CR-E9801' as const;

/** Finding code for each problem the judge reports on a draft (CR-E9802). */
export const JUDGE_PROBLEM_CODE = 'CR-E9802' as const;

/** Job kind the agent pool routes judge jobs by. */
const JUDGE_JOB_KIND = 'judge-agent' as const;

/**
 * Builds a typed judge-step failure in the one shape callers throw.
 *
 * @param code - Registered finding code (`CR-E1103`, `CR-E1104` or `CR-E9801`).
 * @param message - One sentence naming the problem.
 * @param hint - The exact fix.
 * @param data - Open detail for the finding, when any.
 * @returns The error to throw.
 */
function judgeError(
  code: string,
  message: string,
  hint: string,
  data?: Record<string, unknown>,
): CutwrightError {
  return new CutwrightError(
    finding(code, { message, hint, ...(data === undefined ? {} : { data }) }),
  );
}

/**
 * Narrows a station name to one the judge scores.
 *
 * @param station - Station being judged.
 * @returns The judged station name.
 * @throws {CutwrightError} `CR-E1104` when the station is not judged.
 */
function requireJudgeStation(station: StationName): JudgeStation {
  if ((JUDGE_STATIONS as readonly string[]).includes(station)) {
    return station as JudgeStation;
  }
  throw judgeError(
    'CR-E1104',
    `The judge does not score station '${station}'.`,
    `Run the judge only for ${JUDGE_STATIONS.join(', ')}.`,
  );
}

/**
 * Reads the format id the edit belongs to, required to group judge
 * agreement per format.
 *
 * @param input - Judge input to read.
 * @returns The non-empty format id.
 * @throws {CutwrightError} `CR-E1103` when the format id is absent or blank.
 */
function requireFormatId(input: StationJudgeInput): string {
  if (input.formatId === undefined || input.formatId.trim() === '') {
    throw judgeError(
      'CR-E1103',
      `The judge for station '${input.station}' needs the edit's format id.`,
      'Pass the edit formatId when wiring the judge step so agreement is grouped per format.',
    );
  }
  return input.formatId;
}

/**
 * Validates and returns the judge-role ladder step the attempt runs on.
 *
 * @param input - Judge input carrying the resolved judge ladder step.
 * @returns The validated judge ladder step.
 * @throws {CutwrightError} `CR-E1103` when no judge step is set;
 *   `CR-E1104` when the model is empty or the time limit is not positive.
 */
function requireJudgeTarget(input: StationJudgeInput): StationAgentTarget {
  const target = input.judgeAgent;
  if (target === undefined) {
    throw judgeError(
      'CR-E1103',
      `Station '${input.station}' has no judge ladder step.`,
      'Resolve the judge role ladder step and pass it as judgeAgent before judging.',
    );
  }
  if (target.model.trim() === '') {
    throw judgeError(
      'CR-E1104',
      `The judge agent target for station '${input.station}' has no model.`,
      'Resolve the judge ladder step model before judging.',
    );
  }
  if (!Number.isFinite(target.maxSeconds) || target.maxSeconds <= 0) {
    throw judgeError(
      'CR-E1104',
      `The judge agent target for station '${input.station}' has no positive time limit.`,
      'Set a positive maxSeconds on the judge ladder step.',
    );
  }
  return target;
}

/**
 * Turns one judge problem into an error finding for the drafter loop:
 * the message, the rule as its hint and the start frame linked, with
 * the full end-exclusive range and rule carried in finding data.
 *
 * @param problem - Judge problem from the validated output.
 * @returns The error finding.
 */
function problemFinding(problem: JudgeProblem): Finding {
  return finding(JUDGE_PROBLEM_CODE, {
    message: problem.message,
    hint: `Fix what breaks the rule: ${problem.rule}`,
    location: { frame: toFrame(problem.startFrame) },
    data: {
      rule: problem.rule,
      startFrame: problem.startFrame,
      endFrame: problem.endFrame,
    },
  });
}

/**
 * Builds the `CR-E9801` error for a judge output that failed parsing or
 * schema validation, naming every issue path so the agent can fix all
 * of them at once.
 *
 * @param issues - Validation issues from the judge output schema.
 * @returns The error to throw.
 */
function invalidJudgeOutputError(issues: readonly JudgeOutputIssue[]): CutwrightError {
  const detail = issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ');
  return judgeError(
    JUDGE_OUTPUT_INVALID_CODE,
    `The judge returned invalid output (${detail}).`,
    'Return one JSON object with a score from 0 to 10 and problems naming frames and the rule each breaks.',
    { issues: issues.map((issue) => ({ ...issue })) },
  );
}

/**
 * Builds the queued judge job payload for one attempt.
 *
 * @param input - Judge input with draft identity.
 * @param judgeStation - Validated judged station.
 * @param target - Validated judge ladder step.
 * @param runId - Agent run id minted for the attempt.
 * @param account - Account name, empty for a single-account CLI.
 * @returns The queue payload.
 */
function judgeJobPayload(
  input: StationJudgeInput,
  judgeStation: JudgeStation,
  target: StationAgentTarget,
  runId: string,
  account: string,
): StationJudgeJobPayload {
  return {
    pool: 'agent',
    kind: JUDGE_JOB_KIND,
    role: 'judge',
    runId,
    editId: input.editId,
    stationId: input.stationId,
    station: judgeStation,
    versionId: input.versionId,
    adapter: target.adapter,
    model: target.model,
    account,
  };
}

/**
 * Creates the concrete P12.05 judge hook: one call queues a judge role
 * agent job on the judge ladder step, runs it over the draft bundle,
 * validates the recorded output schema, stores the score and problems
 * in `judge_scores`, records the judge run and returns one error
 * finding per problem. Invalid output throws `CR-E9801` and stores no
 * score; no station state is ever changed by this step. Longer than a
 * plain helper on purpose: queue, run, validation, storage and finding
 * mapping are one judge attempt's sequence, and splitting them would
 * scatter its single record order.
 *
 * @param ports - Judge queue, attempt runner, score recorder and optional run recorder.
 * @returns A judge runner for `StationDrafterPorts.judge`.
 */
export function createStationJudgeRunner(ports: StationJudgeStepPorts): StationJudgeRunner {
  const createId = ports.createId ?? ((): string => randomUUID());
  return async (input, signal) => {
    const judgeStation = requireJudgeStation(input.station);
    const formatId = requireFormatId(input);
    const target = requireJudgeTarget(input);
    const bundle = buildJudgeBundle({
      editId: input.editId,
      stationId: input.stationId,
      station: judgeStation,
      versionId: input.versionId,
      playbookText: input.playbookText,
      rubricText: input.rubricText,
      ...(input.rubricVersion === undefined ? {} : { rubricVersion: input.rubricVersion }),
      notes: input.notes,
      stills: input.stills,
      qaFindings: input.qaFindings,
    });
    const runId = createId();
    const account = target.account ?? '';
    const { jobId } = await ports.queue.enqueueJudgeJob(
      judgeJobPayload(input, judgeStation, target, runId, account),
      signal,
    );
    const outcome = await ports.runJudgeAttempt(
      {
        jobId,
        runId,
        role: 'judge',
        editId: input.editId,
        stationId: input.stationId,
        station: judgeStation,
        versionId: input.versionId,
        sourceEditDir: input.sourceEditDir,
        bundle,
        agent: target,
      },
      signal,
    );
    const runBase = {
      id: runId,
      jobId,
      role: 'judge' as const,
      adapter: target.adapter,
      model: target.model,
      account,
      stationId: input.stationId,
      inputBundleSha256: outcome.inputBundleSha256,
      tokensIn: outcome.tokensIn ?? null,
      tokensOut: outcome.tokensOut ?? null,
      seconds: outcome.seconds,
    };
    const validation = parseJudgeOutputText(outcome.summary);
    if (!validation.ok) {
      await ports.recordJudgeRun?.({ ...runBase, outcome: 'failed' });
      throw invalidJudgeOutputError(validation.issues);
    }
    await ports.scores.recordScore({
      stationId: input.stationId,
      versionId: input.versionId,
      formatId,
      station: judgeStation,
      rubricVersion: bundle.rubricVersion,
      score: validation.value.score,
      problems: validation.value.problems,
    });
    await ports.recordJudgeRun?.({ ...runBase, outcome: 'no-change' });
    return validation.value.problems.map(problemFinding);
  };
}
