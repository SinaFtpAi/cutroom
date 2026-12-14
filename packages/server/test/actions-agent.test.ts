import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CutroomError } from '@cutroom/core';
import { describe, expect, it } from 'vitest';

import { buildAgentJob, createFakeAdapter } from '../../agents/src/index.js';
import {
  ActionAgentPlanSchema,
  InMemoryActionStore,
  confirmAction,
  createInMemoryActionBackend,
  dispatchAction,
} from '../src/index.js';
import type {
  ActionAgentJobPayload,
  ActionAgentPlan,
  ActionAgentRunner,
  ActionAgentRunnerRequest,
  ActionServicePorts,
  ActionStreamEvent,
} from '../src/index.js';

/**
 * Runs a real scripted action plan through the deterministic fake adapter:
 * the adapter writes `action-plan.json` inside its sandbox exactly as a
 * real agent writes its output, and this runner reads that file and feeds
 * it back through the action registry's scoped invoker.
 *
 * @param planFor - Builds the plan the fake fixture writes for a request.
 * @returns A runner driving the fake adapter end to end.
 */
function fakeAdapterRunner(
  planFor: (request: ActionAgentRunnerRequest) => ActionAgentPlan,
): ActionAgentRunner {
  return async (request, signal) => {
    const root = await mkdtemp(join(tmpdir(), 'cutroom-action-agent-'));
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
        role: 'triage',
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
        model: 'fake-model',
        account: 'fake-account',
        maxSeconds: 30,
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
 * @returns Ports and recorded side effects.
 */
function makeHarness(runAgentAction: ActionAgentRunner): {
  ports: ActionServicePorts;
  store: InMemoryActionStore;
  state: ReturnType<typeof createInMemoryActionBackend>['state'];
  queuePayloads: ActionAgentJobPayload[];
  events: ActionStreamEvent[];
} {
  const store = new InMemoryActionStore();
  const { backend, state } = createInMemoryActionBackend();
  const queuePayloads: ActionAgentJobPayload[] = [];
  const events: ActionStreamEvent[] = [];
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
    runAgentAction,
    onEvent: (event) => {
      events.push(event);
    },
    createId: () => {
      nextId += 1;
      return `id-${String(nextId)}`;
    },
    now: () => '2026-12-14T11:00:00.000Z',
  };
  return { ports, store, state, queuePayloads, events };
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
    const { ports, store, state, queuePayloads, events } = makeHarness(runner);
    const outcome = await dispatchAction(
      {
        name: 'new-project',
        input: { name: 'Demo Series', priority: 'high' },
        actor: 'user:owner-1',
        role: 'owner',
      },
      ports,
    );
    expect(outcome.status).toBe('done');
    if (outcome.status !== 'done') {
      return;
    }
    expect(queuePayloads).toHaveLength(1);
    expect(queuePayloads[0]).toMatchObject({
      pool: 'agent',
      kind: 'action-agent',
      action: 'new-project',
      actor: 'user:owner-1',
    });
    expect(queuePayloads[0]?.allowedActions).toContain('create-project');
    expect(queuePayloads[0]?.allowedActions).not.toContain('approve-station');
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
    expect(child?.actor).toBe(`agent:${queuePayloads[0]?.runId ?? ''}`);
    expect(child?.state).toBe('done');
  });

  it('adds a format with a version reason and undoes that version', async () => {
    const runner = fakeAdapterRunner(() => ({
      summary: 'Add a story format.',
      steps: [
        {
          action: 'create-format',
          input: {
            creatorId: 'creator-1',
            kind: 'story',
            preset: { format: { fps: 30 } },
            playbook: 'Open on the face.',
            rubric: 'Clear story.',
            stations: ['script', 'final'],
            reason: 'Added a story format for the demo creator.',
          },
        },
      ],
    }));
    const { ports, state } = makeHarness(runner);
    const outcome = await dispatchAction(
      {
        name: 'add-format',
        input: { creatorId: 'creator-1', kind: 'story' },
        actor: 'user:owner-1',
        role: 'owner',
      },
      ports,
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
    expect(state.formats.get(result.output.formatId)?.currentVersionId).toBe(
      result.output.versionId,
    );
    const undone = await dispatchAction(
      {
        name: 'undo-version',
        input: { versionId: result.output.versionId },
        actor: 'user:owner-1',
        role: 'owner',
      },
      ports,
    );
    expect(undone.status).toBe('done');
    if (undone.status === 'done') {
      expect(undone.action.result).toMatchObject({
        undone: true,
        versionId: result.output.versionId,
      });
    }
    expect(state.versions.get(result.output.versionId)?.undoneAt).not.toBeNull();
    expect(state.formats.get(result.output.formatId)?.currentVersionId).toBeNull();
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
    const outcome = await dispatchAction(
      {
        name: 'make-story-versions',
        input: { editId: 'edit-1', count: 3 },
        actor: 'user:operator-1',
        role: 'operator',
      },
      storyHarness.ports,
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
    const fixed = await dispatchAction(
      {
        name: 'fix-judge-problems',
        input: { stationId: 'station-1' },
        actor: 'user:approver-1',
        role: 'approver',
      },
      fixHarness.ports,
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
    const { ports, state } = makeHarness(runner);
    const outcome = await dispatchAction(
      {
        name: 'import-shoots',
        input: { projectId: 'project-1' },
        actor: 'user:operator-1',
        role: 'operator',
      },
      ports,
    );
    expect(outcome.status).toBe('done');
    expect(state.edits.size).toBe(1);
    expect(state.uploads).toHaveLength(1);
  });

  it('requires the plan before any agent action call and refuses forbidden tools', async () => {
    const beforePlan = makeHarness(async (request) => {
      await request.invokeAction('create-project', { name: 'Sneaky' });
      return { summary: 'Done.', seconds: 0.1 };
    });
    await expect(
      dispatchAction(
        { name: 'new-project', input: { name: 'Demo' }, actor: 'user:owner-1', role: 'owner' },
        beforePlan.ports,
      ),
    ).rejects.toThrow(CutroomError);
    expect(beforePlan.state.projects.size).toBe(0);
    const forbidden = makeHarness(async (request) => {
      await request.announcePlan({
        summary: 'Try to approve.',
        steps: [{ action: 'approve-station', input: { stationId: 's1' } }],
      });
      await request.invokeAction('approve-station', { stationId: 's1' });
      return { summary: 'Done.', seconds: 0.1 };
    });
    expect(
      await thrownCode(() =>
        dispatchAction(
          { name: 'new-project', input: { name: 'Demo' }, actor: 'user:owner-1', role: 'owner' },
          forbidden.ports,
        ),
      ),
    ).toBe('CR-E9353');
  });

  it('pauses an agent plan before a destructive step until a person confirms', async () => {
    const runner = fakeAdapterRunner((request) => ({
      summary: 'Delete the old edit.',
      steps: [
        {
          action: 'delete-edit',
          input: { editId: request.job.editId ?? 'missing-edit' },
        },
      ],
    }));
    const { ports, store, state } = makeHarness(runner);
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
    const paused = await dispatchAction(
      {
        name: 'new-project',
        input: { name: 'Demo' },
        editId,
        actor: 'user:owner-1',
        role: 'owner',
      },
      ports,
    );
    expect(paused.status).toBe('awaiting-confirmation');
    if (paused.status !== 'awaiting-confirmation') {
      return;
    }
    expect(paused.action.state).toBe('proposed');
    expect(paused.pendingActionId).toBeTruthy();
    expect(state.edits.has(editId)).toBe(true);
    const pending = paused.pendingActionId ?? '';
    expect(store.records.get(pending)?.state).toBe('proposed');
    const confirmed = await confirmAction(
      { actionId: pending, actor: 'user:owner-1', role: 'owner' },
      ports,
    );
    expect(confirmed.status).toBe('done');
    expect(state.edits.has(editId)).toBe(false);
  });
});
