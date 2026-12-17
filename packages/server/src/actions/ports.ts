import type { NoteInput, ProjectPriority, ProjectRole, StationName } from '@cutwright/schema';
import type { DirectChange } from '../contracts/index.js';

import type {
  ActionActor,
  ActionAgentJobPayload,
  ActionAgentRunner,
  ActionAgentTarget,
  ActionContext,
  ActionRecord,
  ActionStreamEvent,
  ActionVersionRef,
} from './types.js';

/**
 * Ports and persistence of the action engine (P12.08): the `actions`
 * table, the domain side effects a handler applies, the `agent` pool
 * queue and the agent action runner. Production wires these over
 * `packages/db` and the P12.01 runner; tests use the in-memory store and
 * backend below so every path runs without a database.
 */

/** Persistence of `actions` rows (`plan/architecture.md` section 11). */
export interface ActionStorePort {
  /**
   * Inserts one new action row.
   *
   * @param record - New action record.
   */
  create(record: ActionRecord): Promise<void>;
  /**
   * Replaces one existing action row after a state or result change.
   *
   * @param record - Updated action record.
   */
  update(record: ActionRecord): Promise<void>;
  /**
   * Reads one action row by id.
   *
   * @param id - Action row id.
   * @returns The record, or undefined when missing.
   */
  get(id: string): Promise<ActionRecord | undefined>;
  /**
   * Reads the `agent` action row that queued one agent run, so a
   * confirmed plan step can resume its parent plan.
   *
   * @param runId - Agent run id stored in `actions.agent_run_id`.
   * @returns The parent agent action row, or undefined when none queued it.
   */
  findByAgentRunId(runId: string): Promise<ActionRecord | undefined>;
}

/**
 * In-memory `ActionStorePort` for tests and the in-process service. It
 * keeps immutable snapshots per write so a test can prove which states
 * were persisted and a failed handler never mutates a stored row behind
 * the engine's back.
 */
export class InMemoryActionStore implements ActionStorePort {
  /** Stored rows by id, latest snapshot. */
  readonly records = new Map<string, ActionRecord>();

  /**
   * Inserts one new row, refusing a duplicate id.
   *
   * @param record - New action record.
   */
  create(record: ActionRecord): Promise<void> {
    if (this.records.has(record.id)) {
      return Promise.reject(new Error(`Action record ${record.id} already exists.`));
    }
    this.records.set(record.id, { ...record });
    return Promise.resolve();
  }

  /**
   * Replaces one existing row.
   *
   * @param record - Updated action record.
   */
  update(record: ActionRecord): Promise<void> {
    this.records.set(record.id, { ...record });
    return Promise.resolve();
  }

  /**
   * Reads one stored row.
   *
   * @param id - Action row id.
   * @returns The snapshot, or undefined.
   */
  get(id: string): Promise<ActionRecord | undefined> {
    const record = this.records.get(id);
    return Promise.resolve(record === undefined ? undefined : { ...record });
  }

  /**
   * Reads the parent `agent` action row of one agent run.
   *
   * @param runId - Agent run id stored in `agentRunId`.
   * @returns The parent row, or undefined when no agent action queued it.
   */
  findByAgentRunId(runId: string): Promise<ActionRecord | undefined> {
    for (const record of this.records.values()) {
      if (record.mode === 'agent' && record.agentRunId === runId) {
        return Promise.resolve({ ...record });
      }
    }
    return Promise.resolve(undefined);
  }
}

/** The `agent` pool queue side of agent actions. */
export interface ActionAgentQueuePort {
  /**
   * Enqueues one action agent job.
   *
   * @param payload - Job payload with action input and allowed actions.
   * @param signal - Caller cancellation, when given.
   * @returns The queued `jobs` row id.
   */
  enqueueAgentJob(payload: ActionAgentJobPayload, signal?: AbortSignal): Promise<{ jobId: string }>;
}

/** One station lifecycle command a handler forwards to the backend. */
export interface StationCommandInput {
  /** Station row id. */
  stationId: string;
  /** Which person-facing station move to apply. */
  command: 'hold' | 'release' | 'approve' | 'request-changes' | 'redo' | 'assign';
  /** Assignee person id for `assign`. */
  assigneeId?: string;
  /** One-line reason for `redo` or `request-changes`. */
  reason?: string;
}

/** Optional format body fields shared by format create and version writes. */
export interface FormatBodyInput {
  /** Resolved preset object. */
  preset?: Record<string, unknown>;
  /** Playbook markdown text. */
  playbook?: string;
  /** Judge rubric text. */
  rubric?: string;
  /** Stations the format uses, in order. */
  stations?: readonly StationName[];
}

/** Input of a format version write. */
export interface ActionVersionWrite {
  /** Which versioned entity receives the row. */
  targetKind: 'edit' | 'format';
  /** Edit or format id. */
  targetId: string;
  /**
   * Explicit parent version id. Omitted means the target's current
   * version; null means the first version.
   */
  parentVersionId?: string | null;
  /** Author stored on the version row. */
  author: ActionActor;
  /** Human reason stored with the version. */
  reason: string;
  /** JSON-serializable version payload. */
  data: unknown;
}

/** Input of an issue event record written through an action. */
export interface ActionIssueEventInput {
  /** Report kind, for example `wrong` or `crash`. */
  kind: string;
  /** One or two sentences describing the problem. */
  text: string;
  /** Finding code, when one applies. */
  code?: string;
  /** Node kind, when one applies. */
  nodeKind?: string;
  /** Timeline frame, when one applies. */
  frame?: number;
  /** Edit the event belongs to, when any. */
  editId?: string;
  /** Open triage data; never a secret. */
  data?: Record<string, unknown>;
}

/** Input of a feedback event recorded through an action. */
export interface ActionFeedbackEventInput {
  /** Feedback kind (factory.md section 6). */
  kind: 'note' | 'direct-change' | 'redo' | 'approve';
  /** Edit the event belongs to, when any. */
  editId?: string;
  /** Format the event belongs to, when any. */
  formatId?: string;
  /** Station the event belongs to, when any. */
  station?: StationName;
  /** Inclusive-exclusive frame range, when the event points at one. */
  range?: { start: number; end: number };
  /** Feedback topic, when any. */
  topic?: string;
  /** Free text, when any. */
  text?: string;
}

/** Input of a proposal creation action. */
export interface ActionProposalInput {
  /** Format the proposal changes. */
  formatId: string;
  /** Proposal kind (factory.md section 6). */
  kind:
    'preset' | 'playbook' | 'golden' | 'skill' | 'judge-rubric' | 'block-request' | 'engine-issue';
  /** Short title shown to the owner. */
  title: string;
  /** Structured change or unified diff. */
  change: string | Record<string, unknown>;
  /** Feedback event ids carrying the evidence. */
  evidenceEventIds?: readonly string[];
}

/**
 * Domain side effects every action handler drives: projects, edits,
 * stations, formats and versions, uploads, jobs, issues, feedback and
 * proposals. The production implementation writes through
 * `packages/db`; the in-memory implementation in `in-memory.ts` backs
 * tests and proves the registry end to end.
 */
export interface ActionBackendPort {
  /** Applies one direct change to a station and re-plans it. */
  applyDirectChange(
    input: { stationId: string; change: DirectChange },
    context: ActionContext,
  ): Promise<{ versionId?: string }>;
  /** Creates a project and returns its row id. */
  createProject(
    input: { name: string; priority?: ProjectPriority },
    context: ActionContext,
  ): Promise<{ projectId: string; name: string; priority: ProjectPriority }>;
  /** Updates a project name and/or priority. */
  updateProject(
    input: { projectId: string; name?: string; priority?: ProjectPriority },
    context: ActionContext,
  ): Promise<{ projectId: string }>;
  /** Adds or updates one project member role. */
  addProjectMember(
    input: { projectId: string; userId: string; role: ProjectRole },
    context: ActionContext,
  ): Promise<{ projectId: string; userId: string; role: ProjectRole }>;
  /** Applies one station hold, release, approve, request, redo or assign. */
  applyStationCommand(
    input: StationCommandInput,
    context: ActionContext,
  ): Promise<{ stationId: string; command: StationCommandInput['command'] }>;
  /** Merges two adjacent caption chunks into one and returns the new chunk id. */
  mergeCaptions(
    input: { stationId: string; captions: readonly [string, string] },
    context: ActionContext,
  ): Promise<{ stationId: string; captionId: string }>;
  /** Splits one caption chunk at a frame and returns the two chunk ids. */
  splitCaption(
    input: { stationId: string; caption: string; frame: number },
    context: ActionContext,
  ): Promise<{ stationId: string; captionIds: readonly [string, string] }>;
  /** Adds one note to a station. */
  addNote(
    input: { stationId: string; note: NoteInput },
    context: ActionContext,
  ): Promise<{ noteId: string }>;
  /** Creates one edit from a format. */
  createEdit(
    input: { projectId: string; formatId: string; title: string; deadline?: string },
    context: ActionContext,
  ): Promise<{ editId: string }>;
  /** Moves one edit before another (or to the end when null/omitted). */
  moveEdit(
    input: { editId: string; beforeEditId?: string | null },
    context: ActionContext,
  ): Promise<{ editId: string; order: number }>;
  /** Deletes one edit (destructive; reached only after confirmation). */
  deleteEdit(
    input: { editId: string },
    context: ActionContext,
  ): Promise<{ editId: string; deleted: true }>;
  /** Saves the script of an edit as a new edit version. */
  saveScript(
    input: { editId: string; content: string },
    context: ActionContext,
  ): Promise<{ editId: string; versionId: string; version: ActionVersionRef }>;
  /** Creates one format row with no version yet. */
  createFormat(
    input: {
      creatorId: string;
      kind: 'reel' | 'story' | 'youtube';
      preset?: Record<string, unknown>;
      playbook?: string;
      rubric?: string;
      stations?: readonly StationName[];
    },
    context: ActionContext,
  ): Promise<{ formatId: string }>;
  /** Writes one version row and makes it the target's current version. */
  writeVersion(input: ActionVersionWrite, context: ActionContext): Promise<ActionVersionRef>;
  /** Reads the current version body of one format, or null when it has none. */
  readFormatBody(formatId: string): Promise<FormatBodyInput | null>;
  /** Undoes one version by writing a new version equal to its parent. */
  undoVersion(
    input: { versionId: string },
    context: ActionContext,
  ): Promise<{
    versionId: string;
    undone: boolean;
    currentVersionId: string | null;
    newVersion?: ActionVersionRef;
  }>;
  /** Registers a completed upload for an edit. */
  registerUpload(
    input: { editId: string; fileName?: string; bytesExpected?: number },
    context: ActionContext,
  ): Promise<{ uploadId: string }>;
  /** Cancels one queued or running job. */
  cancelJob(
    input: { jobId: string; reason?: string },
    context: ActionContext,
  ): Promise<{ jobId: string; cancelled: true }>;
  /** Records one issue event. */
  recordIssueEvent(
    input: ActionIssueEventInput,
    context: ActionContext,
  ): Promise<{ eventId: string }>;
  /** Sets an issue verdict. */
  setIssueVerdict(
    input: {
      issueId: string;
      verdict: 'fix' | 'wontfix' | 'duplicate' | 'needs-info';
      note?: string;
    },
    context: ActionContext,
  ): Promise<{ issueId: string; verdict: string }>;
  /** Records one feedback event. */
  recordFeedbackEvent(
    input: ActionFeedbackEventInput,
    context: ActionContext,
  ): Promise<{ eventId: string }>;
  /** Creates one proposal on a format. */
  createProposal(
    input: ActionProposalInput,
    context: ActionContext,
  ): Promise<{ proposalId: string }>;
  /** Decides one proposal (person only through the registry gate). */
  decideProposal(
    input: {
      proposalId: string;
      decision: 'approved' | 'rejected' | 'changes';
      note?: string;
    },
    context: ActionContext,
  ): Promise<{ proposalId: string; decision: string }>;
}

/** Everything the action engine needs from its caller: store, effects and runner. */
export interface ActionServicePorts {
  /** `actions` row persistence. */
  store: ActionStorePort;
  /** Domain effects direct handlers apply. */
  backend: ActionBackendPort;
  /** Agent pool queue; required when dispatching an agent action. */
  queue?: ActionAgentQueuePort;
  /** Agent action runner; required when running a queued agent action. */
  runAgentAction?: ActionAgentRunner;
  /**
   * Resolves the ladder target and sandbox for one agent action. The
   * engine never invents a model, account, role or sandbox; the server
   * composition root reads the P12.04 ladder and creates the sandbox.
   */
  resolveAgentTarget?: (input: {
    action: string;
    actor: ActionActor;
    projectId?: string;
    editId?: string;
  }) => Promise<ActionAgentTarget> | ActionAgentTarget;
  /** Streams action progress and state changes to the server event stream. */
  onEvent?: (event: ActionStreamEvent) => void;
  /** Id factory; `crypto.randomUUID` by default. */
  createId?: () => string;
  /** Clock returning ISO 8601; the current time by default. */
  now?: () => string;
}
