import type { NoteInput, ProjectPriority, ProjectRole } from '@cutroom/schema';
import type { DirectChange } from '../contracts/index.js';

import { ACTION_EXECUTION_CODE } from './codes.js';
import type {
  ActionBackendPort,
  ActionFeedbackEventInput,
  ActionIssueEventInput,
  ActionVersionWrite,
  FormatBodyInput,
  StationCommandInput,
} from './ports.js';
import type { ActionActor, ActionContext, ActionVersionRef } from './types.js';
import { actionError } from './validation.js';

/**
 * Builds the refusal a refused undo throws: CR-E9356 names the state
 * problem so the API, CLI and MCP all report one registered code.
 *
 * @param message - One sentence naming why the undo is refused.
 * @param hint - The exact fix.
 * @param data - Structured ids for the envelope.
 * @returns The error to throw.
 */
function undoRefusal(
  message: string,
  hint: string,
  data: Record<string, unknown>,
): ReturnType<typeof actionError> {
  return actionError(ACTION_EXECUTION_CODE, message, hint, data);
}

/**
 * In-memory action backend (P12.08): applies the same domain effects the
 * server will wire over `packages/db`, keeping every row in maps and
 * arrays so registry, agent-action and undo tests run end to end without
 * Postgres. It is the reference for what a production backend must do:
 * version writes carry an author and reason, and undo restores the parent
 * version pointer.
 */

/** One stored version row for an edit or format. */
export interface InMemoryVersion {
  /** Version id. */
  id: string;
  /** Edit or format. */
  targetKind: 'edit' | 'format';
  /** Target row id. */
  targetId: string;
  /** Parent version id, or null for the first version. */
  parentVersionId: string | null;
  /** Author actor string. */
  author: ActionActor;
  /** Reason the version was written. */
  reason: string;
  /** Version payload. */
  data: unknown;
  /** ISO time when undone, or null while current. */
  undoneAt: string | null;
}

/** One project row held in memory. */
export interface InMemoryProject {
  /** Project id. */
  id: string;
  /** Project name. */
  name: string;
  /** Scheduling priority. */
  priority: ProjectPriority;
}

/** One edit row held in memory. */
export interface InMemoryEdit {
  /** Edit id. */
  id: string;
  /** Owning project id. */
  projectId: string;
  /** Format id the edit uses. */
  formatId: string;
  /** Edit title. */
  title: string;
  /** Deadline ISO time, when set. */
  deadline?: string;
  /** Sort order among edits. */
  order: number;
  /** Latest version id, or null. */
  latestVersionId: string | null;
  /** Saved script content, when any. */
  script?: string;
}

/** One format row held in memory. */
export interface InMemoryFormat {
  /** Format id. */
  id: string;
  /** Creator id. */
  creatorId: string;
  /** Format kind. */
  kind: 'reel' | 'story' | 'youtube';
  /** Current version id, or null. */
  currentVersionId: string | null;
}

/** One station row held in memory. */
export interface InMemoryStation {
  /** Station id. */
  id: string;
  /** Last applied person command state label. */
  state: string;
  /** Assigned person id, when set. */
  assigneeId?: string;
}

/** All in-memory rows a test or the in-process service can inspect. */
export interface InMemoryActionState {
  /** Projects by id. */
  projects: Map<string, InMemoryProject>;
  /** Edits by id. */
  edits: Map<string, InMemoryEdit>;
  /** Formats by id. */
  formats: Map<string, InMemoryFormat>;
  /** Stations by id. */
  stations: Map<string, InMemoryStation>;
  /** Versions by id. */
  versions: Map<string, InMemoryVersion>;
  /** Project members recorded by action. */
  members: { projectId: string; userId: string; role: ProjectRole }[];
  /** Direct station changes in call order. */
  directChanges: { stationId: string; change: DirectChange; actor: ActionActor }[];
  /** Caption merges in call order. */
  captionMerges: { stationId: string; captions: readonly [string, string]; actor: ActionActor }[];
  /** Caption splits in call order. */
  captionSplits: { stationId: string; caption: string; frame: number; actor: ActionActor }[];
  /** Notes in call order. */
  notes: { id: string; stationId: string; note: NoteInput; actor: ActionActor }[];
  /** Station lifecycle commands in call order. */
  stationCommands: StationCommandInput[];
  /** Registered uploads in call order. */
  uploads: { id: string; editId: string; fileName?: string; bytesExpected?: number }[];
  /** Cancelled job ids in call order. */
  cancelledJobs: string[];
  /** Issue events in call order. */
  issueEvents: ActionIssueEventInput[];
  /** Issue verdicts in call order. */
  issueVerdicts: { issueId: string; verdict: string; note?: string }[];
  /** Feedback events in call order. */
  feedbackEvents: ActionFeedbackEventInput[];
  /** Proposals in call order. */
  proposals: { id: string; formatId: string; kind: string; title: string }[];
  /** Proposal decisions in call order. */
  proposalDecisions: { proposalId: string; decision: string; note?: string }[];
}

/**
 * Creates an empty in-memory action backend.
 *
 * @returns The backend port and the inspectable state it mutates.
 */
export function createInMemoryActionBackend(): {
  backend: ActionBackendPort;
  state: InMemoryActionState;
} {
  const state: InMemoryActionState = {
    projects: new Map(),
    edits: new Map(),
    formats: new Map(),
    stations: new Map(),
    versions: new Map(),
    members: [],
    directChanges: [],
    captionMerges: [],
    captionSplits: [],
    notes: [],
    stationCommands: [],
    uploads: [],
    cancelledJobs: [],
    issueEvents: [],
    issueVerdicts: [],
    feedbackEvents: [],
    proposals: [],
    proposalDecisions: [],
  };
  let editOrder = 0;

  /**
   * Reads the current version pointer for one versioned target.
   *
   * @param targetKind - Edit or format.
   * @param targetId - Target row id.
   * @returns Current version id or null.
   */
  function currentVersionOf(targetKind: 'edit' | 'format', targetId: string): string | null {
    if (targetKind === 'format') {
      return state.formats.get(targetId)?.currentVersionId ?? null;
    }
    return state.edits.get(targetId)?.latestVersionId ?? null;
  }

  /**
   * Writes one version row and updates the target's current pointer,
   * creating a placeholder target row for an edit or format that was not
   * seeded so agent action tests can write versions directly.
   *
   * @param input - Version write description.
   * @param context - Action context supplies the new id and clock.
   * @returns The written version reference.
   */
  function writeVersion(
    input: ActionVersionWrite,
    context: ActionContext,
  ): Promise<ActionVersionRef> {
    const parentVersionId =
      input.parentVersionId === undefined
        ? currentVersionOf(input.targetKind, input.targetId)
        : input.parentVersionId;
    if (input.targetKind === 'format' && !state.formats.has(input.targetId)) {
      state.formats.set(input.targetId, {
        id: input.targetId,
        creatorId: '',
        kind: 'reel',
        currentVersionId: null,
      });
    }
    if (input.targetKind === 'edit' && !state.edits.has(input.targetId)) {
      editOrder += 1;
      state.edits.set(input.targetId, {
        id: input.targetId,
        projectId: '',
        formatId: '',
        title: '',
        order: editOrder,
        latestVersionId: null,
      });
    }
    const versionId = context.createId();
    const version: InMemoryVersion = {
      id: versionId,
      targetKind: input.targetKind,
      targetId: input.targetId,
      parentVersionId,
      author: input.author,
      reason: input.reason,
      data: input.data,
      undoneAt: null,
    };
    state.versions.set(versionId, version);
    if (input.targetKind === 'format') {
      const format = state.formats.get(input.targetId);
      if (format !== undefined) {
        format.currentVersionId = versionId;
      }
    } else {
      const edit = state.edits.get(input.targetId);
      if (edit !== undefined) {
        edit.latestVersionId = versionId;
      }
    }
    return Promise.resolve({
      versionId,
      targetKind: input.targetKind,
      targetId: input.targetId,
      parentVersionId,
      author: input.author,
      reason: input.reason,
      undoable: true,
    });
  }

  const backend: ActionBackendPort = {
    applyDirectChange(input, context) {
      state.directChanges.push({
        stationId: input.stationId,
        change: input.change,
        actor: context.actor,
      });
      return Promise.resolve({});
    },
    createProject(input, context) {
      const projectId = context.createId();
      const priority = input.priority ?? 'normal';
      state.projects.set(projectId, { id: projectId, name: input.name, priority });
      return Promise.resolve({ projectId, name: input.name, priority });
    },
    updateProject(input) {
      const existing = state.projects.get(input.projectId);
      const updated: InMemoryProject = {
        id: input.projectId,
        name: input.name ?? existing?.name ?? '',
        priority: input.priority ?? existing?.priority ?? 'normal',
      };
      state.projects.set(input.projectId, updated);
      return Promise.resolve({ projectId: input.projectId });
    },
    addProjectMember(input) {
      state.members.push({
        projectId: input.projectId,
        userId: input.userId,
        role: input.role,
      });
      return Promise.resolve({
        projectId: input.projectId,
        userId: input.userId,
        role: input.role,
      });
    },
    applyStationCommand(input) {
      state.stationCommands.push(input);
      const existing = state.stations.get(input.stationId);
      const station: InMemoryStation = {
        id: input.stationId,
        state: input.command,
        ...(input.assigneeId !== undefined
          ? { assigneeId: input.assigneeId }
          : existing?.assigneeId === undefined
            ? {}
            : { assigneeId: existing.assigneeId }),
      };
      state.stations.set(input.stationId, station);
      return Promise.resolve({ stationId: input.stationId, command: input.command });
    },
    mergeCaptions(input, context) {
      state.captionMerges.push({
        stationId: input.stationId,
        captions: input.captions,
        actor: context.actor,
      });
      return Promise.resolve({
        stationId: input.stationId,
        captionId: `${input.captions[0]}+${input.captions[1]}`,
      });
    },
    splitCaption(input, context) {
      state.captionSplits.push({
        stationId: input.stationId,
        caption: input.caption,
        frame: input.frame,
        actor: context.actor,
      });
      return Promise.resolve({
        stationId: input.stationId,
        captionIds: [
          `${input.caption}@${String(input.frame)}a`,
          `${input.caption}@${String(input.frame)}b`,
        ] as const,
      });
    },
    addNote(input, context) {
      const noteId = context.createId();
      state.notes.push({
        id: noteId,
        stationId: input.stationId,
        note: input.note,
        actor: context.actor,
      });
      return Promise.resolve({ noteId });
    },
    createEdit(input, context) {
      const editId = context.createId();
      editOrder += 1;
      state.edits.set(editId, {
        id: editId,
        projectId: input.projectId,
        formatId: input.formatId,
        title: input.title,
        ...(input.deadline === undefined ? {} : { deadline: input.deadline }),
        order: editOrder,
        latestVersionId: null,
      });
      return Promise.resolve({ editId });
    },
    moveEdit(input) {
      const edit = state.edits.get(input.editId);
      if (edit === undefined) {
        return Promise.resolve({ editId: input.editId, order: 0 });
      }
      // Recompute the owning project's order from scratch: duplicated
      // orders (from earlier moves or seeded rows) become contiguous and
      // unique, and the moved edit lands before its target or at the end.
      const siblings = [...state.edits.values()]
        .filter((candidate) => candidate.projectId === edit.projectId)
        .sort((left, right) =>
          left.order === right.order ? left.id.localeCompare(right.id) : left.order - right.order,
        )
        .filter((candidate) => candidate.id !== edit.id);
      const targetIndex =
        input.beforeEditId === undefined || input.beforeEditId === null
          ? siblings.length
          : siblings.findIndex((candidate) => candidate.id === input.beforeEditId);
      const insertion = targetIndex < 0 ? siblings.length : targetIndex;
      siblings.splice(insertion, 0, edit);
      for (const [index, candidate] of siblings.entries()) {
        candidate.order = index + 1;
      }
      return Promise.resolve({ editId: input.editId, order: edit.order });
    },
    deleteEdit(input) {
      state.edits.delete(input.editId);
      return Promise.resolve({ editId: input.editId, deleted: true });
    },
    async saveScript(input, context) {
      const version = await writeVersion(
        {
          targetKind: 'edit',
          targetId: input.editId,
          author: context.actor,
          reason: 'Saved script.',
          data: { content: input.content },
        },
        context,
      );
      const edit = state.edits.get(input.editId);
      if (edit !== undefined) {
        edit.script = input.content;
      }
      return { editId: input.editId, versionId: version.versionId, version };
    },
    createFormat(input, context) {
      const formatId = context.createId();
      state.formats.set(formatId, {
        id: formatId,
        creatorId: input.creatorId,
        kind: input.kind,
        currentVersionId: null,
      });
      return Promise.resolve({ formatId });
    },
    writeVersion,
    readFormatBody(formatId) {
      const format = state.formats.get(formatId);
      if (format === undefined || format.currentVersionId === null) {
        return Promise.resolve(null);
      }
      const current = state.versions.get(format.currentVersionId);
      if (current === undefined || typeof current.data !== 'object' || current.data === null) {
        return Promise.resolve(null);
      }
      return Promise.resolve(current.data as FormatBodyInput);
    },
    async undoVersion(input, context) {
      const version = state.versions.get(input.versionId);
      // History is never rewritten (P9.13): a refused undo leaves every
      // row untouched, and a successful one appends a new version.
      if (version === undefined) {
        throw undoRefusal(
          `Version '${input.versionId}' does not exist.`,
          'Undo the current version id from GET /api/edits/:id/versions or the action result.',
          { versionId: input.versionId },
        );
      }
      if (version.undoneAt !== null) {
        throw undoRefusal(
          `Version '${input.versionId}' was already undone.`,
          'Undo the target current version instead.',
          { versionId: input.versionId },
        );
      }
      const currentVersionId = currentVersionOf(version.targetKind, version.targetId);
      if (currentVersionId !== version.id) {
        throw undoRefusal(
          `Version '${input.versionId}' is not the current version of its target.`,
          'Undo the target current version instead.',
          { versionId: input.versionId, currentVersionId },
        );
      }
      const parent =
        version.parentVersionId === null ? undefined : state.versions.get(version.parentVersionId);
      if (parent === undefined) {
        throw undoRefusal(
          `Version '${input.versionId}' has no parent version to restore.`,
          'There is no earlier version to restore; save a new version instead.',
          { versionId: input.versionId },
        );
      }
      const restored = await writeVersion(
        {
          targetKind: version.targetKind,
          targetId: version.targetId,
          parentVersionId: version.id,
          author: context.actor,
          reason: `Undo of version ${version.id}.`,
          data: parent.data,
        },
        context,
      );
      return {
        versionId: input.versionId,
        undone: true,
        currentVersionId: restored.versionId,
        newVersion: restored,
      };
    },
    registerUpload(input, context) {
      const uploadId = context.createId();
      state.uploads.push({
        id: uploadId,
        editId: input.editId,
        ...(input.fileName === undefined ? {} : { fileName: input.fileName }),
        ...(input.bytesExpected === undefined ? {} : { bytesExpected: input.bytesExpected }),
      });
      return Promise.resolve({ uploadId });
    },
    cancelJob(input) {
      state.cancelledJobs.push(input.jobId);
      return Promise.resolve({ jobId: input.jobId, cancelled: true });
    },
    recordIssueEvent(input, context) {
      const eventId = context.createId();
      state.issueEvents.push(input);
      return Promise.resolve({ eventId });
    },
    setIssueVerdict(input) {
      state.issueVerdicts.push({
        issueId: input.issueId,
        verdict: input.verdict,
        ...(input.note === undefined ? {} : { note: input.note }),
      });
      return Promise.resolve({ issueId: input.issueId, verdict: input.verdict });
    },
    recordFeedbackEvent(input, context) {
      const eventId = context.createId();
      state.feedbackEvents.push(input);
      return Promise.resolve({ eventId });
    },
    createProposal(input, context) {
      const proposalId = context.createId();
      state.proposals.push({
        id: proposalId,
        formatId: input.formatId,
        kind: input.kind,
        title: input.title,
      });
      return Promise.resolve({ proposalId });
    },
    decideProposal(input) {
      state.proposalDecisions.push({
        proposalId: input.proposalId,
        decision: input.decision,
        ...(input.note === undefined ? {} : { note: input.note }),
      });
      return Promise.resolve({ proposalId: input.proposalId, decision: input.decision });
    },
  };

  return { backend, state };
}
