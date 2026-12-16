/**
 * The station agent loop (P12.05): ports plus the drafting pass —
 * queue, sandbox run, render, lint/check/QA, judge hook and bounded
 * fix rounds — for one station at a time (`plan/factory.md` section
 * 3.2). See `station-drafter.ts` for the loop and `ports.ts` for the
 * caller effects it drives. `judge.ts` fills the judge hook (P13.02).
 */
export { JUDGE_STATIONS, judgeAppliesTo, renderProfileForStation } from './ports.js';
export type {
  StationAgentAttemptOutcome,
  StationAgentAttemptRequest,
  StationAgentAttemptRunner,
  StationAgentJobPayload,
  StationAgentOutputVerdict,
  StationAgentPurpose,
  StationAgentQueuePort,
  StationAgentRunRecord,
  StationAgentTarget,
  StationChecksInput,
  StationChecksRunner,
  StationDraftInput,
  StationDraftOutcome,
  StationDraftOutcomeBase,
  StationDrafterPorts,
  StationJudgeInput,
  StationJudgeRunner,
  StationRedoInput,
  StationRenderInput,
  StationRenderPort,
  StationRenderProfile,
  StationRenderResult,
  StationStorePort,
  StationTransitionRecord,
} from './ports.js';
export {
  JUDGE_OUTPUT_INVALID_CODE,
  JUDGE_PROBLEM_CODE,
  createStationJudgeRunner,
} from './judge.js';
export type {
  StationJudgeAttemptOutcome,
  StationJudgeAttemptRequest,
  StationJudgeAttemptRunner,
  StationJudgeJobPayload,
  StationJudgeQueuePort,
  StationJudgeRunRecord,
  StationJudgeStepPorts,
} from './judge-ports.js';
export { draftStation, redoStation, reviseStation } from './station-drafter.js';
