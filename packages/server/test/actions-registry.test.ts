import { CutroomError } from '@cutroom/core';
import { PROJECT_ROLES } from '@cutroom/schema';
import { describe, expect, it } from 'vitest';

import {
  ACTION_APP_BUTTONS,
  ACTION_REGISTRY,
  APP_BUTTON_ACTIONS,
  ActionAgentPlanSchema,
  InMemoryActionStore,
  buildActionApiBindings,
  buildActionCliBindings,
  buildActionMcpBindings,
  confirmAction,
  createInMemoryActionBackend,
  dispatchAction,
  getActionDefinition,
  proposeCommandActions,
} from '../src/index.js';
import type {
  ActionAgentPlan,
  ActionAgentRunner,
  ActionDispatchOutcome,
  ActionRequest,
  ActionServicePorts,
  ActionStreamEvent,
  DirectChange,
} from '../src/index.js';

/**
 * Finds one action definition by name, failing the test when it is absent.
 *
 * @param name - Action name to look up.
 * @returns The definition.
 */
function actionNamed(name: string) {
  const definition = ACTION_REGISTRY.find((candidate) => candidate.name === name);
  expect(definition, `action ${name}`).toBeDefined();
  if (definition === undefined) {
    throw new Error(`missing action ${name}`);
  }
  return definition;
}

/**
 * Builds a complete recording harness around the in-memory store and
 * backend: deterministic ids and clock, queued agent payloads, streamed
 * events, and a scripted runner that announces an empty plan.
 *
 * @param runAgent - Optional runner override; defaults to an empty plan.
 * @returns Ports plus all recorded sides.
 */
function makeHarness(runAgent?: ActionAgentRunner): {
  ports: ActionServicePorts;
  store: InMemoryActionStore;
  state: ReturnType<typeof createInMemoryActionBackend>['state'];
  queued: unknown[];
  events: ActionStreamEvent[];
} {
  const store = new InMemoryActionStore();
  const { backend, state } = createInMemoryActionBackend();
  const queued: unknown[] = [];
  const events: ActionStreamEvent[] = [];
  let nextId = 0;
  const defaultRunner: ActionAgentRunner = async (request) => {
    await request.announcePlan({ summary: 'Empty plan.', steps: [] });
    return { summary: 'Done.', seconds: 0.1 };
  };
  const ports: ActionServicePorts = {
    store,
    backend,
    queue: {
      enqueueAgentJob: (payload) => {
        queued.push(payload);
        return Promise.resolve({ jobId: `job-${String(queued.length)}` });
      },
    },
    runAgentAction: runAgent ?? defaultRunner,
    onEvent: (event) => {
      events.push(event);
    },
    createId: () => {
      nextId += 1;
      return `id-${String(nextId)}`;
    },
    now: () => '2026-12-14T10:00:00.000Z',
  };
  return { ports, store, state, queued, events };
}

/**
 * Dispatches one action and narrows the outcome to the done shape.
 *
 * @param request - Action request to dispatch.
 * @param ports - Service ports from a harness.
 * @returns The finished outcome.
 */
async function dispatchDone(
  request: ActionRequest,
  ports: ActionServicePorts,
): Promise<Extract<ActionDispatchOutcome, { status: 'done' }>> {
  const outcome = await dispatchAction(request, ports);
  expect(outcome.status).toBe('done');
  if (outcome.status !== 'done') {
    throw new Error(`expected done, got ${outcome.status}`);
  }
  return outcome;
}

/**
 * Runs one call and returns the CutroomError finding code it threw.
 *
 * @param run - Call expected to throw a CutroomError.
 * @returns The finding code.
 */
async function thrownCode(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    if (error instanceof CutroomError) {
      return error.finding.code;
    }
    throw error;
  }
  throw new Error('expected the call to throw');
}

describe('action registry (P12.08)', () => {
  it('defines every required direct and agent action once with complete metadata', () => {
    const names = ACTION_REGISTRY.map((definition) => definition.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual(
      expect.arrayContaining([
        'pick-take',
        'fix-caption-word',
        'nudge-cut',
        'toggle-cue',
        'set-priority',
        'assign-station',
        'new-project',
        'add-format',
        'make-story-versions',
        'fix-judge-problems',
        'import-shoots',
      ]),
    );
    for (const definition of ACTION_REGISTRY) {
      expect(definition.name).toMatch(/^[a-z][a-z0-9-]*$/);
      expect(definition.title.trim()).not.toBe('');
      expect(definition.description.trim()).not.toBe('');
      expect(['direct', 'agent']).toContain(definition.mode);
      expect(PROJECT_ROLES).toContain(definition.minimumRole);
      expect(typeof definition.schema.safeParse).toBe('function');
      expect(definition.api.method).toMatch(/^(POST|PATCH|DELETE)$/);
      expect(definition.api.path.startsWith('/api/')).toBe(true);
      if (definition.mode === 'direct') {
        expect(definition.execute, definition.name).toBeTypeOf('function');
      } else {
        expect(definition.execute, definition.name).toBeUndefined();
      }
    }
  });

  it('reserves person-only decisions from agents', () => {
    for (const name of ['approve-station', 'request-changes', 'decide-proposal']) {
      const definition = actionNamed(name);
      expect(definition.agentAllowed, name).toBe(false);
    }
    expect(getActionDefinition('missing-action')).toBeUndefined();
  });

  it('generates API, MCP and CLI bindings from the one registry', () => {
    const api = buildActionApiBindings();
    const mcp = buildActionMcpBindings();
    const cli = buildActionCliBindings();
    expect(api).toHaveLength(ACTION_REGISTRY.length);
    expect(cli).toHaveLength(ACTION_REGISTRY.length);
    expect(new Set(mcp.map((binding) => binding.name)).size).toBe(mcp.length);
    for (const definition of ACTION_REGISTRY) {
      expect(api.find((binding) => binding.action === definition.name)?.path).toBe(
        definition.api.path,
      );
      expect(cli.find((binding) => binding.action === definition.name)?.command).toBe('action');
      const tool = mcp.find((binding) => binding.action === definition.name);
      if (definition.agentAllowed) {
        expect(tool, definition.name).toBeDefined();
        expect(tool?.name).toBe(`action_${definition.name.replaceAll('-', '_')}`);
        expect(tool?.mode).toBe('write');
      } else {
        expect(tool, definition.name).toBeUndefined();
      }
    }
    const agentToolNames = mcp.map((binding) => binding.action);
    for (const forbidden of ['approve-station', 'request-changes', 'decide-proposal']) {
      expect(agentToolNames).not.toContain(forbidden);
    }
  });

  it('maps every P10 app button that changes server data to a registry action', () => {
    const expected = {
      'project-create': 'new-project',
      'edit-create': 'create-edit',
      'upload-start': 'register-upload',
      'hold-take': 'hold-station',
      'hold-release': 'release-station',
      'note-add': 'add-note',
      'range-note-submit': 'add-note',
      'station-approve': 'approve-station',
      'station-request-changes': 'request-changes',
      'station-redo': 'redo-station',
      'script-save': 'save-script',
    };
    for (const [button, action] of Object.entries(expected)) {
      expect(ACTION_APP_BUTTONS[button], button).toBe(action);
      expect(APP_BUTTON_ACTIONS[button], button).toBe(action);
      expect(getActionDefinition(action), action).toBeDefined();
    }
    for (const action of Object.values(APP_BUTTON_ACTIONS)) {
      expect(getActionDefinition(action), action).toBeDefined();
    }
  });
});

describe('direct actions and access rules (P12.08)', () => {
  it('applies take, caption word, cut nudge and cue toggle as direct changes', async () => {
    const { ports, state } = makeHarness();
    const stationId = 'station-1';
    const changes: [string, Record<string, unknown>, DirectChange][] = [
      [
        'pick-take',
        { stationId, line: 'L01', take: 'T2' },
        { kind: 'take', line: 'L01', take: 'T2' },
      ],
      [
        'fix-caption-word',
        { stationId, caption: 'C01', text: 'سلام دنیا' },
        { kind: 'caption-text', caption: 'C01', text: 'سلام دنیا' },
      ],
      [
        'nudge-cut',
        { stationId, cut: 'cut-2', frames: 3 },
        { kind: 'cut-nudge', cut: 'cut-2', frames: 3 },
      ],
      [
        'toggle-cue',
        { stationId, cue: 'cue-1', enabled: false },
        { kind: 'cue-toggle', cue: 'cue-1', enabled: false },
      ],
    ];
    for (const [name, input, change] of changes) {
      const outcome = await dispatchDone(
        { name, input, actor: 'user:operator-1', role: 'operator' },
        ports,
      );
      expect(outcome.action.mode).toBe('direct');
      expect(outcome.action.state).toBe('done');
      expect(state.directChanges.at(-1)?.change).toEqual(change);
    }
  });

  it('updates priority and assigns a station through direct actions', async () => {
    const { ports, state } = makeHarness();
    await dispatchDone(
      {
        name: 'create-project',
        input: { name: 'Demo', priority: 'normal' },
        actor: 'user:owner-1',
        role: 'owner',
      },
      ports,
    );
    const project = [...state.projects.values()][0];
    expect(project).toBeDefined();
    const projectId = project?.id ?? 'missing';
    await dispatchDone(
      {
        name: 'set-priority',
        input: { projectId, priority: 'urgent' },
        actor: 'user:owner-1',
        role: 'owner',
      },
      ports,
    );
    expect(state.projects.get(projectId)?.priority).toBe('urgent');
    await dispatchDone(
      {
        name: 'assign-station',
        input: { stationId: 'station-1', assigneeId: 'user-approver-1' },
        actor: 'user:approver-1',
        role: 'approver',
      },
      ports,
    );
    expect(state.stationCommands.at(-1)).toMatchObject({
      stationId: 'station-1',
      command: 'assign',
      assigneeId: 'user-approver-1',
    });
  });

  it('refuses unknown actions, invalid inputs, low roles and agent decisions', async () => {
    const { ports, store } = makeHarness();
    expect(
      await thrownCode(() =>
        dispatchAction(
          { name: 'no-such-action', input: {}, actor: 'user:u1', role: 'owner' },
          ports,
        ),
      ),
    ).toBe('CR-E9350');
    expect(
      await thrownCode(() =>
        dispatchAction(
          { name: 'pick-take', input: { stationId: 's1' }, actor: 'user:u1', role: 'operator' },
          ports,
        ),
      ),
    ).toBe('CR-E9351');
    expect(
      await thrownCode(() =>
        dispatchAction(
          {
            name: 'pick-take',
            input: { stationId: 's1', line: 'L1', take: 'T1' },
            actor: 'user:u1',
            role: 'viewer',
          },
          ports,
        ),
      ),
    ).toBe('CR-E9352');
    for (const name of ['approve-station', 'request-changes', 'decide-proposal']) {
      const input =
        name === 'decide-proposal'
          ? { proposalId: 'p1', decision: 'approved' }
          : name === 'request-changes'
            ? { stationId: 's1', reason: 'Tighten.' }
            : { stationId: 's1' };
      expect(
        await thrownCode(() =>
          dispatchAction({ name, input, actor: 'agent:run-1', role: 'owner' }, ports),
        ),
        name,
      ).toBe('CR-E9353');
    }
    expect(store.records.size).toBe(0);
  });

  it('waits for a person before running a destructive action', async () => {
    const { ports, store, state, events } = makeHarness();
    const created = await dispatchDone(
      {
        name: 'create-edit',
        input: { projectId: 'p1', formatId: 'f1', title: 'Reel 16' },
        actor: 'user:owner-1',
        role: 'owner',
      },
      ports,
    );
    const editId = (created.action.result as { editId: string }).editId;
    const before = store.records.size;
    const proposed = await dispatchAction(
      { name: 'delete-edit', input: { editId }, actor: 'user:owner-1', role: 'owner' },
      ports,
    );
    expect(proposed.status).toBe('awaiting-confirmation');
    expect(proposed.action.state).toBe('proposed');
    expect(state.edits.has(editId)).toBe(true);
    const child = await dispatchAction(
      {
        name: 'delete-edit',
        input: { editId },
        actor: 'agent:run-9',
        role: 'owner',
        confirmed: true,
      },
      ports,
    );
    expect(child.status).toBe('awaiting-confirmation');
    expect(state.edits.has(editId)).toBe(true);
    expect(
      await thrownCode(() =>
        confirmAction({ actionId: child.action.id, actor: 'agent:run-9', role: 'owner' }, ports),
      ),
    ).toBe('CR-E9354');
    const confirmed = await confirmAction(
      { actionId: proposed.action.id, actor: 'user:owner-1', role: 'owner' },
      ports,
    );
    expect(confirmed.status).toBe('done');
    expect(state.edits.has(editId)).toBe(false);
    expect(store.records.size).toBe(before + 2);
    expect(events.some((event) => event.type === 'action.changed')).toBe(true);
  });
});

describe('command proposals and samples (P12.08)', () => {
  it('turns the priority and move request into two valid proposed actions', () => {
    const proposals = proposeCommandActions('make reel 16 urgent and move it before 17', {
      edits: [
        { id: 'edit-16', title: 'reel 16', projectId: 'project-16' },
        { id: 'edit-17', title: 'reel 17', projectId: 'project-16' },
      ],
    });
    expect(proposals.map((proposal) => proposal.action)).toEqual(['set-priority', 'move-edit']);
    expect(proposals[0]?.input).toEqual({ projectId: 'project-16', priority: 'urgent' });
    expect(proposals[1]?.input).toEqual({ editId: 'edit-16', beforeEditId: 'edit-17' });
    for (const proposal of proposals) {
      const definition = actionNamed(proposal.action);
      expect(definition.schema.safeParse(proposal.input).success, proposal.action).toBe(true);
    }
  });

  it('proposes nothing for text that matches no supported action', () => {
    expect(proposeCommandActions('write a poem about the sea', {})).toEqual([]);
  });

  it('runs every registry action with a sample input to prove the handlers are wired', async () => {
    const sampleInputs: Record<string, Record<string, unknown>> = {
      'pick-take': { stationId: 's1', line: 'L1', take: 'T1' },
      'fix-caption-word': { stationId: 's1', caption: 'C1', text: 'Fixed.' },
      'nudge-cut': { stationId: 's1', cut: 'cut-1', frames: -2 },
      'toggle-cue': { stationId: 's1', cue: 'cue-1', enabled: true },
      'set-priority': { projectId: 'p1', priority: 'high' },
      'assign-station': { stationId: 's1', assigneeId: 'u1' },
      'hold-station': { stationId: 's1' },
      'release-station': { stationId: 's1' },
      'approve-station': { stationId: 's1' },
      'request-changes': { stationId: 's1', reason: 'Tighten the cut.' },
      'redo-station': { stationId: 's1', reason: 'Fresh draft.' },
      'add-note': { stationId: 's1', note: { scope: 'station', text: 'Good.' } },
      'save-script': { editId: 'e1', content: 'line 1\n' },
      'delete-edit': { editId: 'e1' },
      'cancel-job': { jobId: 'j1' },
      'add-project-member': { projectId: 'p1', userId: 'u1', role: 'operator' },
      'update-project': { projectId: 'p1', name: 'Renamed', priority: 'low' },
      'move-edit': { editId: 'e1', beforeEditId: 'e2' },
      'create-project': { name: 'Demo', priority: 'normal' },
      'create-edit': { projectId: 'p1', formatId: 'f1', title: 'Reel 1' },
      'create-format': { creatorId: 'c1', kind: 'story', reason: 'Initial format.' },
      'write-edit-version': { editId: 'e1', reason: 'Story version 1.', data: { title: 'One' } },
      'save-format-version': { formatId: 'f1', reason: 'Tuned captions.' },
      'undo-version': { versionId: 'missing-version' },
      'register-upload': { editId: 'e1', fileName: 'a.mp4', bytesExpected: 10 },
      'record-issue-event': { kind: 'wrong', text: 'A caption is off.' },
      'issue-verdict': { issueId: 'i1', verdict: 'fix' },
      'record-feedback-event': { kind: 'note', text: 'Soften it.' },
      'create-proposal': { formatId: 'f1', kind: 'preset', title: 'Raise zoom.', change: {} },
      'decide-proposal': { proposalId: 'p1', decision: 'approved' },
      'new-project': { name: 'Demo' },
      'add-format': { creatorId: 'c1', kind: 'story' },
      'make-story-versions': { editId: 'e1', count: 2 },
      'fix-judge-problems': { stationId: 's1' },
      'import-shoots': { projectId: 'p1' },
    };
    expect(Object.keys(sampleInputs).sort()).toEqual(
      ACTION_REGISTRY.map((definition) => definition.name).sort(),
    );
    for (const definition of ACTION_REGISTRY) {
      const { ports } = makeHarness();
      const outcome = await dispatchDone(
        {
          name: definition.name,
          input: sampleInputs[definition.name],
          actor: 'user:owner-1',
          role: 'owner',
          confirmed: true,
        },
        ports,
      );
      expect(outcome.action.state, definition.name).toBe('done');
    }
  });

  it('parses agent plans at the boundary', () => {
    const plan: ActionAgentPlan = {
      summary: 'Create the project.',
      steps: [{ action: 'create-project', input: { name: 'Demo' } }],
    };
    expect(ActionAgentPlanSchema.parse(plan)).toEqual(plan);
    expect(ActionAgentPlanSchema.safeParse({ summary: '', steps: [] }).success).toBe(false);
  });
});
