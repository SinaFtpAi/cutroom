import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CutwrightError } from '@cutwright/core';
import type { AgentJobBundle } from '@cutwright/core';
import { describe, expect, it } from 'vitest';

import { buildAgentJob, createFakeAdapter } from '../../agents/src/index.js';
import {
  ActionAgentPlanSchema,
  InMemoryActionStore,
  confirmAction,
  createInMemoryActionBackend,
  dispatchAction,
  runActionAgentJob,
} from '../src/index.js';
import type {
  ActionAgentJobPayload,
  ActionAgentPlan,
  ActionAgentRunner,
  ActionAgentRunnerRequest,
  ActionAgentTarget,
  ActionDispatchOutcome,
  ActionServicePorts,
  ActionStreamEvent,
} from '../src/index.js';

/**
 * Runs a real scripted action plan through the deterministic fake adapter:
 * the adapter writes `action-plan.json` inside its sandbox exactly as a
 * real agent writes its output, and this runner reads that file and feeds
 * it back through the action registry's scoped invoker. The ladder
 * target, role, model and account all come from the queued payload, so
 * the runner invents nothing.
 *
 * @param planFor - Builds the plan the fake fixture writes for a request.
 * @returns A runner driving the fake adapter end to end.
 */
function fakeAdapterRunner(
  planFor: (request: ActionAgentRunnerRequest) => ActionAgentPlan,
): ActionAgentRunner {
  return async (request, signal) => {
    const root = await mkdtemp(join(tmpdir(), 'cutwright-action-agent-'));
    try {
      const sandboxDir = join(root, 'sandbox');
      await mkdir(sandboxDir, { recursive: true });
      const plan = planFor(request);
      const scenarioPath = join(root, 'scenario.yaml');
      const writePlan = JSON.stringify(JSON.stringify(plan));
      await writeFile(
        scenarioPath,
        `summary: 'Fake action agent ran.'\ntokensIn: 21\ntokensOut: 9\nchanges:\n  - path: action-plan.json\n    write: ${writePlan}\n`,
        'utf8',
      );
      const adapter = createFakeAdapter({ scenarioPath });
      const job = buildAgentJob({
        id: request.job.runId,
        role: request.job.jobRole,
        sandboxDir,
        bundle: {
          skill: '',
          playbook: '',
          preset: '',
          examples: [],
          notes: [],
          stills: [],
          findings: [],
        },
        model: request.job.model,
        account: request.job.account ?? 'fake-account',
        maxSeconds: request.job.maxSeconds,
      });
      const result = await adapter.run(job, signal ?? new AbortController().signal);
      expect(result.outcome).toBe('changed');
      const produced = ActionAgentPlanSchema.parse(
        JSON.parse(await readFile(join(sandboxDir, 'action-plan.json'), 'utf8')) as unknown,
      );
      await request.announcePlan(produced);
      request.progress({
        stage: 'plan',
        done: 0,
        total: produced.steps.length,
        message: 'Plan ready.',
      });
      for (let index = 0; index < produced.steps.length; index += 1) {
        const step = produced.steps[index];
        if (step === undefined) {
          continue;
        }
        await request.invokeAction(step.action, step.input);
        request.progress({
          stage: 'step',
          done: index + 1,
          total: produced.steps.length,
          message: `Ran ${step.action}.`,
        });
      }
      return {
        summary: result.summary,
        seconds: 0.2,
        ...(result.tokensIn === undefined ? {} : { tokensIn: result.tokensIn }),
        ...(result.tokensOut === undefined ? {} : { tokensOut: result.tokensOut }),
      };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };
}

/**
 * Builds a recording harness for agent actions.
 *
 * @param runAgentAction - Runner driving the agent step.
 * @returns Ports, recorded side effects and the resolved target.
 */
function makeHarness(runAgentAction: ActionAgentRunner): {
  ports: ActionServicePorts;
  store: InMemoryActionStore;
  state: ReturnType<typeof createInMemoryActionBackend>['state'];
  queuePayloads: ActionAgentJobPayload[];
  events: ActionStreamEvent[];
  target: ActionAgentTarget;
} {
  const store = new InMemoryActionStore();
  const { backend, state } = createInMemoryActionBackend();
  const queuePayloads: ActionAgentJobPayload[] = [];
  const events: ActionStreamEvent[] = [];
  const target: ActionAgentTarget = {
    adapter: 'fake',
    model: 'fake-model',
    account: 'fake-account',
    maxSeconds: 30,
    jobRole: 'triage',
    sandboxDir: mkdtempSync(join(tmpdir(), 'cutwright-action-target-')),
    bundle: {
      skill: 'skills/cutwright-actions/SKILL.md',
      playbook: 'playbook.md',
      preset: 'preset.yaml',
      examples: [],
      notes: [],
      stills: [],
      findings: [],
    },
  };
  let nextId = 0;
  const ports: ActionServicePorts = {
    store,
    backend,
    queue: {
      enqueueAgentJob: (payload) => {
        queuePayloads.push(payload);
        return Promise.resolve({ jobId: `job-${String(queuePayloads.length)}` });
      },
    },
    runAgentAction: runAgentAction,
    resolveAgentTarget: () => target,
    onEvent: (event) => {
      events.push(event);
    },
    createId: () => {
      nextId += 1;
      return `id-${String(nextId)}`;
    },
    now: () => '2026-12-14T11:00:00.000Z',
  };
  return { ports, store, state, queuePayloads, events, target };
}

/**
 * Dispatches one agent action and runs the queued job the way the agent
 * pool worker does.
 *
 * @param request - Action request to dispatch.
 * @param harness - Harness whose queue payload and ports the worker uses.
 * @returns The worker's outcome.
 */
async function dispatchAndRun(
  request: Parameters<typeof dispatchAction>[0],
  harness: ReturnType<typeof makeHarness>,
): Promise<ActionDispatchOutcome> {
  const dispatched = await dispatchAction(request, harness.ports);
  expect(dispatched.status).toBe('queued');
  const payload = harness.queuePayloads.at(-1);
  expect(payload).toBeDefined();
  if (payload === undefined) {
    throw new Error('missing queued payload');
  }
  return runActionAgentJob(payload, harness.ports);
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

describe('agent actions (P12.08)', () => {
  it('creates a project end to end through the fake adapter', async () => {
    const runner = fakeAdapterRunner((request) => ({
      summary: 'Create the requested project.',
      steps: [
        {
          action: 'create-project',
          input: {
            name: request.input.name,
            priority: request.input.priority ?? 'normal',
          },
        },
      ],
    }));
    const harness = makeHarness(runner);
    const { store, state, queuePayloads, events, target } = harness;
    const outcome = await dispatchAndRun(
      {
        name: 'new-project',
        input: { name: 'Demo Series', priority: 'high' },
        actor: 'user:owner-1',
        role: 'owner',
      },
      harness,
    );
    expect(outcome.status).toBe('done');
    if (outcome.status !== 'done') {
      return;
    }
    expect(queuePayloads).toHaveLength(1);
    const payload = queuePayloads[0];
    // The payload carries the resolved ladder target and job role, so a
    // worker never invents a model, account or role.
    expect(payload).toMatchObject({
      pool: 'agent',
      kind: 'action-agent',
      action: 'new-project',
      actor: 'user:owner-1',
      projectRole: 'owner',
      adapter: 'fake',
      model: 'fake-model',
      account: 'fake-account',
      maxSeconds: 30,
      jobRole: 'triage',
      sandboxDir: target.sandboxDir,
      bundle: target.bundle,
    });
    expect(payload?.allowedActions).toContain('create-project');
    expect(payload?.allowedActions).not.toContain('approve-station');
    expect(outcome.action.mode).toBe('agent');
    expect(outcome.action.state).toBe('done');
    expect(outcome.action.plan?.steps.map((step) => step.action)).toEqual(['create-project']);
    const result = outcome.action.result as {
      summary: string;
      steps: { action: string; actionId: string; result: { projectId: string } }[];
      versions: unknown[];
      output: { projectId: string };
    };
    expect(result.output.projectId).toBeTruthy();
    expect(result.steps[0]?.actionId).toBeTruthy();
    expect(state.projects.get(result.output.projectId)?.name).toBe('Demo Series');
    expect(state.projects.get(result.output.projectId)?.priority).toBe('high');
    const planIndex = events.findIndex((event) => event.type === 'action.plan');
    const progressIndex = events.findIndex((event) => event.type === 'action.progress');
    expect(planIndex).toBeGreaterThanOrEqual(0);
    expect(progressIndex).toBeGreaterThan(planIndex);
    const child = [...store.records.values()].find((record) => record.name === 'create-project');
    expect(child?.actor).toBe(`agent:${payload?.runId ?? ''}`);
    expect(child?.state).toBe('done');
  });

  it('queues an agent action and leaves it for the worker to claim', async () => {
    const harness = makeHarness(fakeAdapterRunner(() => ({ summary: 'Empty.', steps: [] })));
    const dispatched = await dispatchAction(
      {
        name: 'new-project',
        input: { name: 'Demo' },
        actor: 'user:owner-1',
        role: 'owner',
      },
      harness.ports,
    );
    expect(dispatched.status).toBe('queued');
    if (dispatched.status !== 'queued') {
      return;
    }
    expect(dispatched.jobId).toBe('job-1');
    expect(dispatched.action.agentRunId).toBeTruthy();
    expect(harness.store.records.get(dispatched.action.id)?.state).toBe('queued');
    // Nothing ran before the worker claimed the job.
    expect(harness.state.projects.size).toBe(0);
    const payload = harness.queuePayloads[0];
    expect(payload).toBeDefined();
    if (payload === undefined) {
      return;
    }
    const run = await runActionAgentJob(payload, harness.ports);
    expect(run.status).toBe('done');
    expect(harness.store.records.get(dispatched.action.id)?.state).toBe('done');
    // Claiming the same job twice is refused as an execution-state error,
    // not a confirmation error.
    expect(await thrownCode(() => runActionAgentJob(payload, harness.ports))).toBe('CR-E9356');
  });

  it('persists the queued row before resolving the target so a resolver failure marks it failed', async () => {
    const harness = makeHarness(fakeAdapterRunner(() => ({ summary: 'Unused.', steps: [] })));
    const created: string[] = [];
    const baseStore = harness.store;
    // Production update refuses a missing row; this store keeps that shape
    // so the resolver-failure path proves create ran first.
    harness.ports.store = {
      create: (record) => {
        created.push(record.id);
        return baseStore.create(record);
      },
      update: (record) => {
        if (!created.includes(record.id)) {
          return Promise.reject(new Error(`Action ${record.id} was updated before create.`));
        }
        return baseStore.update(record);
      },
      get: (id) => baseStore.get(id),
      findByAgentRunId: (runId) => baseStore.findByAgentRunId(runId),
    };
    harness.ports.resolveAgentTarget = () => Promise.reject(new Error('no agent ladder'));
    expect(
      await thrownCode(() =>
        dispatchAction(
          {
            name: 'new-project',
            input: { name: 'Demo' },
            actor: 'user:owner-1',
            role: 'owner',
          },
          harness.ports,
        ),
      ),
    ).toBe('CR-E9356');
    expect(created).toHaveLength(1);
    const failed = baseStore.records.get(created[0] ?? '');
    expect(failed?.state).toBe('failed');
    expect(failed?.result).toMatchObject({ code: 'CR-E9356' });
    expect(
      harness.events.some(
        (event) => event.type === 'action.changed' && event.action.state === 'failed',
      ),
    ).toBe(true);
  });

  it('carries the core agent job bundle type on the resolved target', () => {
    const harness = makeHarness(fakeAdapterRunner(() => ({ summary: 'Empty.', steps: [] })));
    const bundle: AgentJobBundle = harness.target.bundle;
    expect(bundle.notes).toEqual([]);
    expect(bundle.findings).toEqual([]);
  });

  it('adds a format with a version reason and undoes it by writing a new version', async () => {
    const runner = fakeAdapterRunner(() => ({
      summary: 'Add a story format.',
      steps: [
        {
          action: 'create-format',
          input: {
            creatorId: 'creator-1',
            kind: 'story',
            preset: { version: 1, format: { fps: 30 } },
            playbook: 'Open on the face.',
            rubric: 'Clear story.',
            stations: ['script', 'final'],
            reason: 'Added a story format for the demo creator.',
          },
        },
      ],
    }));
    const harness = makeHarness(runner);
    const outcome = await dispatchAndRun(
      {
        name: 'add-format',
        input: { creatorId: 'creator-1', kind: 'story' },
        actor: 'user:owner-1',
        role: 'owner',
      },
      harness,
    );
    expect(outcome.status).toBe('done');
    if (outcome.status !== 'done') {
      return;
    }
    const result = outcome.action.result as {
      versions: { versionId: string; reason: string; undoable: boolean; author: string }[];
      output: { formatId: string; versionId: string };
    };
    expect(result.versions).toHaveLength(1);
    expect(result.versions[0]).toMatchObject({
      reason: 'Added a story format for the demo creator.',
      undoable: true,
    });
    expect(result.versions[0]?.author).toMatch(/^agent:/);
    const formatId = result.output.formatId;
    const firstVersionId = result.output.versionId;
    expect(harness.state.formats.get(formatId)?.currentVersionId).toBe(firstVersionId);

    const second = await dispatchAction(
      {
        name: 'save-format-version',
        input: { formatId, playbook: 'Open on the hands.', reason: 'Tuned the playbook.' },
        actor: 'user:owner-1',
        role: 'owner',
      },
      harness.ports,
    );
    expect(second.status).toBe('done');
    if (second.status !== 'done') {
      return;
    }
    const secondVersionId = (second.action.result as { versionId: string }).versionId;
    const undone = await dispatchAction(
      {
        name: 'undo-version',
        input: { versionId: secondVersionId },
        actor: 'user:owner-1',
        role: 'owner',
      },
      harness.ports,
    );
    expect(undone.status).toBe('done');
    if (undone.status !== 'done') {
      return;
    }
    const undoResult = undone.action.result as {
      undone: boolean;
      versionId: string;
      currentVersionId: string;
    };
    expect(undoResult).toMatchObject({ undone: true, versionId: secondVersionId });
    // History is never rewritten: the undone version row stays untouched,
    // and a third version equal to its parent becomes current.
    const restored = harness.state.versions.get(undoResult.currentVersionId);
    expect(restored?.parentVersionId).toBe(secondVersionId);
    expect(restored?.reason).toBe(`Undo of version ${secondVersionId}.`);
    expect(harness.state.formats.get(formatId)?.currentVersionId).toBe(restored?.id);
    expect(restored?.data).toEqual(harness.state.versions.get(firstVersionId)?.data);
    expect(harness.state.versions.size).toBe(3);
  });

  it('proposes a change to an existing format instead of creating a new one', async () => {
    const runner = fakeAdapterRunner((request) => ({
      summary: 'Tune the playbook of the existing format.',
      steps: [
        {
          action: 'save-format-version',
          input: {
            formatId: request.input.formatId,
            playbook: 'Open on the hands.',
            reason: 'Agent proposal from the format page.',
          },
        },
      ],
    }));
    const harness = makeHarness(runner);
    const created = await dispatchAction(
      {
        name: 'create-format',
        input: { creatorId: 'creator-1', kind: 'story', reason: 'First.' },
        actor: 'user:owner-1',
        role: 'owner',
      },
      harness.ports,
    );
    expect(created.status).toBe('done');
    if (created.status !== 'done') {
      return;
    }
    const formatId = (created.action.result as { formatId: string }).formatId;
    const outcome = await dispatchAndRun(
      {
        name: 'propose-format-change',
        input: { formatId, request: 'Tune the opening.' },
        actor: 'user:owner-1',
        role: 'owner',
      },
      harness,
    );
    expect(outcome.status).toBe('done');
    expect(harness.state.formats.size).toBe(1);
    expect(harness.state.versions.size).toBe(2);
    const current = harness.state.formats.get(formatId)?.currentVersionId;
    expect(harness.state.versions.get(current ?? '')?.reason).toBe(
      'Agent proposal from the format page.',
    );
  });

  it('refuses to undo a missing, root or non-current version', async () => {
    const harness = makeHarness(fakeAdapterRunner(() => ({ summary: 'Empty.', steps: [] })));
    const { ports } = harness;
    const created = await dispatchAction(
      {
        name: 'create-format',
        input: { creatorId: 'creator-1', kind: 'story', reason: 'First.' },
        actor: 'user:owner-1',
        role: 'owner',
      },
      ports,
    );
    expect(created.status).toBe('done');
    if (created.status !== 'done') {
      return;
    }
    const firstId = (created.action.result as { versionId: string }).versionId;
    expect(
      await thrownCode(() =>
        dispatchAction(
          {
            name: 'undo-version',
            input: { versionId: 'missing' },
            actor: 'user:owner-1',
            role: 'owner',
          },
          ports,
        ),
      ),
    ).toBe('CR-E9356');
    // The first version has no parent to restore.
    expect(
      await thrownCode(() =>
        dispatchAction(
          {
            name: 'undo-version',
            input: { versionId: firstId },
            actor: 'user:owner-1',
            role: 'owner',
          },
          ports,
        ),
      ),
    ).toBe('CR-E9356');
    const second = await dispatchAction(
      {
        name: 'save-format-version',
        input: {
          formatId: (created.action.result as { formatId: string }).formatId,
          reason: 'Second.',
        },
        actor: 'user:owner-1',
        role: 'owner',
      },
      ports,
    );
    expect(second.status).toBe('done');
    // `firstId` is no longer current.
    expect(
      await thrownCode(() =>
        dispatchAction(
          {
            name: 'undo-version',
            input: { versionId: firstId },
            actor: 'user:owner-1',
            role: 'owner',
          },
          ports,
        ),
      ),
    ).toBe('CR-E9356');
  });

  it('makes story versions with reasons and fixes judge problems through plans', async () => {
    const storyRunner: ActionAgentRunner = async (request) => {
      const count = Number(request.input.count);
      const editId = String(request.input.editId);
      const plan: ActionAgentPlan = {
        summary: `Make ${String(count)} story versions.`,
        steps: Array.from({ length: count }, (_, index) => ({
          action: 'write-edit-version',
          input: {
            editId,
            reason: `Story version ${String(index + 1)} of ${String(count)}.`,
            data: { title: `Version ${String(index + 1)}` },
          },
        })),
      };
      await request.announcePlan(plan);
      for (const step of plan.steps) {
        await request.invokeAction(step.action, step.input);
      }
      return { summary: plan.summary, seconds: 0.1 };
    };
    const storyHarness = makeHarness(storyRunner);
    const outcome = await dispatchAndRun(
      {
        name: 'make-story-versions',
        input: { editId: 'edit-1', count: 3 },
        actor: 'user:operator-1',
        role: 'operator',
      },
      storyHarness,
    );
    expect(outcome.status).toBe('done');
    if (outcome.status === 'done') {
      const result = outcome.action.result as { versions: { reason: string }[] };
      expect(result.versions.map((version) => version.reason)).toEqual([
        'Story version 1 of 3.',
        'Story version 2 of 3.',
        'Story version 3 of 3.',
      ]);
    }
    const fixHarness = makeHarness(async (request) => {
      const plan: ActionAgentPlan = {
        summary: 'Fix the judge problems.',
        steps: [
          {
            action: 'write-edit-version',
            input: {
              editId: 'edit-1',
              reason: 'Fixed the judge problems.',
              data: { fixed: request.input.stationId },
            },
          },
        ],
      };
      await request.announcePlan(plan);
      await request.invokeAction(plan.steps[0]?.action ?? '', plan.steps[0]?.input);
      return { summary: plan.summary, seconds: 0.1 };
    });
    const fixed = await dispatchAndRun(
      {
        name: 'fix-judge-problems',
        input: { stationId: 'station-1' },
        actor: 'user:approver-1',
        role: 'approver',
      },
      fixHarness,
    );
    expect(fixed.status).toBe('done');
    expect(fixHarness.state.versions.size).toBe(1);
  });

  it('imports shoots through upload and edit steps in one plan', async () => {
    const runner: ActionAgentRunner = async (request) => {
      const plan: ActionAgentPlan = {
        summary: 'Import the shoots.',
        steps: [
          {
            action: 'create-edit',
            input: { projectId: 'project-1', formatId: 'format-1', title: 'Shoot 1' },
          },
          { action: 'register-upload', input: { editId: 'edit-1', fileName: 'clip.mp4' } },
        ],
      };
      await request.announcePlan(plan);
      for (const step of plan.steps) {
        await request.invokeAction(step.action, step.input);
      }
      return { summary: plan.summary, seconds: 0.1 };
    };
    const harness = makeHarness(runner);
    const outcome = await dispatchAndRun(
      {
        name: 'import-shoots',
        input: { projectId: 'project-1' },
        actor: 'user:operator-1',
        role: 'operator',
      },
      harness,
    );
    expect(outcome.status).toBe('done');
    expect(harness.state.edits.size).toBe(1);
    expect(harness.state.uploads).toHaveLength(1);
  });

  it('requires the plan before any agent action call and refuses forbidden plan steps', async () => {
    const beforePlan = makeHarness(async (request) => {
      await request.invokeAction('create-project', { name: 'Sneaky' });
      return { summary: 'Done.', seconds: 0.1 };
    });
    expect(
      await thrownCode(() =>
        dispatchAndRun(
          { name: 'new-project', input: { name: 'Demo' }, actor: 'user:owner-1', role: 'owner' },
          beforePlan,
        ),
      ),
    ).toBe('CR-E9356');
    expect(beforePlan.state.projects.size).toBe(0);
    const forbidden = makeHarness(async (request) => {
      await request.announcePlan({
        summary: 'Try to approve.',
        steps: [{ action: 'approve-station', input: { stationId: 's1' } }],
      });
      return { summary: 'Done.', seconds: 0.1 };
    });
    expect(
      await thrownCode(() =>
        dispatchAndRun(
          { name: 'new-project', input: { name: 'Demo' }, actor: 'user:owner-1', role: 'owner' },
          forbidden,
        ),
      ),
    ).toBe('CR-E9353');
    const unknown = makeHarness(async (request) => {
      await request.announcePlan({
        summary: 'Try an unknown action.',
        steps: [{ action: 'no-such-action', input: {} }],
      });
      return { summary: 'Done.', seconds: 0.1 };
    });
    expect(
      await thrownCode(() =>
        dispatchAndRun(
          { name: 'new-project', input: { name: 'Demo' }, actor: 'user:owner-1', role: 'owner' },
          unknown,
        ),
      ),
    ).toBe('CR-E9350');
    const invalidInput = makeHarness(async (request) => {
      await request.announcePlan({
        summary: 'Malformed input.',
        steps: [{ action: 'create-project', input: { name: '' } }],
      });
      return { summary: 'Done.', seconds: 0.1 };
    });
    expect(
      await thrownCode(() =>
        dispatchAndRun(
          { name: 'new-project', input: { name: 'Demo' }, actor: 'user:owner-1', role: 'owner' },
          invalidInput,
        ),
      ),
    ).toBe('CR-E9351');
    const agentStep = makeHarness(async (request) => {
      await request.announcePlan({
        summary: 'Nested agent action.',
        steps: [{ action: 'add-format', input: { creatorId: 'c1', kind: 'story' } }],
      });
      return { summary: 'Done.', seconds: 0.1 };
    });
    expect(
      await thrownCode(() =>
        dispatchAndRun(
          { name: 'new-project', input: { name: 'Demo' }, actor: 'user:owner-1', role: 'owner' },
          agentStep,
        ),
      ),
    ).toBe('CR-E9356');
  });

  it('refuses calls outside the announced plan and out of order', async () => {
    const unplanned = makeHarness(async (request) => {
      await request.announcePlan({
        summary: 'One step.',
        steps: [{ action: 'create-project', input: { name: 'Demo' } }],
      });
      await request.invokeAction('add-note', {
        stationId: 's1',
        note: { scope: 'station', text: 'Unplanned.' },
      });
      return { summary: 'Done.', seconds: 0.1 };
    });
    expect(
      await thrownCode(() =>
        dispatchAndRun(
          { name: 'new-project', input: { name: 'Demo' }, actor: 'user:owner-1', role: 'owner' },
          unplanned,
        ),
      ),
    ).toBe('CR-E9356');
    const changedInput = makeHarness(async (request) => {
      await request.announcePlan({
        summary: 'One step.',
        steps: [{ action: 'create-project', input: { name: 'Demo' } }],
      });
      await request.invokeAction('create-project', { name: 'Something Else' });
      return { summary: 'Done.', seconds: 0.1 };
    });
    expect(
      await thrownCode(() =>
        dispatchAndRun(
          { name: 'new-project', input: { name: 'Demo' }, actor: 'user:owner-1', role: 'owner' },
          changedInput,
        ),
      ),
    ).toBe('CR-E9356');
    const outOfOrder = makeHarness(async (request) => {
      await request.announcePlan({
        summary: 'Two steps.',
        steps: [
          { action: 'create-project', input: { name: 'Demo' } },
          { action: 'register-upload', input: { editId: 'edit-1', fileName: 'clip.mp4' } },
        ],
      });
      await request.invokeAction('register-upload', { editId: 'edit-1', fileName: 'clip.mp4' });
      return { summary: 'Done.', seconds: 0.1 };
    });
    expect(
      await thrownCode(() =>
        dispatchAndRun(
          { name: 'new-project', input: { name: 'Demo' }, actor: 'user:owner-1', role: 'owner' },
          outOfOrder,
        ),
      ),
    ).toBe('CR-E9356');
  });

  it('pauses an agent plan before a destructive step and resumes after confirmation', async () => {
    const runner = fakeAdapterRunner((request) => ({
      summary: 'Delete the old edit, then create a project.',
      steps: [
        {
          action: 'delete-edit',
          input: { editId: request.job.editId ?? 'missing-edit' },
        },
        { action: 'create-project', input: { name: 'After the delete', priority: 'normal' } },
      ],
    }));
    const harness = makeHarness(runner);
    const { ports, store, state } = harness;
    const created = await dispatchAction(
      {
        name: 'create-edit',
        input: { projectId: 'p1', formatId: 'f1', title: 'Reel 1' },
        actor: 'user:owner-1',
        role: 'owner',
      },
      ports,
    );
    expect(created.status).toBe('done');
    if (created.status !== 'done') {
      return;
    }
    const editId = (created.action.result as { editId: string }).editId;
    const paused = await dispatchAndRun(
      {
        name: 'import-shoots',
        input: {},
        editId,
        actor: 'user:owner-1',
        role: 'owner',
      },
      harness,
    );
    expect(paused.status).toBe('awaiting-confirmation');
    if (paused.status !== 'awaiting-confirmation') {
      return;
    }
    expect(paused.action.state).toBe('proposed');
    expect(paused.pendingActionId).toBeTruthy();
    const parentId = paused.action.id;
    expect(state.edits.has(editId)).toBe(true);
    const pending = paused.pendingActionId ?? '';
    expect(store.records.get(pending)?.state).toBe('proposed');
    const confirmed = await confirmAction(
      { actionId: pending, actor: 'user:owner-1', role: 'owner' },
      ports,
    );
    expect(confirmed.status).toBe('done');
    expect(state.edits.has(editId)).toBe(false);
    // The step after the confirmed destructive step ran, and the parent
    // reached a result instead of staying proposed forever.
    expect(state.projects.size).toBe(1);
    const parent = store.records.get(parentId);
    expect(parent?.state).toBe('done');
    const result = parent?.result as {
      steps: { action: string; actionId: string }[];
      output: { projectId: string } | null;
    };
    expect(result.steps.map((step) => step.action)).toEqual(['delete-edit', 'create-project']);
    expect(result.output).toMatchObject({ name: 'After the delete' });
  });

  it('fails when a runner returns before running every planned step', async () => {
    const harness = makeHarness(async (request) => {
      await request.announcePlan({
        summary: 'Two steps.',
        steps: [
          { action: 'create-project', input: { name: 'First' } },
          { action: 'register-upload', input: { editId: 'edit-1', fileName: 'clip.mp4' } },
        ],
      });
      await request.invokeAction('create-project', { name: 'First' });
      return { summary: 'Stopped early.', seconds: 0.1 };
    });
    expect(
      await thrownCode(() =>
        dispatchAndRun(
          { name: 'new-project', input: { name: 'Demo' }, actor: 'user:owner-1', role: 'owner' },
          harness,
        ),
      ),
    ).toBe('CR-E9356');
    const parent = [...harness.store.records.values()].find(
      (record) => record.name === 'new-project',
    );
    expect(parent?.state).toBe('failed');
    expect(parent?.result).toMatchObject({ code: 'CR-E9356' });
  });

  it('pauses instead of finishing done when a runner catches the confirmation error', async () => {
    let sawRegisteredPauseError = false;
    const harness = makeHarness(async (request) => {
      const plan: ActionAgentPlan = {
        summary: 'Delete the edit, then create a project.',
        steps: [
          { action: 'delete-edit', input: { editId: request.job.editId ?? 'missing-edit' } },
          { action: 'create-project', input: { name: 'After the delete', priority: 'normal' } },
        ],
      };
      await request.announcePlan(plan);
      for (const step of plan.steps) {
        try {
          await request.invokeAction(step.action, step.input);
        } catch (error: unknown) {
          sawRegisteredPauseError = error instanceof CutwrightError;
        }
      }
      return { summary: 'Swallowed the pause.', seconds: 0.1 };
    });
    const { ports, store, state } = harness;
    const paused = await dispatchAndRun(
      {
        name: 'import-shoots',
        input: {},
        editId: 'edit-1',
        actor: 'user:owner-1',
        role: 'owner',
      },
      harness,
    );
    expect(sawRegisteredPauseError).toBe(true);
    expect(paused.status).toBe('awaiting-confirmation');
    if (paused.status !== 'awaiting-confirmation') {
      return;
    }
    expect(paused.action.state).toBe('proposed');
    expect(store.records.get(paused.action.id)?.state).toBe('proposed');
    expect(store.records.get(paused.pendingActionId ?? '')?.state).toBe('proposed');
    expect(state.projects.size).toBe(0);
    const confirmed = await confirmAction(
      { actionId: paused.pendingActionId ?? '', actor: 'user:owner-1', role: 'owner' },
      ports,
    );
    expect(confirmed.status).toBe('done');
    expect(store.records.get(paused.action.id)?.state).toBe('done');
    expect(state.projects.size).toBe(1);
  });

  it('accepts reordered nested keys in a plan step input', async () => {
    const harness = makeHarness(async (request) => {
      const plan: ActionAgentPlan = {
        summary: 'Write one version.',
        steps: [
          {
            action: 'write-edit-version',
            input: {
              editId: 'edit-1',
              reason: 'Reordered keys.',
              data: { nested: { alpha: 1, beta: { x: 1, y: 2 } }, outer: true },
            },
          },
        ],
      };
      await request.announcePlan(plan);
      await request.invokeAction('write-edit-version', {
        data: { outer: true, nested: { beta: { y: 2, x: 1 }, alpha: 1 } },
        reason: 'Reordered keys.',
        editId: 'edit-1',
      });
      return { summary: plan.summary, seconds: 0.1 };
    });
    const outcome = await dispatchAndRun(
      {
        name: 'make-story-versions',
        input: { editId: 'edit-1', count: 1 },
        actor: 'user:operator-1',
        role: 'operator',
      },
      harness,
    );
    expect(outcome.status).toBe('done');
    expect(harness.state.versions.size).toBe(1);
  });

  it('marks the paused parent failed when the confirmed child step fails', async () => {
    const runner = fakeAdapterRunner((request) => ({
      summary: 'Delete the edit, then create a project.',
      steps: [
        { action: 'delete-edit', input: { editId: request.job.editId ?? 'missing-edit' } },
        { action: 'create-project', input: { name: 'After the delete', priority: 'normal' } },
      ],
    }));
    const harness = makeHarness(runner);
    const { ports, store, state } = harness;
    ports.backend = {
      ...ports.backend,
      deleteEdit: () => Promise.reject(new Error('edit is locked')),
    };
    const paused = await dispatchAndRun(
      {
        name: 'import-shoots',
        input: {},
        editId: 'edit-1',
        actor: 'user:owner-1',
        role: 'owner',
      },
      harness,
    );
    expect(paused.status).toBe('awaiting-confirmation');
    if (paused.status !== 'awaiting-confirmation') {
      return;
    }
    const parentId = paused.action.id;
    const pendingId = paused.pendingActionId ?? '';
    expect(
      await thrownCode(() =>
        confirmAction({ actionId: pendingId, actor: 'user:owner-1', role: 'owner' }, ports),
      ),
    ).toBe('CR-E9356');
    expect(store.records.get(pendingId)?.state).toBe('failed');
    const parent = store.records.get(parentId);
    expect(parent?.state).toBe('failed');
    expect(parent?.result).toMatchObject({
      code: 'CR-E9356',
      failedActionId: pendingId,
      failedAction: 'delete-edit',
    });
    expect(state.projects.size).toBe(0);
  });

  it('reports a later resumed-step failure with the confirmed child outcome', async () => {
    const runner = fakeAdapterRunner((request) => ({
      summary: 'Delete the edit, then create a project.',
      steps: [
        { action: 'delete-edit', input: { editId: request.job.editId ?? 'missing-edit' } },
        { action: 'create-project', input: { name: 'After the delete', priority: 'normal' } },
      ],
    }));
    const harness = makeHarness(runner);
    const { ports, store, state } = harness;
    ports.backend = {
      ...ports.backend,
      createProject: () => Promise.reject(new Error('project store is down')),
    };
    const paused = await dispatchAndRun(
      {
        name: 'import-shoots',
        input: {},
        editId: 'edit-1',
        actor: 'user:owner-1',
        role: 'owner',
      },
      harness,
    );
    expect(paused.status).toBe('awaiting-confirmation');
    if (paused.status !== 'awaiting-confirmation') {
      return;
    }
    const parentId = paused.action.id;
    const pendingId = paused.pendingActionId ?? '';
    let caught: unknown;
    try {
      await confirmAction({ actionId: pendingId, actor: 'user:owner-1', role: 'owner' }, ports);
    } catch (error: unknown) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CutwrightError);
    if (!(caught instanceof CutwrightError)) {
      return;
    }
    expect(caught.finding.code).toBe('CR-E9356');
    expect(caught.finding.data).toMatchObject({
      confirmedActionId: pendingId,
      parentActionId: parentId,
      confirmedActionState: 'done',
    });
    const confirmedResult = caught.finding.data?.confirmedResult as
      { confirmedBy?: string; deleted?: boolean } | undefined;
    expect(confirmedResult?.confirmedBy).toBe('user:owner-1');
    expect(confirmedResult?.deleted).toBe(true);
    expect(store.records.get(pendingId)?.state).toBe('done');
    expect(store.records.get(parentId)?.state).toBe('failed');
    expect(state.edits.has('edit-1')).toBe(false);
  });
});
