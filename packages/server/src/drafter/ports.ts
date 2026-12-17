import type { AgentAdapterName, Finding, FrameRange, IssueEventInput } from '@cutwright/core';
import type { Actor, Note, StationEventKind, StationName, StationState } from '@cutwright/schema';

import type {
  StationBundleContents,
  StationBundleExampleInput,
  StationBundleStillInput,
} from '../agents/bundle.js';

/**
 * Ports and value types of the station agent loop (P12.05;
 * `plan/factory.md` section 3.2 and `plan/architecture.md` section 14):
 * what the loop needs from outside itself — the agent job queue, one
 * sandboxed agent attempt, the station store, the draft renderer and
 * the lint/check/QA and judge checks.
 *
 * Every effect is a caller port, in the same shape P12.01 (job queue)
 * and P12.03 (output check) used: the sandboxed run itself lives in
 * `@cutwright/agents` (sandbox, adapters, output check), the database
 * writes live in the server over `packages/db`, and the render and
 * check work lives in the worker pools. The server package does not
 * depend on `@cutwright/agents` yet, so the verdict, run and payload
 * shapes below mirror its contract types on purpose and stay
 * assignable to them; the composition root that wires a real run maps
 * one to the other without changing this loop. Every port takes the
 * pass's optional `AbortSignal` as its last parameter, so cancelling
 * a pass reaches work already queued, running, rendering or checking
 * instead of only being noticed when the pass next looks.
 */

/**
 * The render profile of one station's draft (`factory.md` section 3):
 * stations 2 to 6 render proxy drafts, station 7 (`final`) renders at
 * full resolution, and station 1 (`script`) renders nothing — its
 * draft is the script and read sheet, not a video.
 */
export type StationRenderProfile = 'draft' | 'final';

/**
 * The render profile a station's draft uses, or `undefined` for the
 * script station, which has no video draft.
 *
 * @param station - Station being drafted.
 * @returns `final` for the final station, `draft` for stations 2 to 6,
 *   and `undefined` for the script station.
 */
export function renderProfileForStation(station: StationName): StationRenderProfile | undefined {
  if (station === 'final') {
    return 'final';
  }
  if (station === 'script') {
    return undefined;
  }
  return 'draft';
}

/**
 * The stations the judge scores (F-131; filled by P13.02): look,
 * captions, graphics-sound and final. Until then {@link judgeAppliesTo}
 * is the hook's whole behaviour: the loop calls the judge port only
 * for these stations, and a missing judge port passes.
 */
export const JUDGE_STATIONS = ['look', 'captions', 'graphics-sound', 'final'] as const;

/**
 * Whether the judge hook runs for one station (see
 * {@link JUDGE_STATIONS}).
 *
 * @param station - Station that was just rendered and checked.
 * @returns Whether a judge port, when present, is called for it.
 */
export function judgeAppliesTo(station: StationName): boolean {
  return (JUDGE_STATIONS as readonly string[]).includes(station);
}

/**
 * The ladder step one agent attempt runs on, resolved by the caller
 * from the role ladder (P12.04 owns ladder selection and exhaustion;
 * this loop only refuses an empty step before queueing anything).
 */
export interface StationAgentTarget {
  /** Built-in adapter name, for example `fake` in tests. */
  adapter: AgentAdapterName;
  /** Model id the adapter passes to its CLI. */
  model: string;
  /**
   * Account name; never a credential. Optional, as on
   * `LadderStep` in `@cutwright/agents`: omitted (or blank) means the
   * CLI's single signed-in account, and the loop queues the job and
   * writes the run with an empty account in that case.
   */
  account?: string;
  /** Hard time limit in seconds for the attempt. */
  maxSeconds: number;
}

/**
 * Why one agent attempt runs: the first attempt of a fresh draft, a
 * person's requested revision, a redo, or an automatic fix round after
 * a failed check (`factory.md` section 3.2).
 */
export type StationAgentPurpose = 'draft' | 'revision' | 'redo' | 'auto-fix';

/**
 * One queued station agent job, as the loop enqueues it into the
 * `agent` pool: the run identity it will complete as, and the ladder
 * step it runs on. The runner claims it later; queueing and running
 * stay separate effects behind their own ports.
 */
export interface StationAgentJobPayload {
  /** Pool the job queues in; always the agent pool. */
  pool: 'agent';
  /** Job kind the scheduler routes by. */
  kind: 'station-agent';
  /** Agent run id the attempt completes as (`agent_runs.id`). */
  runId: string;
  /** Edit the station belongs to. */
  editId: string;
  /** Station row id. */
  stationId: string;
  /** Station name, for the scoped MCP server and the bundle. */
  station: StationName;
  /** Why this attempt runs. */
  purpose: StationAgentPurpose;
  /** Attempt number within this drafting pass, from 1. */
  attemptNumber: number;
  /** Adapter name from the ladder step. */
  adapter: AgentAdapterName;
  /** Model id from the ladder step. */
  model: string;
  /** Account name from the ladder step; never a credential. */
  account: string;
}

/**
 * The agent-pool queue side of the loop. The server implements it over
 * the `jobs` table; tests record the payloads.
 */
export interface StationAgentQueuePort {
  /**
   * Queues one agent job and returns its `jobs` row id.
   *
   * @param payload - The job to queue.
   * @param signal - Caller cancellation, when given.
   * @returns The queued job id, echoed into `agent_runs.job_id`.
   */
  enqueueAgentJob(
    payload: StationAgentJobPayload,
    signal?: AbortSignal,
  ): Promise<{ jobId: string }>;
}

/**
 * The output-check verdict of one attempt, mirroring
 * `AgentOutputVerdict` in `@cutwright/agents` (P12.03): an accepted
 * result stores a new edit version, a lint failure stores nothing so
 * its findings can go back to the agent, a rejection changed files
 * outside the station, and an agent failure produced no draft. The
 * loop, not the runner, records a rejected verdict's issue event
 * through the store port, so wiring must not also record it through
 * the output check's own callback or the event would be stored twice.
 */
export type StationAgentOutputVerdict =
  | {
      status: 'accepted';
      /** Changed sandbox-relative files, sorted. */
      changedFiles: string[];
      /** Stored version id; absent when nothing changed. */
      versionId?: string;
      /** Lint findings; warnings may ride along on an accepted result. */
      lintFindings: Finding[];
    }
  | {
      status: 'rejected';
      /** The `CR-E9301` finding naming the offending files. */
      finding: Finding;
      /** The issue event the loop records through the store port (kind `wrong`). */
      issueEvent: IssueEventInput;
      /** Files outside the station list, sorted. */
      offendingFiles: string[];
    }
  | {
      status: 'lint-failed';
      /** Error findings from lint or spec parsing; nothing was stored. */
      findings: Finding[];
    }
  | {
      status: 'agent-failed';
      /** The agent's own failure summary. */
      summary: string;
    };

/**
 * One sandboxed attempt request: the queued job and run, the edit and
 * station, the bundle built for this attempt (findings of the last
 * failed round included), the ladder step, and the parent version the
 * sandbox materializes from.
 */
export interface StationAgentAttemptRequest {
  /** Queued job id from the queue port. */
  jobId: string;
  /** Agent run id this attempt completes as. */
  runId: string;
  /** Edit being drafted. */
  editId: string;
  /** Station row id. */
  stationId: string;
  /** Station being drafted or revised. */
  station: StationName;
  /** Why this attempt runs. */
  purpose: StationAgentPurpose;
  /** Attempt number within this drafting pass, from 1. */
  attemptNumber: number;
  /**
   * Latest stored edit version; the sandbox copies this version's text
   * files, so a fix round sees the draft it must fix.
   */
  parentVersionId: string | null;
  /** Source edit folder the wiring materializes the sandbox from. */
  sourceEditDir: string;
  /** Bundle parts for this attempt, built by the loop. */
  bundle: StationBundleContents;
  /** Ladder step the attempt runs on. */
  agent: StationAgentTarget;
  /** Redo reason or revision summary, when the attempt has one. */
  reason?: string;
  /** Caller cancellation, forwarded to the sandboxed run. */
  signal?: AbortSignal;
}

/**
 * What one sandboxed attempt came back with: the run facts the
 * `agent_runs` row records plus the output-check verdict. The
 * sandbox, adapter run and output check are the wiring's job (the
 * `agent` pool runner over `@cutwright/agents`); this loop only decides
 * what happens next.
 */
export interface StationAgentAttemptOutcome {
  /** The agent's final message, short. */
  summary: string;
  /** Wall seconds the attempt took, for `agent_runs.seconds`. */
  seconds: number;
  /** Input tokens the adapter reported, when it reports them. */
  tokensIn?: number;
  /** Output tokens the adapter reported, when it reports them. */
  tokensOut?: number;
  /** SHA-256 over every bundle file (`agent_runs.input_bundle_sha256`). */
  inputBundleSha256: string;
  /** Issue reports the agent made while it worked. */
  reportEvents: IssueEventInput[];
  /** Output-check verdict for the attempt. */
  verdict: StationAgentOutputVerdict;
}

/**
 * Runs one queued, sandboxed agent attempt end to end.
 *
 * @param request - The queued attempt to run.
 * @param signal - Caller cancellation, when given.
 * @returns The attempt outcome described above.
 */
export type StationAgentAttemptRunner = (
  request: StationAgentAttemptRequest,
  signal?: AbortSignal,
) => Promise<StationAgentAttemptOutcome>;

/**
 * One station state change the loop records through the store port:
 * the `station_events` row plus the station's new draft version and
 * round count. The store applies both together, so the row in the
 * database and the station state can never disagree.
 */
export interface StationTransitionRecord {
  /** Station row id. */
  stationId: string;
  /** State before the event. */
  fromState: StationState;
  /** State after the event, from `STATION_TRANSITIONS`. */
  toState: StationState;
  /** The event that moved the station. */
  event: StationEventKind;
  /** Who moved it: `server`, `agent:<run id>` or `user:<id>`. */
  actor: Actor;
  /** One line: why the station moved. */
  reason: string;
  /** Changed ranges; the loop never moves ranges, so always `null`. */
  changedRanges: FrameRange[] | null;
  /** When the move happened, ISO 8601. */
  at: string;
  /** Draft version the station shows after this move. */
  draftVersionId: string | null;
  /** Revision rounds so far (failed checks and requested revisions). */
  rounds: number;
}

/**
 * One `agent_runs` row the loop writes for every attempt, accepted or
 * not: which job and ladder step ran, the bundle it read, the version
 * it stored (if any), its token and time counts, and its outcome. The
 * table has no columns for the agent's final summary or its issue
 * reports, so the record carries neither: the loop records each issue
 * report through the store port as an issue event, and the summary
 * rides on the pass outcome and the transition reasons instead of
 * being silently dropped.
 */
export interface StationAgentRunRecord {
  /** Agent run id (`agent_runs.id`). */
  id: string;
  /** Queued job id (`agent_runs.job_id`). */
  jobId: string;
  /** Agent role; station attempts are always `station`. */
  role: 'station';
  /** Adapter that ran, as `agent_runs.adapter` stores it. */
  adapter: AgentAdapterName;
  /** Model that ran. */
  model: string;
  /** Account name that ran; never a credential. */
  account: string;
  /** Station row id (`agent_runs.station_id`). */
  stationId: string;
  /** SHA-256 over the bundle the attempt read. */
  inputBundleSha256: string;
  /** Stored output version, or `null` when none was stored. */
  outputVersionId: string | null;
  /** Input tokens, or `null` when the adapter reports none. */
  tokensIn: number | null;
  /** Output tokens, or `null` when the adapter reports none. */
  tokensOut: number | null;
  /** Wall seconds the attempt took. */
  seconds: number;
  /** Attempt outcome, as `agent_runs.outcome` stores it. */
  outcome: 'changed' | 'no-change' | 'failed';
}

/**
 * The station store side of the loop. The server implements it over
 * `packages/db` (station transitions, `agent_runs` writes and issue
 * events); tests record all three.
 */
export interface StationStorePort {
  /**
   * Applies one station transition: appends its `station_events` row
   * and sets the station's state, draft version and rounds together.
   *
   * @param transition - The transition to apply.
   * @param signal - Caller cancellation, when given.
   */
  applyStationTransition(transition: StationTransitionRecord, signal?: AbortSignal): Promise<void>;
  /**
   * Writes one `agent_runs` row for a finished attempt.
   *
   * @param record - The finished attempt's run record.
   * @param signal - Caller cancellation, when given.
   */
  recordAgentRun(record: StationAgentRunRecord, signal?: AbortSignal): Promise<void>;
  /**
   * Records one issue event the loop owns: the `CR-E9301` event of a
   * rejected output check, and each issue report an agent made while
   * it worked. The loop calls this for the rejection before returning
   * the rejected outcome, because the verdict is the only place the
   * event exists and dropping it would lose the rejection record.
   *
   * @param event - The issue event to record.
   * @param signal - Caller cancellation, when given.
   */
  recordIssueEvent(event: IssueEventInput, signal?: AbortSignal): Promise<void>;
}

/**
 * One draft render request: the stored version to render with the
 * station's profile. The render pool owns profile sizes (draft proxy
 * versus final); the loop only names the profile.
 */
export interface StationRenderInput {
  /** Edit the draft belongs to. */
  editId: string;
  /** Station row id. */
  stationId: string;
  /** Station being rendered. */
  station: StationName;
  /** Stored version to render. */
  versionId: string;
  /** Profile from {@link renderProfileForStation}. */
  profile: StationRenderProfile;
}

/**
 * What one draft render produced.
 */
export interface StationRenderResult {
  /** Asset key to SHA-256 of the rendered draft, when computed. */
  outputHashes?: Readonly<Record<string, string>>;
}

/**
 * The render side of the loop: renders one stored draft version with
 * its station profile (the `render` or `heavy` pool, by profile).
 */
export interface StationRenderPort {
  /**
   * Renders one draft version.
   *
   * @param input - Version and profile to render.
   * @param signal - Caller cancellation, when given.
   * @returns The rendered draft's output hashes, when computed.
   */
  renderDraft(input: StationRenderInput, signal?: AbortSignal): Promise<StationRenderResult>;
}

/**
 * One lint/check/QA request for a rendered draft, in the order the
 * loop runs them: lint of the spec, `cutwright check`, then QA (export
 * and cue QA at the final station). Error findings fail the round;
 * warnings ride along to the approver.
 */
export interface StationChecksInput {
  /** Edit the draft belongs to. */
  editId: string;
  /** Station row id. */
  stationId: string;
  /** Station being checked. */
  station: StationName;
  /** Stored version that was rendered. */
  versionId: string;
  /** Profile the draft rendered with; absent for the script station. */
  profile?: StationRenderProfile;
}

/**
 * Runs lint, check and QA over one rendered draft.
 *
 * @param input - The rendered draft to check.
 * @param signal - Caller cancellation, when given.
 * @returns Every finding, errors and warnings together.
 */
export type StationChecksRunner = (
  input: StationChecksInput,
  signal?: AbortSignal,
) => Promise<Finding[]>;

/**
 * One judge request for a rendered, checked draft (P13.02 fills the
 * hook P12.05 left): the draft identity plus everything the vision
 * judge reads, the format id needed for agreement per format, and the
 * judge-role ladder step it runs on.
 */
export interface StationJudgeInput {
  /** Edit the draft belongs to. */
  editId: string;
  /** Station row id. */
  stationId: string;
  /** Station being judged. */
  station: StationName;
  /** Stored version that was rendered and checked. */
  versionId: string;
  /** Format id of the edit, for agreement per format. */
  formatId?: string | undefined;
  /** Full format playbook text; the judge reads the playbook rubric. */
  playbookText: string;
  /** Format judge rubric text. */
  rubricText: string;
  /** Explicit rubric version; derived from playbook and rubric when absent. */
  rubricVersion?: string | undefined;
  /** Station notes; ranges and frame anchors are shown to the judge. */
  notes: readonly Note[];
  /** Draft stills at cuts, note ranges and anchors. */
  stills: readonly StationBundleStillInput[];
  /** QA findings of the checked draft. */
  qaFindings: readonly Finding[];
  /** Source edit folder the judge sandbox is materialized from. */
  sourceEditDir: string;
  /** Resolved judge-role ladder step; the concrete judge step runs on it. */
  judgeAgent?: StationAgentTarget | undefined;
}

/**
 * Scores one draft with the judge and returns its problem findings.
 * Error findings fail the round like any other check failure. The
 * concrete P13.02 step built by `createStationJudgeRunner` runs the
 * judge role on its ladder, validates the output, stores its
 * `judge_scores` row and never changes a station state itself.
 *
 * @param input - The checked draft to judge.
 * @param signal - Caller cancellation, when given.
 * @returns The judge's problem findings, empty for a clean draft.
 */
export type StationJudgeRunner = (
  input: StationJudgeInput,
  signal?: AbortSignal,
) => Promise<Finding[]>;

/**
 * Everything outside the station agent loop that one pass needs. The
 * server composition root wires the real queue, runner, store, render
 * pool and checks; tests wire scripted fakes.
 */
export interface StationDrafterPorts {
  /** Agent-pool queue the loop enqueues attempts into. */
  queue: StationAgentQueuePort;
  /** Sandboxed attempt runner (adapter plus output check). */
  runAgentAttempt: StationAgentAttemptRunner;
  /** Station transitions, `agent_runs` writes and issue events. */
  store: StationStorePort;
  /** Draft renderer for the station profiles. */
  render: StationRenderPort;
  /** Lint, check and QA over one rendered draft. */
  runChecks: StationChecksRunner;
  /** Judge hook; called only for {@link JUDGE_STATIONS} when present. */
  judge?: StationJudgeRunner;
  /** Agent run id factory; `crypto.randomUUID` by default. */
  createId?: () => string;
  /** Clock for transition times; the current time by default. */
  now?: () => string;
}

/**
 * Everything one drafting pass needs from the caller: the station row
 * as stored, the edit's latest version, the bundle inputs (skill,
 * playbook, preset, examples, stills, transcript, open notes) and the
 * resolved ladder step. The loop builds each attempt's bundle from
 * these parts plus the findings of the last failed round.
 */
export interface StationDraftInput {
  /** Station row id. */
  stationId: string;
  /** Edit the station belongs to. */
  editId: string;
  /** Station name. */
  station: StationName;
  /**
   * Stored state the pass must start from. A resumed pass passes
   * `drafting`, `revising`, `rendering` or `checking` (see
   * {@link StationDraftOutcome}).
   */
  state: StationState;
  /** Revision rounds already recorded on the station. */
  rounds: number;
  /** Source edit folder the wiring materializes sandboxes from. */
  sourceEditDir: string;
  /** Latest stored edit version; new versions parent on it. */
  parentVersionId: string | null;
  /** Version the station currently shows as its draft, if any. */
  draftVersionId: string | null;
  /** Station skill text (read through the manifest by the caller). */
  skillText: string;
  /** Full format playbook text; the section is picked per bundle. */
  playbookText: string;
  /** Resolved format preset as a plain object. */
  preset: Record<string, unknown>;
  /** Worked examples for the bundle; sorted by name into it. */
  examples?: readonly StationBundleExampleInput[];
  /**
   * Candidate stills at cuts, note ranges and anchors; only those at
   * open note ranges enter the station bundle, while the judge reads all.
   */
  stills?: readonly StationBundleStillInput[];
  /** Transcript text, when the edit has one. */
  transcriptText?: string;
  /** Station notes; only the open ones enter each bundle. */
  notes?: readonly Note[];
  /** Format id the edit belongs to, for judge agreement per format. */
  formatId?: string;
  /** Format judge rubric text; the judge reads it with the playbook. */
  rubricText?: string;
  /** Rubric version id stored on `judge_scores`; derived when absent. */
  rubricVersion?: string;
  /** Resolved judge-role ladder step the judge hook runs on. */
  judgeAgent?: StationAgentTarget;
  /** Ladder step the attempts run on. */
  agent: StationAgentTarget;
  /** Person whose decision started the pass (redo, revision). */
  actor?: Actor;
}

/**
 * Fields every drafting-pass outcome carries back to the caller: which
 * station it was, the state it ended in, every run and job it spent,
 * and the round count it recorded.
 */
export interface StationDraftOutcomeBase {
  /** Station row id. */
  stationId: string;
  /** Station name. */
  station: StationName;
  /** State the station ended this pass in. */
  state: StationState;
  /** Agent run ids written, in attempt order. */
  agentRunIds: string[];
  /** Queued job ids spent, in attempt order. */
  jobIds: string[];
  /** Revision rounds recorded so far on the station. */
  rounds: number;
}

/**
 * What one drafting pass ended as. `awaiting-approval` is the only
 * success: the draft (with its findings marked when
 * `showWithFindings` is set) waits for a person, who alone approves
 * (C13). `agent-failed` and `rejected` stop the pass in `drafting`,
 * `revising`, `rendering` or `checking`; the same entry point resumes
 * it from there (skipping the already-recorded entry event, and for
 * `rendering`/`checking` re-running only that stage) once the failure
 * is dealt with.
 */
export type StationDraftOutcome =
  | (StationDraftOutcomeBase & {
      status: 'awaiting-approval';
      /** Version the station now shows as its draft. */
      versionId: string;
      /** Findings of the last round, shown marked on the draft. */
      findings: Finding[];
      /** Whether fix rounds ran out and the draft shows failing findings. */
      showWithFindings: boolean;
      /** Rendered draft output hashes of the last round, when computed. */
      outputHashes?: Readonly<Record<string, string>>;
    })
  | (StationDraftOutcomeBase & { status: 'agent-failed'; summary: string })
  | (StationDraftOutcomeBase & {
      status: 'rejected';
      /** The `CR-E9301` output-check finding. */
      finding: Finding;
      /** The `CR-E9301` issue event, already recorded through the store port. */
      issueEvent: IssueEventInput;
      /** Files outside the station list, sorted. */
      offendingFiles: string[];
    });

/**
 * Input for {@link redoStation}: a drafting pass input plus the
 * person's one-line redo reason, recorded on the station event and
 * handed to the agent with the fresh draft.
 */
export interface StationRedoInput extends StationDraftInput {
  /** Why the draft is thrown away, one line. */
  reason: string;
}
