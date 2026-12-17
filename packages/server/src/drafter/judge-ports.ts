import type { AgentAdapterName } from '@cutwright/core';
import type { StationName } from '@cutwright/schema';

import type { JudgeBundle, JudgeScoreRecorder } from '../../../learn/src/judge/index.js';

import type { StationAgentTarget } from './ports.js';

/**
 * Ports and value shapes of the concrete judge step (P13.02; fills the
 * P12.05 judge hook): the judge job payload, the sandboxed judge
 * attempt, the agent-run record and the score recorder. They mirror the
 * P12.05 station ports, with a separate judge queue and attempt runner
 * so a judge job carries role `judge` and never touches edit files.
 */

/**
 * One queued judge agent job, as the judge step enqueues it into the
 * `agent` pool: the judge role, the draft it scores and the judge
 * ladder step it runs on.
 */
export interface StationJudgeJobPayload {
  /** Pool the job queues in; always the agent pool. */
  pool: 'agent';
  /** Job kind the scheduler routes by. */
  kind: 'judge-agent';
  /** Agent role, always `judge`. */
  role: 'judge';
  /** Agent run id the attempt completes as. */
  runId: string;
  /** Edit the station belongs to. */
  editId: string;
  /** Station row id being judged. */
  stationId: string;
  /** Station name being judged. */
  station: StationName;
  /** Draft version being judged. */
  versionId: string;
  /** Adapter name from the judge ladder step. */
  adapter: AgentAdapterName;
  /** Vision-capable model id from the judge ladder step. */
  model: string;
  /** Account name from the judge ladder step; never a credential. */
  account: string;
}

/**
 * The agent-pool queue side of the judge step. The server implements
 * it over the `jobs` table; tests record the payloads.
 */
export interface StationJudgeQueuePort {
  /**
   * Queues one judge job and returns its `jobs` row id.
   *
   * @param payload - The judge job to queue.
   * @param signal - Caller cancellation, when given.
   * @returns The queued job id, echoed into `agent_runs.job_id`.
   */
  enqueueJudgeJob(
    payload: StationJudgeJobPayload,
    signal?: AbortSignal,
  ): Promise<{ jobId: string }>;
}

/**
 * One sandboxed judge attempt request: the queued job and run, the
 * draft being judged, the source edit folder, the assembled bundle and
 * the judge ladder step.
 */
export interface StationJudgeAttemptRequest {
  /** Queued job id from the queue port. */
  jobId: string;
  /** Agent run id this attempt completes as. */
  runId: string;
  /** Agent role, always `judge`. */
  role: 'judge';
  /** Edit being judged. */
  editId: string;
  /** Station row id being judged. */
  stationId: string;
  /** Station name being judged. */
  station: StationName;
  /** Draft version being judged. */
  versionId: string;
  /** Source edit folder the wiring materializes the sandbox from. */
  sourceEditDir: string;
  /** Judge bundle with stills, notes, QA reports, rubric and prompt. */
  bundle: JudgeBundle;
  /** Judge-role ladder step the attempt runs on. */
  agent: StationAgentTarget;
}

/**
 * What one judge attempt came back with: the agent's final message to
 * parse as judge output, its run facts (seconds, tokens and bundle
 * hash) and nothing else. Judge attempts never change edit files.
 */
export interface StationJudgeAttemptOutcome {
  /** The judge agent's final message, containing its JSON output. */
  summary: string;
  /** Wall seconds the attempt took. */
  seconds: number;
  /** Input tokens the adapter reported, when it reports them. */
  tokensIn?: number;
  /** Output tokens the adapter reported, when it reports them. */
  tokensOut?: number;
  /** SHA-256 over every bundle file (`agent_runs.input_bundle_sha256`). */
  inputBundleSha256: string;
}

/**
 * Runs one queued, sandboxed judge attempt end to end.
 *
 * @param request - The queued judge attempt to run.
 * @param signal - Caller cancellation, when given.
 * @returns The judge attempt outcome.
 */
export type StationJudgeAttemptRunner = (
  request: StationJudgeAttemptRequest,
  signal?: AbortSignal,
) => Promise<StationJudgeAttemptOutcome>;

/**
 * One `agent_runs` row the judge step records for a judge attempt:
 * role `judge`, the ladder step that ran, the bundle hash and the
 * token, time and outcome counts.
 */
export interface StationJudgeRunRecord {
  /** Agent run id (`agent_runs.id`). */
  id: string;
  /** Queued job id (`agent_runs.job_id`). */
  jobId: string;
  /** Agent role; judge attempts are always `judge`. */
  role: 'judge';
  /** Adapter that ran. */
  adapter: AgentAdapterName;
  /** Vision model that ran. */
  model: string;
  /** Account name that ran; never a credential. */
  account: string;
  /** Station row id (`agent_runs.station_id`). */
  stationId: string;
  /** SHA-256 over the bundle the attempt read. */
  inputBundleSha256: string;
  /** Input tokens, or `null` when the adapter reports none. */
  tokensIn: number | null;
  /** Output tokens, or `null` when the adapter reports none. */
  tokensOut: number | null;
  /** Wall seconds the attempt took. */
  seconds: number;
  /** Attempt outcome, as `agent_runs.outcome` stores it. */
  outcome: 'no-change' | 'failed';
}

/**
 * Effects the judge step drives: the judge job queue, one sandboxed
 * judge attempt, the score recorder and the optional judge run record.
 * There is deliberately no station transition port, so the judge can
 * never move a station state itself.
 */
export interface StationJudgeStepPorts {
  /** Agent-pool queue the judge step enqueues attempts into. */
  queue: StationJudgeQueuePort;
  /** Sandboxed judge attempt runner (adapter over the judge bundle). */
  runJudgeAttempt: StationJudgeAttemptRunner;
  /** Records one `judge_scores` row (`JudgeScoreTable` in production). */
  scores: JudgeScoreRecorder;
  /** Records one `agent_runs` row for a judge attempt, when wired. */
  recordJudgeRun?: (record: StationJudgeRunRecord) => Promise<void>;
  /** Judge run id factory; `crypto.randomUUID` by default. */
  createId?: () => string;
}
