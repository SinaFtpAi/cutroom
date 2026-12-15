import { describe, expect, it } from 'vitest';

import {
  actionById,
  applyActionConfirmation,
  applyActionStreamEvent,
  createActionTrackerState,
  markActionVersionUndone,
  trackDispatchedAction,
  versionsFromActionResult,
} from '../src/actions/store.js';
import type { ActionSubmission } from '../src/actions/types.js';
import { parseActionStreamEvent, parseActionStreamText } from '../src/actions/stream.js';

/**
 * Action tracker, stream parser and result helpers (task P12.09):
 * one queued action becomes a live card through plan, progress,
 * versions and the final result, and undo marks one version without
 * touching another.
 */

const ACTION_RECORD = {
  id: 'action-1',
  name: 'new-project',
  actor: 'user:owner-1',
  mode: 'agent',
  state: 'queued',
  input: { name: 'Demo Series', priority: 'high' },
  plan: null,
  result: null,
  agentRunId: 'run-1',
  createdAt: '2026-12-15T08:00:00.000Z',
};

const VERSION = {
  versionId: 'version-1',
  targetKind: 'edit',
  targetId: 'edit-1',
  parentVersionId: null,
  author: 'agent:run-1',
  reason: 'Created by the agent.',
  undoable: true,
};

/**
 * Parses one stream event and fails the test when the input is invalid.
 *
 * @param value - Raw event value.
 * @returns The parsed event.
 */
function parsedEvent(value: unknown) {
  const event = parseActionStreamEvent(value);
  if (event === undefined) {
    throw new Error('expected a parsed action stream event');
  }
  return event;
}

describe('action stream parsing', () => {
  it('parses plan, progress, version and changed events and rejects unknown ones', () => {
    expect(
      parseActionStreamEvent({
        type: 'action.plan',
        actionId: 'action-1',
        action: 'new-project',
        plan: { summary: 'Create the project.', steps: [{ action: 'create-project', input: {} }] },
      }),
    ).toMatchObject({ type: 'action.plan', actionId: 'action-1' });
    expect(
      parseActionStreamEvent({
        type: 'action.progress',
        actionId: 'action-1',
        action: 'new-project',
        stage: 'step',
        message: 'Creating.',
        done: 1,
        total: 1,
      }),
    ).toMatchObject({ type: 'action.progress', stage: 'step', done: 1 });
    expect(
      parseActionStreamEvent({
        type: 'action.version',
        actionId: 'action-1',
        action: 'new-project',
        version: VERSION,
      }),
    ).toMatchObject({ type: 'action.version', version: { versionId: 'version-1' } });
    expect(parseActionStreamEvent({ type: 'action.changed', action: ACTION_RECORD })).toMatchObject(
      { type: 'action.changed', action: { id: 'action-1', state: 'queued' } },
    );
  });

  it('parses SSE data text and drops non-JSON or unrelated events', () => {
    const plan = {
      type: 'action.plan',
      actionId: 'action-1',
      action: 'new-project',
      plan: { summary: 'Plan.', steps: [] },
    };
    expect(parseActionStreamText(JSON.stringify(plan))).toEqual(plan);
    expect(parseActionStreamText('{not json')).toBeUndefined();
    expect(parseActionStreamText(JSON.stringify({ type: 'station.changed' }))).toBeUndefined();
  });
});

describe('dispatching an action into the tracker', () => {
  it('tracks a queued agent action and applies plan, progress, version and done in order', () => {
    const submission: ActionSubmission = {
      actionId: 'action-1',
      name: 'new-project',
      input: { name: 'Demo Series', priority: 'high' },
      state: 'queued',
      status: 'queued',
      record: {
        id: 'action-1',
        name: 'new-project',
        state: 'queued',
        mode: 'agent',
        input: { name: 'Demo Series', priority: 'high' },
        plan: null,
        result: null,
        agentRunId: 'run-1',
      },
    };
    let state = trackDispatchedAction(createActionTrackerState(), submission);
    expect(actionById(state, 'action-1')).toMatchObject({
      name: 'new-project',
      state: 'queued',
      plan: null,
      progress: [],
      versions: [],
    });

    state = applyActionStreamEvent(
      state,
      parsedEvent({
        type: 'action.plan',
        actionId: 'action-1',
        action: 'new-project',
        plan: {
          summary: 'Create the project.',
          steps: [{ action: 'create-project', input: { name: 'Demo Series' } }],
        },
      }),
    );
    expect(actionById(state, 'action-1')?.plan?.summary).toBe('Create the project.');

    state = applyActionStreamEvent(
      state,
      parsedEvent({
        type: 'action.progress',
        actionId: 'action-1',
        action: 'new-project',
        stage: 'step',
        message: 'Creating project.',
        done: 1,
        total: 1,
      }),
    );
    expect(actionById(state, 'action-1')?.state).toBe('running');
    expect(actionById(state, 'action-1')?.progress).toHaveLength(1);

    state = applyActionStreamEvent(
      state,
      parsedEvent({
        type: 'action.version',
        actionId: 'action-1',
        action: 'new-project',
        version: VERSION,
      }),
    );
    state = applyActionStreamEvent(
      state,
      parsedEvent({
        type: 'action.version',
        actionId: 'action-1',
        action: 'new-project',
        version: VERSION,
      }),
    );
    expect(actionById(state, 'action-1')?.versions).toHaveLength(1);

    state = applyActionStreamEvent(
      state,
      parsedEvent({
        type: 'action.changed',
        action: {
          ...ACTION_RECORD,
          state: 'done',
          result: {
            summary: 'Created Demo Series.',
            steps: [
              { action: 'create-project', actionId: 'child-1', result: { projectId: 'p-9' } },
            ],
            versions: [VERSION],
            output: { projectId: 'p-9' },
          },
        },
      }),
    );
    const done = actionById(state, 'action-1');
    expect(done?.state).toBe('done');
    expect(done?.plan?.summary).toBe('Create the project.');
    expect(done?.progress).toHaveLength(1);
    expect(done?.versions.map((version) => version.versionId)).toEqual(['version-1']);
    expect(done?.result).toMatchObject({ summary: 'Created Demo Series.' });
  });

  it('creates a placeholder for a stream event whose action was not dispatched in this page', () => {
    const state = applyActionStreamEvent(
      createActionTrackerState(),
      parsedEvent({
        type: 'action.changed',
        action: { ...ACTION_RECORD, id: 'action-remote', state: 'running' },
      }),
    );
    expect(actionById(state, 'action-remote')).toMatchObject({
      name: 'new-project',
      state: 'running',
      input: { name: 'Demo Series', priority: 'high' },
    });
  });

  it('merges a dispatch reply into an action already announced by the stream', () => {
    let state = applyActionStreamEvent(
      createActionTrackerState(),
      parsedEvent({
        type: 'action.plan',
        actionId: 'action-1',
        action: 'new-project',
        plan: { summary: 'Plan.', steps: [] },
      }),
    );
    state = trackDispatchedAction(state, {
      actionId: 'action-1',
      name: 'new-project',
      input: { name: 'Demo' },
      state: 'queued',
      record: {
        id: 'action-1',
        name: 'new-project',
        state: 'queued',
        input: { name: 'Demo' },
        plan: null,
        result: null,
      },
    });
    expect(actionById(state, 'action-1')?.plan?.summary).toBe('Plan.');
    expect(actionById(state, 'action-1')?.input).toEqual({ name: 'Demo' });
  });

  it('marks one version undone and leaves the others alone', () => {
    let state = trackDispatchedAction(createActionTrackerState(), {
      actionId: 'action-1',
      name: 'new-project',
      input: {},
      state: 'done',
      record: {
        id: 'action-1',
        name: 'new-project',
        state: 'done',
        input: {},
        plan: null,
        result: {
          versions: [VERSION, { ...VERSION, versionId: 'version-2', reason: 'Second version.' }],
        },
      },
    });
    expect(actionById(state, 'action-1')?.versions).toHaveLength(2);
    state = markActionVersionUndone(state, 'action-1', 'version-1');
    expect(actionById(state, 'action-1')?.undoneVersionIds).toEqual(['version-1']);
    state = markActionVersionUndone(state, 'action-1', 'version-1');
    expect(actionById(state, 'action-1')?.undoneVersionIds).toEqual(['version-1']);
  });

  it('reads version refs from a result and ignores malformed entries', () => {
    expect(versionsFromActionResult({ versions: [VERSION, { versionId: '' }, null] })).toEqual([
      VERSION,
    ]);
    expect(versionsFromActionResult({ versions: 'nope' })).toEqual([]);
    expect(versionsFromActionResult(null)).toEqual([]);
  });

  it('moves a running agent plan back to proposed with its pending child id and resumes on running', () => {
    let state = trackDispatchedAction(createActionTrackerState(), {
      actionId: 'action-agent',
      name: 'import-shoots',
      input: {},
      state: 'queued',
      record: {
        id: 'action-agent',
        name: 'import-shoots',
        state: 'queued',
        mode: 'agent',
        input: {},
        plan: null,
        result: null,
        agentRunId: 'run-1',
      },
    });
    state = applyActionStreamEvent(
      state,
      parsedEvent({
        type: 'action.progress',
        actionId: 'action-agent',
        action: 'import-shoots',
        stage: 'step',
        done: 1,
        total: 2,
      }),
    );
    expect(actionById(state, 'action-agent')?.state).toBe('running');

    state = applyActionStreamEvent(
      state,
      parsedEvent({
        type: 'action.changed',
        action: {
          ...ACTION_RECORD,
          id: 'action-agent',
          name: 'import-shoots',
          state: 'proposed',
          result: {
            awaitingActionId: 'pending-delete',
            planStepIndex: 1,
            projectRole: 'owner',
            steps: [],
            versions: [],
          },
        },
      }),
    );
    expect(actionById(state, 'action-agent')).toMatchObject({
      state: 'proposed',
      pendingActionId: 'pending-delete',
    });

    // A stale queued event cannot hide the pending confirmation.
    state = applyActionStreamEvent(
      state,
      parsedEvent({
        type: 'action.changed',
        action: {
          ...ACTION_RECORD,
          id: 'action-agent',
          name: 'import-shoots',
          state: 'queued',
        },
      }),
    );
    expect(actionById(state, 'action-agent')).toMatchObject({
      state: 'proposed',
      pendingActionId: 'pending-delete',
    });

    state = applyActionStreamEvent(
      state,
      parsedEvent({
        type: 'action.changed',
        action: {
          ...ACTION_RECORD,
          id: 'action-agent',
          name: 'import-shoots',
          state: 'running',
        },
      }),
    );
    expect(actionById(state, 'action-agent')).toMatchObject({
      state: 'running',
      pendingActionId: undefined,
    });
  });

  it('tracks an awaiting-confirmation dispatch reply and clears the parent pending id on confirm', () => {
    let state = trackDispatchedAction(createActionTrackerState(), {
      actionId: 'action-delete',
      name: 'delete-edit',
      input: { editId: 'edit-16' },
      status: 'awaiting-confirmation',
      pendingActionId: 'pending-delete',
      record: {
        id: 'action-delete',
        name: 'delete-edit',
        state: 'proposed',
        mode: 'direct',
        input: { editId: 'edit-16' },
        plan: null,
        result: null,
      },
    });
    expect(actionById(state, 'action-delete')).toMatchObject({
      state: 'proposed',
      pendingActionId: 'pending-delete',
    });

    state = applyActionConfirmation(state, 'pending-delete', {
      actionId: 'pending-delete',
      name: 'delete-edit',
      input: { editId: 'edit-16' },
      status: 'done',
      state: 'done',
      record: {
        id: 'pending-delete',
        name: 'delete-edit',
        state: 'done',
        input: { editId: 'edit-16' },
        plan: null,
        result: { deleted: true },
      },
    });
    expect(actionById(state, 'action-delete')?.pendingActionId).toBeUndefined();
    expect(actionById(state, 'pending-delete')).toMatchObject({
      state: 'done',
      pendingActionId: undefined,
    });
  });

  it('keeps actions in dispatch order and ignores unknown action lookups', () => {
    let state = trackDispatchedAction(createActionTrackerState(), {
      actionId: 'a-1',
      name: 'one',
      input: {},
      state: 'running',
    });
    state = trackDispatchedAction(state, {
      actionId: 'a-2',
      name: 'two',
      input: {},
      state: 'running',
    });
    expect(state.actions.map((action) => action.id)).toEqual(['a-1', 'a-2']);
    expect(actionById(state, 'missing')).toBeUndefined();
  });
});
