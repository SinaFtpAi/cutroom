import { issueEventInputsForFindings } from './event.js';
import type { IssueFindingEventInput } from './event.js';
import type { RecordIssueEventHandler } from './ingest.js';
import type {
  AgentReportIssueInput,
  FailedJobIssueInput,
  IssueRecordEventInput,
  JudgeFlagAgreedInput,
  PersonFlagIssueInput,
  StationRoundsExceededInput,
  StillFailingDraftIssueInput,
} from './inputs.js';
import type { RecordIssueEventResult } from './rows.js';
import { nonNegativeInteger } from './validation.js';
import {
  ISSUE_JOB_FAILED_CODE,
  ISSUE_MAX_AUTO_FIX_ROUNDS,
  ISSUE_STATION_ROUND_LIMIT,
} from './vocabularies.js';

/**
 * Records one finally failed job (after its retries ran out) as a
 * crash event grouped by job kind and normalised reason.
 *
 * @param record - Bound table event recorder.
 * @param input - Failed job fields.
 * @returns The recording result.
 */
export function recordFailedJobEvent(
  record: RecordIssueEventHandler,
  input: FailedJobIssueInput,
): Promise<RecordIssueEventResult> {
  const attempts = nonNegativeInteger(
    input.attempts,
    'attempts',
    'Pass the job attempts count from the job row.',
  );
  return record({
    source: 'run',
    kind: 'crash',
    text: input.reason,
    title: `Job failed after ${String(attempts)} attempts: ${input.jobKind}`,
    code: input.code ?? ISSUE_JOB_FAILED_CODE,
    nodeKind: input.jobKind,
    ...(input.editId === undefined ? {} : { editId: input.editId }),
    ...(input.runId === undefined ? {} : { runId: input.runId }),
    ...(input.at === undefined ? {} : { at: input.at }),
    data: { jobId: input.jobId, jobKind: input.jobKind, attempts },
  });
}

/**
 * Records the failing findings of a draft that still fails after the
 * agent's 2 automatic fix rounds, one event per finding code. Below
 * the 2-round threshold nothing is recorded.
 *
 * @param record - Bound table event recorder.
 * @param input - Draft, station, rounds and failing findings.
 * @returns One recording result per event recorded; empty before the threshold.
 * @throws {IssueError} CR-E9808 when rounds is not a nonnegative integer.
 */
export async function recordStillFailingDraftEvents(
  record: RecordIssueEventHandler,
  input: StillFailingDraftIssueInput,
): Promise<RecordIssueEventResult[]> {
  const rounds = nonNegativeInteger(
    input.rounds,
    'rounds',
    'Pass the rounds count recorded on the station row.',
  );
  if (rounds < ISSUE_MAX_AUTO_FIX_ROUNDS || input.findings.length === 0) {
    return [];
  }
  const eventInputs = issueEventInputsForFindings(input.findings, {
    source: 'qa',
    kind: 'wrong',
    ...(input.nodeVersion === undefined ? {} : { nodeVersion: input.nodeVersion }),
    ...(input.presetFamily === undefined ? {} : { presetFamily: input.presetFamily }),
    ...(input.editId === undefined ? {} : { edit: input.editId }),
    ...(input.runId === undefined ? {} : { run: input.runId }),
  });
  const recorded: RecordIssueEventResult[] = [];
  for (const eventInput of eventInputs) {
    recorded.push(await record(stationDraftRecordInput(eventInput, input, rounds)));
  }
  return recorded;
}

/**
 * Adds the station context to one converted finding event input.
 *
 * @param eventInput - Event converted from a failing finding.
 * @param input - Draft context with station, version and time.
 * @param rounds - Validated automatic fix rounds.
 * @returns The record input for one station draft finding.
 */
function stationDraftRecordInput(
  eventInput: IssueFindingEventInput,
  input: StillFailingDraftIssueInput,
  rounds: number,
): IssueRecordEventInput {
  return {
    source: eventInput.source,
    kind: eventInput.kind,
    text: eventInput.text,
    code: eventInput.code,
    ...(eventInput.nodeKind === undefined ? {} : { nodeKind: eventInput.nodeKind }),
    ...(eventInput.nodeVersion === undefined ? {} : { nodeVersion: eventInput.nodeVersion }),
    ...(eventInput.presetFamily === undefined ? {} : { presetFamily: eventInput.presetFamily }),
    ...(eventInput.edit === undefined ? {} : { editId: eventInput.edit }),
    ...(eventInput.run === undefined ? {} : { runId: eventInput.run }),
    ...(eventInput.frame === undefined ? {} : { frame: eventInput.frame }),
    ...(input.at === undefined ? {} : { at: input.at }),
    data: {
      ...eventInput.data,
      station: input.station,
      rounds,
      ...(input.versionId === undefined ? {} : { versionId: input.versionId }),
    },
  };
}

/**
 * Records a judge flag when the approver's decision agreed with it; a
 * flag the approver rejected is feedback for the judge, not an issue.
 *
 * @param record - Bound table event recorder.
 * @param input - Judge problem and whether the approver agreed.
 * @returns The recording result, or null when the approver disagreed.
 */
export function recordJudgeFlagAgreedEvent(
  record: RecordIssueEventHandler,
  input: JudgeFlagAgreedInput,
): Promise<RecordIssueEventResult | null> {
  if (!input.agreedWithApprover) {
    return Promise.resolve(null);
  }
  return record({
    source: 'judge',
    kind: 'wrong',
    text: input.problem.text,
    ...(input.problem.code === undefined ? {} : { code: input.problem.code }),
    ...(input.problem.nodeKind === undefined ? {} : { nodeKind: input.problem.nodeKind }),
    ...(input.problem.presetFamily === undefined
      ? {}
      : { presetFamily: input.problem.presetFamily }),
    ...(input.problem.frame === undefined ? {} : { frame: input.problem.frame }),
    ...(input.editId === undefined ? {} : { editId: input.editId }),
    ...(input.runId === undefined ? {} : { runId: input.runId }),
    ...(input.at === undefined ? {} : { at: input.at }),
    data: {
      station: input.station,
      agreedWithApprover: true,
      ...(input.versionId === undefined ? {} : { versionId: input.versionId }),
      ...(input.problem.rule === undefined ? {} : { rule: input.problem.rule }),
    },
  });
}

/**
 * Records a station that took more than 3 revision rounds as a slowed
 * event; the threshold itself is not an issue.
 *
 * @param record - Bound table event recorder.
 * @param input - Station and revision rounds.
 * @returns The recording result, or null at or below the threshold.
 * @throws {IssueError} CR-E9808 when rounds is not a nonnegative integer.
 */
export function recordStationRoundsExceededEvent(
  record: RecordIssueEventHandler,
  input: StationRoundsExceededInput,
): Promise<RecordIssueEventResult | null> {
  const rounds = nonNegativeInteger(
    input.rounds,
    'rounds',
    'Pass the rounds count recorded on the station row.',
  );
  if (rounds <= ISSUE_STATION_ROUND_LIMIT) {
    return Promise.resolve(null);
  }
  return record({
    source: 'run',
    kind: 'slowed',
    text: `Station ${input.station} took ${String(rounds)} revision rounds.`,
    ...(input.editId === undefined ? {} : { editId: input.editId }),
    ...(input.runId === undefined ? {} : { runId: input.runId }),
    ...(input.at === undefined ? {} : { at: input.at }),
    data: {
      station: input.station,
      rounds,
      ...(input.versionId === undefined ? {} : { versionId: input.versionId }),
    },
  });
}

/**
 * Records an agent's `report` call through MCP as an agent event.
 *
 * @param record - Bound table event recorder.
 * @param input - Agent report fields.
 * @returns The recording result.
 */
export function recordAgentReportEvent(
  record: RecordIssueEventHandler,
  input: AgentReportIssueInput,
): Promise<RecordIssueEventResult> {
  return record({
    source: 'agent',
    kind: input.kind,
    text: input.text,
    ...(input.editId === undefined ? {} : { editId: input.editId }),
    ...(input.runId === undefined ? {} : { runId: input.runId }),
    ...(input.frame === undefined ? {} : { frame: input.frame }),
    ...(input.code === undefined ? {} : { code: input.code }),
    ...(input.nodeKind === undefined ? {} : { nodeKind: input.nodeKind }),
    ...(input.presetFamily === undefined ? {} : { presetFamily: input.presetFamily }),
    ...(input.data === undefined ? {} : { data: input.data }),
    ...(input.at === undefined ? {} : { at: input.at }),
  });
}

/**
 * Records the app's "flag a problem" button on any frame as a person
 * event, with the frame and still media when the app sent them.
 *
 * @param record - Bound table event recorder.
 * @param input - Person flag fields.
 * @returns The recording result.
 */
export function recordPersonFlagEvent(
  record: RecordIssueEventHandler,
  input: PersonFlagIssueInput,
): Promise<RecordIssueEventResult> {
  return record({
    source: 'person',
    kind: input.kind ?? 'wrong',
    text: input.text,
    ...(input.editId === undefined ? {} : { editId: input.editId }),
    ...(input.frame === undefined ? {} : { frame: input.frame }),
    ...(input.stillMedia === undefined ? {} : { stillMedia: input.stillMedia }),
    ...(input.data === undefined ? {} : { data: input.data }),
    ...(input.at === undefined ? {} : { at: input.at }),
  });
}
