import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CutwrightError } from '@cutwright/core';
import { PROJECT_ROLES } from '@cutwright/schema';
import { describe, expect, it } from 'vitest';

import {
  ACTION_APP_BUTTONS,
  ACTION_REGISTRY,
  APP_BUTTON_ACTIONS,
  ActionAgentPlanSchema,
  InMemoryActionStore,
  P10_APP_BUTTONS,
  actionForAppButton,
  buildActionApiBindings,
  buildActionCliBindings,
  buildActionMcpBindings,
  confirmAction,
  createInMemoryActionBackend,
  dispatchAction,
  getActionDefinition,
  proposeCommandActions,
  runActionAgentJob,
} from '../src/index.js';
import type {
  ActionAgentJobPayload,
  ActionAgentPlan,
  ActionAgentRunner,
  ActionAgentTarget,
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
  queued: ActionAgentJobPayload[];
  events: ActionStreamEvent[];
  target: ActionAgentTarget;
} {
  const store = new InMemoryActionStore();
  const { backend, state } = createInMemoryActionBackend();
  const queued: ActionAgentJobPayload[] = [];
  const events: ActionStreamEvent[] = [];
  const target: ActionAgentTarget = {
    adapter: 'fake',
    model: 'fake-model',
    account: 'fake-account',
    maxSeconds: 30,
    jobRole: 'triage',
    sandboxDir: 'sandbox',
    bundle: {
      skill: '',
      playbook: '',
      preset: '',
      examples: [],
      notes: [],
      stills: [],
      findings: [],
    },
  };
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
    resolveAgentTarget: () => target,
    onEvent: (event) => {
      events.push(event);
    },
    createId: () => {
      nextId += 1;
      return `id-${String(nextId)}`;
    },
    now: () => '2026-12-14T10:00:00.000Z',
  };
  return { ports, store, state, queued, events, target };
}

/**
 * Button test id prefixes that only move local view state (playback,
 * seeking, layer preview, paging, draft editing and reloads). Every
 * other `<button>` id in the app must resolve to a registry action.
 */
const LOCAL_ONLY_BUTTON_PREFIXES = [
  'player-',
  'read-sheet-',
  'lane-toggle-',
  'lane-mute-',
  'lane-solo-',
  'lane-item-',
  'safe-zone-',
  'timeline-',
  'cue-select-',
  'look-still-',
  'rough-segment-',
  'rough-shot-',
  'rough-cut-frame-',
  'final-still-',
  'final-judge-problem-',
  'version-diff-',
];

/** Exact local-only button ids: navigation, reloads and draft-state edits. */
const LOCAL_ONLY_BUTTONS = new Set([
  'sign-in-submit',
  'station-next',
  'note-mark',
  'upload-pause',
  'caption-edit',
  'caption-cancel-edit',
  'caption-highlight-add',
  'caption-highlight-remove',
  'look-grade-before',
  'look-grade-after',
  'final-cover-open',
  'script-add-line',
  'script-remove-line',
  'issue-near-duplicate-select',
]);

/**
 * Button test id prefixes for generic Action Center controls that operate on
 * an already-proposed action row (for example `POST /api/actions/:id/confirm`),
 * rather than mapping 1-to-1 to one fixed action name in `ACTION_REGISTRY`.
 */
const ACTION_CONTROL_BUTTON_PREFIXES = ['action-confirm-'];

/**
 * Tells whether one app button id only moves local view state or is a
 * generic Action Center control for an already-proposed action.
 *
 * @param id - Button test id from the app source.
 * @returns True when the button does not map 1-to-1 to a single registry action.
 */
function isLocalOnlyButton(id: string): boolean {
  return (
    id.endsWith('-retry') ||
    id.endsWith('-seek') ||
    LOCAL_ONLY_BUTTONS.has(id) ||
    LOCAL_ONLY_BUTTON_PREFIXES.some((prefix) => id.startsWith(prefix)) ||
    ACTION_CONTROL_BUTTON_PREFIXES.some((prefix) => id.startsWith(prefix))
  );
}

/**
 * Collects every `<button>` test id in the app source, normalizing
 * per-row template ids to their prefix before the first interpolation.
 *
 * @returns The button ids the app renders.
 */
function appButtonIds(): string[] {
  const appSrc = join(dirname(fileURLToPath(import.meta.url)), '../../app/src');
  const ids = new Set<string>();
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(path);
      } else if (entry.name.endsWith('.tsx')) {
        const source = readFileSync(path, 'utf8');
        for (const match of source.matchAll(
          /<button[^>]*?data-testid=(?:"([^"]+)"|\{`([^`$]+)(?:\$\{[^`]*`)?\})/gsu,
        )) {
          const id = match[1] ?? match[2];
          if (id !== undefined && id !== '') {
            ids.add(id);
          }
        }
      }
    }
  };
  visit(appSrc);
  return [...ids].sort();
}

/**
 * Dispatches one action and narrows the outcome to the done shape. A
 * queued agent action is claimed and run the way the agent pool worker
 * does, so the test sees the finished row.
 *
 * @param request - Action request to dispatch.
 * @param ports - Service ports from a harness.
 * @param queue - Queued payloads from the same harness.
 * @returns The finished outcome.
 */
async function dispatchDone(
  request: ActionRequest,
  ports: ActionServicePorts,
  queue: ActionAgentJobPayload[] = [],
): Promise<Extract<ActionDispatchOutcome, { status: 'done' }>> {
  const outcome = await dispatchAction(request, ports);
  if (outcome.status === 'queued') {
    const payload = queue.at(-1);
    if (payload === undefined) {
      throw new Error('queued agent action without a payload');
    }
    const run = await runActionAgentJob(payload, ports);
    expect(run.status).toBe('done');
    if (run.status !== 'done') {
      throw new Error(`expected done, got ${run.status}`);
    }
    return run;
  }
  expect(outcome.status).toBe('done');
  if (outcome.status !== 'done') {
    throw new Error(`expected done, got ${outcome.status}`);
  }
  return outcome;
}

/**
 * Runs one call and returns the CutwrightError finding code it threw.
 *
 * @param run - Call expected to throw a CutwrightError.
 * @returns The finding code.
 */
async function thrownCode(run: () => Promise<unknown>): Promise<string> {
  try {
    await run();
  } catch (error) {
    if (error instanceof CutwrightError) {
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

  it('maps every mutating P10 app button to a registry action', () => {
    // The shared constant is the source of truth the app reads, so this
    // enumerates it instead of a hand-picked subset.
    expect(P10_APP_BUTTONS.length).toBeGreaterThan(20);
    const ids = new Set(P10_APP_BUTTONS.map((entry) => entry.button));
    expect(ids.size).toBe(P10_APP_BUTTONS.length);
    for (const entry of P10_APP_BUTTONS) {
      const resolved = actionForAppButton(entry.button.replace(/\*$/, '1'));
      expect(resolved, entry.button).toBe(entry.action);
      expect(getActionDefinition(entry.action), entry.action).toBeDefined();
    }
    for (const [button, action] of Object.entries(APP_BUTTON_ACTIONS)) {
      expect(ACTION_APP_BUTTONS[button], button).toBe(action);
      expect(getActionDefinition(action), action).toBeDefined();
    }
    // The ids the P10 app renders, including per-row families, resolve to
    // the registry names (fix round finding 3).
    const expected: Record<string, string> = {
      'project-add-member': 'add-project-member',
      'caption-save': 'fix-caption-word',
      'take-use': 'pick-take',
      'take-agent-pick': 'pick-take',
      'rough-nudge-left-1': 'nudge-cut',
      'cue-toggle-1': 'toggle-cue',
      'version-undo-1': 'undo-version',
      'caption-merge': 'merge-captions',
      'caption-split': 'split-caption',
      'format-ask-agent': 'propose-format-change',
      'job-cancel': 'cancel-job',
      'final-note-submit': 'add-note',
      'take-line-note-add': 'add-note',
    };
    for (const [button, action] of Object.entries(expected)) {
      expect(actionForAppButton(button), button).toBe(action);
    }
    // Local-only controls stay unmapped.
    expect(actionForAppButton('player-play-pause')).toBeUndefined();
    expect(actionForAppButton('lane-toggle-captions')).toBeUndefined();
  });

  it('maps every mutating button the app source renders', () => {
    // Derived from the app source, not a hand-picked list: a new
    // mutating button fails here until it maps to a registry action
    // (or is classified local-only above, with a reason in its name).
    const ids = appButtonIds();
    expect(ids.length).toBeGreaterThan(10);
    const unmapped: string[] = [];
    for (const id of ids) {
      if (isLocalOnlyButton(id)) {
        continue;
      }
      const resolved = actionForAppButton(id.endsWith('-') ? `${id}1` : id);
      if (resolved === undefined) {
        unmapped.push(id);
      } else {
        expect(getActionDefinition(resolved), id).toBeDefined();
      }
    }
    expect(unmapped).toEqual([]);
  });

  it('binds every action to an unambiguous route of the frozen §12 table', () => {
    // The frozen families of plan/architecture.md section 12, with each
    // `:id`/`:name` placeholder matched as one path segment.
    const families = [
      'POST /api/projects',
      'GET /api/projects',
      'POST /api/projects/:id/members',
      'POST /api/edits',
      'GET /api/edits',
      'POST /api/stations/:id/hold',
      'POST /api/stations/:id/release',
      'POST /api/stations/:id/approve',
      'POST /api/stations/:id/request-changes',
      'POST /api/stations/:id/redo',
      'POST /api/stations/:id/direct-change',
      'POST /api/stations/:id/notes',
      'POST /api/uploads',
      'POST /api/jobs/:id/cancel',
      'POST /api/issues/:id/verdict',
      'POST /api/issue-events',
      'POST /api/feedback-events',
      'POST /api/proposals',
      'POST /api/proposals/:id/decide',
      'POST /api/formats',
      'POST /api/formats/:id/versions',
      'POST /api/versions/:id/undo',
      'POST /api/actions/:name',
    ];
    // Every dedicated frozen route has one synchronous owner; a different
    // action claiming it is a contract collision like new-project on
    // POST /api/projects would have been.
    const frozenRouteOwners: Readonly<Record<string, string>> = {
      'POST /api/projects': 'create-project',
      'POST /api/projects/:id/members': 'add-project-member',
      'POST /api/edits': 'create-edit',
      'POST /api/stations/:id/hold': 'hold-station',
      'POST /api/stations/:id/release': 'release-station',
      'POST /api/stations/:id/approve': 'approve-station',
      'POST /api/stations/:id/request-changes': 'request-changes',
      'POST /api/stations/:id/redo': 'redo-station',
      'POST /api/stations/:id/notes': 'add-note',
      'POST /api/uploads': 'register-upload',
      'POST /api/jobs/:id/cancel': 'cancel-job',
      'POST /api/issues/:id/verdict': 'issue-verdict',
      'POST /api/issue-events': 'record-issue-event',
      'POST /api/feedback-events': 'record-feedback-event',
      'POST /api/proposals': 'create-proposal',
      'POST /api/proposals/:id/decide': 'decide-proposal',
      'POST /api/formats': 'create-format',
      'POST /api/formats/:id/versions': 'save-format-version',
      'POST /api/versions/:id/undo': 'undo-version',
    };
    const matchers = families.map((family) => {
      const [method, path] = family.split(' ') as [string, string];
      const pattern = new RegExp(
        `^${path
          .split('/')
          .map((segment) => (segment.startsWith(':') ? '[^/]+' : segment))
          .join('\\/')}$`,
        'u',
      );
      return { method, pattern };
    });
    const bindings = buildActionApiBindings();
    const seen = new Set<string>();
    for (const binding of bindings) {
      const key = `${binding.method} ${binding.path}`;
      expect(seen.has(key), `duplicate route ${key}`).toBe(false);
      seen.add(key);
      expect(
        matchers.some(
          (matcher) => matcher.method === binding.method && matcher.pattern.test(binding.path),
        ),
        `${binding.action} uses ${key}`,
      ).toBe(true);
      expect(typeof binding.schema.safeParse, binding.action).toBe('function');
      if (binding.path.startsWith('/api/actions/')) {
        expect(binding.path, `${binding.action} generic route`).toBe(
          `/api/actions/${binding.action}`,
        );
      } else {
        expect(frozenRouteOwners[key], `${binding.action} collides at ${key}`).toBe(binding.action);
      }
    }
    for (const [routeKey, action] of Object.entries(frozenRouteOwners)) {
      const [method, path] = routeKey.split(' ') as [string, string];
      const binding = bindings.find(
        (candidate) => candidate.method === method && candidate.path === path,
      );
      expect(binding?.action, `${routeKey} owner`).toBe(action);
    }
    const actionRoute = bindings.find((binding) => binding.action === 'delete-edit');
    expect(actionRoute?.method).toBe('POST');
    expect(actionRoute?.path).toBe('/api/actions/delete-edit');
    expect(bindings.find((binding) => binding.action === 'set-priority')?.path).toBe(
      '/api/actions/set-priority',
    );
    expect(bindings.find((binding) => binding.action === 'update-project')?.path).toBe(
      '/api/actions/update-project',
    );
    expect(bindings.find((binding) => binding.action === 'add-note')?.path).toBe(
      '/api/stations/:id/notes',
    );
    expect(bindings.find((binding) => binding.action === 'create-project')?.path).toBe(
      '/api/projects',
    );
    expect(bindings.find((binding) => binding.action === 'new-project')?.path).toBe(
      '/api/actions/new-project',
    );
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

  it('refuses an invalid preset at the boundary for every format action', async () => {
    const { ports } = makeHarness();
    const invalidPreset = { version: 1, format: { fps: 'thirty' } };
    const requests: ActionRequest[] = [
      {
        name: 'create-format',
        input: { creatorId: 'c1', kind: 'story', preset: invalidPreset },
        actor: 'user:owner-1',
        role: 'owner',
      },
      {
        name: 'save-format-version',
        input: { formatId: 'f1', preset: invalidPreset, reason: 'Bad preset.' },
        actor: 'user:owner-1',
        role: 'owner',
      },
      {
        name: 'add-format',
        input: { creatorId: 'c1', kind: 'story', preset: invalidPreset },
        actor: 'user:owner-1',
        role: 'owner',
      },
    ];
    for (const request of requests) {
      expect(await thrownCode(() => dispatchAction(request, ports)), request.name).toBe('CR-E9351');
    }
  });

  it('preserves omitted format fields when a version is saved partially', async () => {
    const { ports, state } = makeHarness();
    const created = await dispatchDone(
      {
        name: 'create-format',
        input: {
          creatorId: 'c1',
          kind: 'story',
          preset: { version: 1, format: { fps: 30 } },
          playbook: 'Open on the face.',
          rubric: 'Clear story.',
          stations: ['script', 'final'],
          reason: 'Initial format.',
        },
        actor: 'user:owner-1',
        role: 'owner',
      },
      ports,
    );
    const formatId = (created.action.result as { formatId: string }).formatId;
    const saved = await dispatchDone(
      {
        name: 'save-format-version',
        // Only the preset and reason: the playbook, rubric and stations
        // must survive from the current version.
        input: { formatId, preset: { version: 1, format: { fps: 24 } }, reason: 'Lower fps.' },
        actor: 'user:owner-1',
        role: 'owner',
      },
      ports,
    );
    const versionId = (saved.action.result as { versionId: string }).versionId;
    const data = state.versions.get(versionId)?.data as {
      preset: { format?: { fps?: number } };
      playbook: string;
      rubric: string;
      stations: string[];
    };
    expect(data.preset.format?.fps).toBe(24);
    expect(data.playbook).toBe('Open on the face.');
    expect(data.rubric).toBe('Clear story.');
    expect(data.stations).toEqual(['script', 'final']);
  });

  it('moves an edit to the end when no target is given and keeps orders unique', async () => {
    const { ports, state } = makeHarness();
    const created: string[] = [];
    for (const title of ['Reel 1', 'Reel 2', 'Reel 3']) {
      const done = await dispatchDone(
        {
          name: 'create-edit',
          input: { projectId: 'p1', formatId: 'f1', title },
          actor: 'user:owner-1',
          role: 'owner',
        },
        ports,
      );
      created.push((done.action.result as { editId: string }).editId);
    }
    const [first] = created;
    if (first === undefined) {
      return;
    }
    const moved = await dispatchDone(
      {
        name: 'move-edit',
        input: { editId: first },
        actor: 'user:owner-1',
        role: 'owner',
      },
      ports,
    );
    const orders = [...state.edits.values()]
      .sort((left, right) => left.order - right.order)
      .map((edit) => edit.order);
    expect(orders).toEqual([1, 2, 3]);
    expect(Math.max(...orders)).toBe(3);
    expect(state.edits.get(first)?.order).toBe(3);
    // beforeEditId: null means the same as omitted.
    const movedAgain = await dispatchDone(
      {
        name: 'move-edit',
        input: { editId: first, beforeEditId: null },
        actor: 'user:owner-1',
        role: 'owner',
      },
      ports,
    );
    expect(movedAgain.action.state).toBe('done');
    // Moving before the last edit puts it at position 2.
    const last = created[2];
    if (last !== undefined) {
      await dispatchDone(
        {
          name: 'move-edit',
          input: { editId: first, beforeEditId: last },
          actor: 'user:owner-1',
          role: 'owner',
        },
        ports,
      );
      expect(state.edits.get(first)?.order).toBe(2);
      const unique = new Set([...state.edits.values()].map((edit) => edit.order));
      expect(unique.size).toBe(3);
    }
    expect(moved.action.state).toBe('done');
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

  it('prefers an edit title over an earlier id that only contains the number', () => {
    const proposals = proposeCommandActions('make reel 16 urgent and move reel 16 before 17', {
      edits: [
        {
          id: 'c0ffee16-aaaa-4bbb-8ccc-123456789abc',
          title: 'Unrelated shoot',
          projectId: 'project-wrong',
        },
        { id: 'edit-16', title: 'reel 16', projectId: 'project-16' },
        { id: 'edit-17', title: 'reel 17', projectId: 'project-17' },
      ],
    });
    expect(proposals).toEqual([
      {
        action: 'set-priority',
        input: { projectId: 'project-16', priority: 'urgent' },
        requiresConfirmation: false,
      },
      {
        action: 'move-edit',
        input: { editId: 'edit-16', beforeEditId: 'edit-17' },
        requiresConfirmation: false,
      },
    ]);
  });

  it('resolves an explicit numeric edit id when no title matches', () => {
    const proposals = proposeCommandActions('make reel 16 urgent', {
      edits: [{ id: 'edit-16', title: 'Shoot intro', projectId: 'project-16' }],
    });
    expect(proposals).toHaveLength(1);
    expect(proposals[0]?.input).toEqual({ projectId: 'project-16', priority: 'urgent' });
  });

  it('runs every registry action with a sample input to prove the handlers are wired', async () => {
    const sampleInputs: Record<string, Record<string, unknown>> = {
      'pick-take': { stationId: 's1', line: 'L1', take: 'T1' },
      'fix-caption-word': { stationId: 's1', caption: 'C1', text: 'Fixed.' },
      'nudge-cut': { stationId: 's1', cut: 'cut-1', frames: -2 },
      'toggle-cue': { stationId: 's1', cue: 'cue-1', enabled: true },
      'merge-captions': { stationId: 's1', captions: ['c1', 'c2'] },
      'split-caption': { stationId: 's1', caption: 'c1', frame: 12 },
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
      'propose-format-change': { formatId: 'f1' },
      'make-story-versions': { editId: 'e1', count: 2 },
      'fix-judge-problems': { stationId: 's1' },
      'import-shoots': { projectId: 'p1' },
    };
    expect(Object.keys(sampleInputs).sort()).toEqual(
      ACTION_REGISTRY.map((definition) => definition.name).sort(),
    );
    for (const definition of ACTION_REGISTRY) {
      const harness = makeHarness();
      let input = sampleInputs[definition.name];
      if (definition.name === 'undo-version') {
        // Undo needs a current version with a parent; write two first.
        const format = await dispatchDone(
          {
            name: 'create-format',
            input: { creatorId: 'c1', kind: 'story', reason: 'First.' },
            actor: 'user:owner-1',
            role: 'owner',
          },
          harness.ports,
          harness.queued,
        );
        const formatId = (format.action.result as { formatId: string }).formatId;
        const second = await dispatchDone(
          {
            name: 'save-format-version',
            input: { formatId, reason: 'Second.' },
            actor: 'user:owner-1',
            role: 'owner',
          },
          harness.ports,
          harness.queued,
        );
        input = { versionId: (second.action.result as { versionId: string }).versionId };
      }
      const outcome = await dispatchDone(
        {
          name: definition.name,
          input,
          actor: 'user:owner-1',
          role: 'owner',
          confirmed: true,
        },
        harness.ports,
        harness.queued,
      );
      expect(outcome.action.state, definition.name).toBe('done');
    }
  });

  it('maps the format ask-agent button to an existing-format action', () => {
    expect(actionForAppButton('format-ask-agent')).toBe('propose-format-change');
    const definition = actionNamed('propose-format-change');
    expect(definition.mode).toBe('agent');
    expect(definition.schema.safeParse({}).success).toBe(false);
    expect(definition.schema.safeParse({ creatorId: 'c1', kind: 'story' }).success).toBe(false);
    expect(definition.schema.safeParse({ formatId: 'f1' }).success).toBe(true);
  });

  it('refuses a feedback range whose end is not after its start', async () => {
    const { ports, state } = makeHarness();
    for (const range of [
      { start: 10, end: 5 },
      { start: 10, end: 10 },
    ]) {
      expect(
        await thrownCode(() =>
          dispatchAction(
            {
              name: 'record-feedback-event',
              input: { kind: 'note', text: 'Soften the cut.', range },
              actor: 'user:operator-1',
              role: 'operator',
            },
            ports,
          ),
        ),
      ).toBe('CR-E9351');
    }
    expect(state.feedbackEvents).toHaveLength(0);
    const saved = await dispatchDone(
      {
        name: 'record-feedback-event',
        input: { kind: 'note', text: 'Soften the cut.', range: { start: 10, end: 11 } },
        actor: 'user:operator-1',
        role: 'operator',
      },
      ports,
    );
    expect(saved.action.state).toBe('done');
    expect(state.feedbackEvents[0]?.range).toEqual({ start: 10, end: 11 });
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
