import { directChangeTarget } from '../contracts/index.js';
import { ACTION_INPUT_SCHEMAS } from './schemas.js';
import type { ActionInputOf } from './schemas.js';
import type { ActionContext, ActionHandlerOutcome } from './types.js';

/**
 * Direct action handlers (P12.08): each validates nothing itself (the
 * engine parsed input with the same schema at the boundary) and forwards
 * to the backend ports, reusing the station contracts' direct-change
 * target helper so action and station APIs name changes identically.
 */

/** The action names that run as agent jobs and have no direct handler. */
type AgentActionKey =
  | 'new-project'
  | 'add-format'
  | 'propose-format-change'
  | 'make-story-versions'
  | 'fix-judge-problems'
  | 'import-shoots';

/** Keys of direct actions. */
type DirectActionKey = Exclude<keyof typeof ACTION_INPUT_SCHEMAS, AgentActionKey>;

/**
 * Direct handler map: keyed by registry action name and typed from the
 * same schema map, so a missing or mismatched handler is a type error.
 */
export const ACTION_HANDLERS: {
  [K in DirectActionKey]: (
    input: ActionInputOf<K>,
    context: ActionContext,
  ) => Promise<ActionHandlerOutcome>;
} = {
  'pick-take': async (input, context) => {
    const change = { kind: 'take' as const, line: input.line, take: input.take };
    const applied = await context.backend.applyDirectChange(
      { stationId: input.stationId, change },
      context,
    );
    return {
      result: {
        stationId: input.stationId,
        target: directChangeTarget(change),
        ...(applied.versionId === undefined ? {} : { versionId: applied.versionId }),
      },
    };
  },
  'fix-caption-word': async (input, context) => {
    const change = { kind: 'caption-text' as const, caption: input.caption, text: input.text };
    const applied = await context.backend.applyDirectChange(
      { stationId: input.stationId, change },
      context,
    );
    return {
      result: {
        stationId: input.stationId,
        target: directChangeTarget(change),
        ...(applied.versionId === undefined ? {} : { versionId: applied.versionId }),
      },
    };
  },
  'nudge-cut': async (input, context) => {
    const change = { kind: 'cut-nudge' as const, cut: input.cut, frames: input.frames };
    const applied = await context.backend.applyDirectChange(
      { stationId: input.stationId, change },
      context,
    );
    return {
      result: {
        stationId: input.stationId,
        target: directChangeTarget(change),
        ...(applied.versionId === undefined ? {} : { versionId: applied.versionId }),
      },
    };
  },
  'toggle-cue': async (input, context) => {
    const change = { kind: 'cue-toggle' as const, cue: input.cue, enabled: input.enabled };
    const applied = await context.backend.applyDirectChange(
      { stationId: input.stationId, change },
      context,
    );
    return {
      result: {
        stationId: input.stationId,
        target: directChangeTarget(change),
        ...(applied.versionId === undefined ? {} : { versionId: applied.versionId }),
      },
    };
  },
  'merge-captions': async (input, context) => {
    const merged = await context.backend.mergeCaptions(
      { stationId: input.stationId, captions: input.captions },
      context,
    );
    return { result: { stationId: merged.stationId, captionId: merged.captionId } };
  },
  'split-caption': async (input, context) => {
    const split = await context.backend.splitCaption(
      { stationId: input.stationId, caption: input.caption, frame: input.frame },
      context,
    );
    return { result: { stationId: split.stationId, captionIds: [...split.captionIds] } };
  },
  'set-priority': async (input, context) => {
    await context.backend.updateProject(
      { projectId: input.projectId, priority: input.priority },
      context,
    );
    return { result: { projectId: input.projectId, priority: input.priority } };
  },
  'assign-station': async (input, context) => {
    await context.backend.applyStationCommand(
      { stationId: input.stationId, command: 'assign', assigneeId: input.assigneeId },
      context,
    );
    return {
      result: {
        stationId: input.stationId,
        assigneeId: input.assigneeId,
      },
    };
  },
  'hold-station': async (input, context) => {
    await context.backend.applyStationCommand(
      { stationId: input.stationId, command: 'hold' },
      context,
    );
    return { result: { stationId: input.stationId, command: 'hold' } };
  },
  'release-station': async (input, context) => {
    await context.backend.applyStationCommand(
      { stationId: input.stationId, command: 'release' },
      context,
    );
    return { result: { stationId: input.stationId, command: 'release' } };
  },
  'approve-station': async (input, context) => {
    await context.backend.applyStationCommand(
      { stationId: input.stationId, command: 'approve' },
      context,
    );
    return { result: { stationId: input.stationId, command: 'approve' } };
  },
  'request-changes': async (input, context) => {
    await context.backend.applyStationCommand(
      {
        stationId: input.stationId,
        command: 'request-changes',
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      },
      context,
    );
    return { result: { stationId: input.stationId, command: 'request-changes' } };
  },
  'redo-station': async (input, context) => {
    await context.backend.applyStationCommand(
      { stationId: input.stationId, command: 'redo', reason: input.reason },
      context,
    );
    return { result: { stationId: input.stationId, command: 'redo' } };
  },
  'add-note': async (input, context) => {
    const added = await context.backend.addNote(
      { stationId: input.stationId, note: input.note },
      context,
    );
    return { result: { stationId: input.stationId, noteId: added.noteId } };
  },
  'save-script': async (input, context) => {
    const saved = await context.backend.saveScript(
      { editId: input.editId, content: input.content },
      context,
    );
    return {
      result: { editId: saved.editId, versionId: saved.versionId },
      versions: [saved.version],
    };
  },
  'delete-edit': async (input, context) => {
    const deleted = await context.backend.deleteEdit({ editId: input.editId }, context);
    return { result: { editId: deleted.editId, deleted: true } };
  },
  'cancel-job': async (input, context) => {
    const cancelled = await context.backend.cancelJob(
      { jobId: input.jobId, ...(input.reason === undefined ? {} : { reason: input.reason }) },
      context,
    );
    return { result: { jobId: cancelled.jobId, cancelled: true } };
  },
  'add-project-member': async (input, context) => {
    const member = await context.backend.addProjectMember(
      { projectId: input.projectId, userId: input.userId, role: input.role },
      context,
    );
    return {
      result: { projectId: member.projectId, userId: member.userId, role: member.role },
    };
  },
  'update-project': async (input, context) => {
    await context.backend.updateProject(
      {
        projectId: input.projectId,
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.priority === undefined ? {} : { priority: input.priority }),
      },
      context,
    );
    return {
      result: {
        projectId: input.projectId,
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.priority === undefined ? {} : { priority: input.priority }),
      },
    };
  },
  'move-edit': async (input, context) => {
    const moved = await context.backend.moveEdit(
      {
        editId: input.editId,
        ...(input.beforeEditId === undefined ? {} : { beforeEditId: input.beforeEditId }),
      },
      context,
    );
    return { result: { editId: moved.editId, order: moved.order } };
  },
  'create-project': async (input, context) => {
    const created = await context.backend.createProject(
      {
        name: input.name,
        ...(input.priority === undefined ? {} : { priority: input.priority }),
      },
      context,
    );
    return {
      result: {
        projectId: created.projectId,
        name: created.name,
        priority: created.priority,
      },
    };
  },
  'create-edit': async (input, context) => {
    const created = await context.backend.createEdit(
      {
        projectId: input.projectId,
        formatId: input.formatId,
        title: input.title,
        ...(input.deadline === undefined ? {} : { deadline: input.deadline }),
      },
      context,
    );
    return { result: { editId: created.editId } };
  },
  'create-format': async (input, context) => {
    const created = await context.backend.createFormat(
      {
        creatorId: input.creatorId,
        kind: input.kind,
        ...(input.preset === undefined ? {} : { preset: input.preset }),
        ...(input.playbook === undefined ? {} : { playbook: input.playbook }),
        ...(input.rubric === undefined ? {} : { rubric: input.rubric }),
        ...(input.stations === undefined ? {} : { stations: input.stations }),
      },
      context,
    );
    const version = await context.backend.writeVersion(
      {
        targetKind: 'format',
        targetId: created.formatId,
        author: context.actor,
        reason: input.reason ?? `Created ${input.kind} format.`,
        data: {
          preset: input.preset ?? {},
          playbook: input.playbook ?? '',
          rubric: input.rubric ?? '',
          stations: input.stations ?? [],
        },
      },
      context,
    );
    return {
      result: { formatId: created.formatId, versionId: version.versionId },
      versions: [version],
    };
  },
  'save-format-version': async (input, context) => {
    // A partial save must not wipe the fields the caller left out: the
    // new version carries the current version's body, with only the
    // provided fields replaced.
    const current = await context.backend.readFormatBody(input.formatId);
    const version = await context.backend.writeVersion(
      {
        targetKind: 'format',
        targetId: input.formatId,
        author: context.actor,
        reason: input.reason,
        data: {
          preset: input.preset ?? current?.preset ?? {},
          playbook: input.playbook ?? current?.playbook ?? '',
          rubric: input.rubric ?? current?.rubric ?? '',
          stations: input.stations ?? current?.stations ?? [],
        },
      },
      context,
    );
    return {
      result: { formatId: input.formatId, versionId: version.versionId },
      versions: [version],
    };
  },
  'write-edit-version': async (input, context) => {
    const version = await context.backend.writeVersion(
      {
        targetKind: 'edit',
        targetId: input.editId,
        author: context.actor,
        reason: input.reason,
        data: input.data ?? {},
      },
      context,
    );
    return {
      result: { editId: input.editId, versionId: version.versionId },
      versions: [version],
    };
  },
  'undo-version': async (input, context) => {
    const undone = await context.backend.undoVersion({ versionId: input.versionId }, context);
    return {
      result: {
        versionId: undone.versionId,
        undone: undone.undone,
        currentVersionId: undone.currentVersionId,
        ...(undone.newVersion === undefined ? {} : { newVersionId: undone.newVersion.versionId }),
      },
      ...(undone.newVersion === undefined ? {} : { versions: [undone.newVersion] }),
    };
  },
  'register-upload': async (input, context) => {
    const upload = await context.backend.registerUpload(
      {
        editId: input.editId,
        ...(input.fileName === undefined ? {} : { fileName: input.fileName }),
        ...(input.bytesExpected === undefined ? {} : { bytesExpected: input.bytesExpected }),
      },
      context,
    );
    return { result: { editId: input.editId, uploadId: upload.uploadId } };
  },
  'record-issue-event': async (input, context) => {
    const event = await context.backend.recordIssueEvent(
      {
        kind: input.kind,
        text: input.text,
        ...(input.code === undefined ? {} : { code: input.code }),
        ...(input.nodeKind === undefined ? {} : { nodeKind: input.nodeKind }),
        ...(input.frame === undefined ? {} : { frame: input.frame }),
        ...(input.editId === undefined ? {} : { editId: input.editId }),
        ...(input.data === undefined ? {} : { data: input.data }),
      },
      context,
    );
    return { result: { eventId: event.eventId } };
  },
  'issue-verdict': async (input, context) => {
    const verdict = await context.backend.setIssueVerdict(
      {
        issueId: input.issueId,
        verdict: input.verdict,
        ...(input.note === undefined ? {} : { note: input.note }),
      },
      context,
    );
    return { result: { issueId: verdict.issueId, verdict: verdict.verdict } };
  },
  'record-feedback-event': async (input, context) => {
    const event = await context.backend.recordFeedbackEvent(
      {
        kind: input.kind,
        ...(input.editId === undefined ? {} : { editId: input.editId }),
        ...(input.formatId === undefined ? {} : { formatId: input.formatId }),
        ...(input.station === undefined ? {} : { station: input.station }),
        ...(input.range === undefined ? {} : { range: input.range }),
        ...(input.topic === undefined ? {} : { topic: input.topic }),
        ...(input.text === undefined ? {} : { text: input.text }),
      },
      context,
    );
    return { result: { eventId: event.eventId } };
  },
  'create-proposal': async (input, context) => {
    const proposal = await context.backend.createProposal(
      {
        formatId: input.formatId,
        kind: input.kind,
        title: input.title,
        change: input.change,
        ...(input.evidenceEventIds === undefined
          ? {}
          : { evidenceEventIds: input.evidenceEventIds }),
      },
      context,
    );
    return { result: { proposalId: proposal.proposalId } };
  },
  'decide-proposal': async (input, context) => {
    const decided = await context.backend.decideProposal(
      {
        proposalId: input.proposalId,
        decision: input.decision,
        ...(input.note === undefined ? {} : { note: input.note }),
      },
      context,
    );
    return { result: { proposalId: decided.proposalId, decision: decided.decision } };
  },
};
