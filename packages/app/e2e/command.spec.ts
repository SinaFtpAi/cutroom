import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';

import {
  CommandRequestSchema,
  ConfirmBodySchema,
  parseActionDispatch,
  proposalsForCommand,
} from './contract-fixture.js';

/**
 * Command box and agent button journeys (task P12.09): the user types
 * "make reel 16 urgent and move it before 17" and sees the two actions
 * proposed, runs them and undoes the version written; a destructive
 * action needs a second click; an agent plan that pauses before a
 * destructive step can be confirmed from its card; and the new-project
 * agent button creates a project through the fake adapter with plan,
 * progress, result and undo shown in place. The harness mounts the real
 * components and the fake server validates the frozen API contracts
 * and action routes, as the station and page specs do before the P9
 * routes are built.
 */

/**
 * One envelope body as the server returns it.
 *
 * @param result - The envelope result value.
 * @returns The JSON text.
 */
function envelope(result: unknown): string {
  return JSON.stringify({
    ok: true,
    command: 'test',
    version: '0.1.0',
    durationMs: 1,
    result,
    findings: [],
  });
}

/**
 * One error envelope body as the server returns it.
 *
 * @param code - Registry finding code.
 * @param message - Plain error message.
 * @returns The JSON text.
 */
function errorEnvelope(code: string, message: string): string {
  return JSON.stringify({
    ok: false,
    command: 'test',
    version: '0.1.0',
    durationMs: 1,
    findings: [
      {
        code,
        severity: 'error',
        message,
        hint: 'Fix the request body to match the frozen action contract.',
      },
    ],
  });
}

/**
 * Reads one JSON request body without throwing on malformed text.
 *
 * @param route - Playwright route being handled.
 * @returns The parsed JSON value, or undefined when absent or malformed.
 */
function requestBody(route: Route): unknown {
  const rawText = route.request().postData();
  if (rawText === null || rawText === '') {
    return undefined;
  }
  try {
    return JSON.parse(rawText) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * One recorded action request, including the exact route used.
 */
interface RecordedDispatch {
  /** HTTP method used. */
  method: string;
  /** Exact route pathname used. */
  path: string;
  /** Action name, or `confirm` for a confirmation request. */
  name: string;
  /** Parsed request body. */
  body: unknown;
}

/**
 * One shared fake backend recording calls and queuing stream events.
 */
interface FakeBackend {
  /** Every action request by action name or confirm, in order. */
  dispatches: RecordedDispatch[];
  /** Every command box body, in order. */
  commands: unknown[];
  /** Stream event JSON payloads in order. */
  events: string[];
  /** Resolvers waiting for the next stream event. */
  waiters: (() => void)[];
  /** Last event id sent, for SSE framing. */
  eventSeq: number;
}

/**
 * Builds a fresh fake backend.
 *
 * @returns The backend.
 */
function makeBackend(): FakeBackend {
  return { dispatches: [], commands: [], events: [], waiters: [], eventSeq: 0 };
}

/**
 * Queues one stream event and wakes every open stream connection.
 *
 * @param backend - The shared fake backend.
 * @param event - The action stream event value.
 */
function broadcast(backend: FakeBackend, event: unknown): void {
  backend.events.push(JSON.stringify(event));
  for (const waiter of backend.waiters.splice(0, backend.waiters.length)) {
    waiter();
  }
}

/** Optional fake scenarios. */
interface FakeOptions {
  /** Return awaiting-confirmation for a delete-edit dispatch even after confirmation. */
  deferDeleteConfirmation?: boolean;
  /** Pause the new-project agent plan before a destructive delete-edit step. */
  planPausesForConfirmation?: boolean;
}

const PROJECT_VERSION = {
  versionId: 'version-project',
  targetKind: 'format',
  targetId: 'format-1',
  parentVersionId: null,
  author: 'agent:run-1',
  reason: 'Created the project and its first format.',
  undoable: true,
};

const MOVE_VERSION = {
  versionId: 'version-move',
  targetKind: 'edit',
  targetId: 'edit-16',
  parentVersionId: null,
  author: 'user:owner-1',
  reason: 'Moved reel 16 before reel 17.',
  undoable: true,
};

const DELETE_VERSION = {
  versionId: 'version-delete',
  targetKind: 'edit',
  targetId: 'edit-16',
  parentVersionId: null,
  author: 'user:owner-1',
  reason: 'Deleted reel 16.',
  undoable: false,
};

/**
 * Installs the fake command, action and event-stream API on one page.
 *
 * @param page - The page to intercept.
 * @param backend - The shared fake backend.
 * @param options - Optional confirmation scenarios.
 */
async function installFakeApi(
  page: Page,
  backend: FakeBackend,
  options: FakeOptions = {},
): Promise<void> {
  let pausedPlanInput: Record<string, unknown> = { name: 'Demo Series', priority: 'high' };

  await page.route('**/api/command', async (route) => {
    const raw = requestBody(route);
    backend.commands.push(raw);
    const parsed = CommandRequestSchema.safeParse(raw);
    if (!parsed.success) {
      await route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: errorEnvelope('CR-E9351', 'Invalid command request body.'),
      });
      return;
    }
    const proposals = proposalsForCommand(parsed.data);
    await route.fulfill({ contentType: 'application/json', body: envelope({ proposals }) });
  });

  await page.route(/\/api\/actions\/[^/]+(?:\/confirm)?$/u, async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    const segments = url.pathname.split('/').filter((segment) => segment !== '');
    const actionSegment = decodeURIComponent(segments[2] ?? '');
    const isConfirm = segments.length === 4 && segments[3] === 'confirm';
    const raw = requestBody(route);
    if (method !== 'POST') {
      await route.fulfill({
        status: 405,
        contentType: 'application/json',
        body: errorEnvelope('CR-E9350', 'Action routes accept POST only.'),
      });
      return;
    }

    if (isConfirm) {
      const body = ConfirmBodySchema.safeParse(raw);
      if (!body.success) {
        await route.fulfill({
          status: 400,
          contentType: 'application/json',
          body: errorEnvelope('CR-E9351', 'Invalid confirmation body.'),
        });
        return;
      }
      backend.dispatches.push({ method, path: url.pathname, name: 'confirm', body: raw });
      if (actionSegment === 'action-delete') {
        await route.fulfill({
          contentType: 'application/json',
          body: envelope({
            status: 'done',
            action: {
              id: 'action-delete',
              name: 'delete-edit',
              state: 'done',
              mode: 'direct',
              input: { editId: 'edit-16' },
              plan: null,
              result: { editId: 'edit-16', deleted: true },
            },
          }),
        });
        return;
      }
      if (actionSegment === 'pending-delete') {
        await route.fulfill({
          contentType: 'application/json',
          body: envelope({
            status: 'done',
            action: {
              id: 'pending-delete',
              name: 'delete-edit',
              state: 'done',
              mode: 'direct',
              input: { editId: 'edit-16' },
              plan: null,
              result: { editId: 'edit-16', deleted: true, versions: [DELETE_VERSION] },
            },
          }),
        });
        const plan = {
          summary: 'Create the project, then delete the old edit.',
          steps: [
            {
              action: 'create-project',
              input: pausedPlanInput,
              reason: 'Create the requested project.',
            },
            { action: 'delete-edit', input: { editId: 'edit-16' }, reason: 'Delete the old edit.' },
          ],
        };
        broadcast(backend, {
          type: 'action.changed',
          action: {
            id: 'action-project',
            name: 'new-project',
            state: 'done',
            mode: 'agent',
            input: pausedPlanInput,
            plan,
            result: {
              summary: 'Deleted the old edit and resumed the plan.',
              steps: [
                {
                  action: 'create-project',
                  actionId: 'child-project',
                  result: { projectId: 'project-9' },
                },
                {
                  action: 'delete-edit',
                  actionId: 'pending-delete',
                  result: { deleted: true },
                },
              ],
              versions: [DELETE_VERSION],
              output: { deleted: true },
            },
            agentRunId: 'run-1',
          },
        });
        return;
      }
      await route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: errorEnvelope('CR-E9355', 'That action is not waiting for confirmation.'),
      });
      return;
    }

    const dispatch = parseActionDispatch(actionSegment, raw);
    if (dispatch === undefined) {
      await route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: errorEnvelope('CR-E9351', 'Invalid or unknown action request.'),
      });
      return;
    }
    backend.dispatches.push({ method, path: url.pathname, name: actionSegment, body: raw });

    if (actionSegment === 'new-project') {
      const action = {
        id: 'action-project',
        name: 'new-project',
        state: 'queued',
        mode: 'agent',
        input: dispatch.input,
        plan: null,
        result: null,
        agentRunId: 'run-1',
      };
      await route.fulfill({
        contentType: 'application/json',
        body: envelope({ status: 'queued', jobId: 'job-1', action }),
      });
      if (options.planPausesForConfirmation === true) {
        pausedPlanInput = dispatch.input;
        const plan = {
          summary: 'Create the project, then delete the old edit.',
          steps: [
            {
              action: 'create-project',
              input: dispatch.input,
              reason: 'Create the requested project.',
            },
            { action: 'delete-edit', input: { editId: 'edit-16' }, reason: 'Delete the old edit.' },
          ],
        };
        broadcast(backend, {
          type: 'action.plan',
          actionId: 'action-project',
          action: 'new-project',
          plan,
        });
        broadcast(backend, {
          type: 'action.changed',
          action: {
            id: 'pending-delete',
            name: 'delete-edit',
            state: 'proposed',
            mode: 'direct',
            input: { editId: 'edit-16' },
            plan: null,
            result: null,
          },
        });
        broadcast(backend, {
          type: 'action.changed',
          action: {
            ...action,
            state: 'proposed',
            plan,
            result: {
              awaitingActionId: 'pending-delete',
              planStepIndex: 1,
              projectRole: 'owner',
              steps: [],
              versions: [],
            },
          },
        });
        return;
      }
      broadcast(backend, {
        type: 'action.plan',
        actionId: 'action-project',
        action: 'new-project',
        plan: {
          summary: 'Create the project and its first format.',
          steps: [
            {
              action: 'create-project',
              input: dispatch.input,
              reason: 'Create the requested project.',
            },
            {
              action: 'create-format',
              input: { creatorId: 'creator-1', kind: 'reel' },
              reason: 'Give it a first format.',
            },
          ],
        },
      });
      broadcast(backend, {
        type: 'action.progress',
        actionId: 'action-project',
        action: 'new-project',
        stage: 'step',
        message: 'Creating the project.',
        done: 1,
        total: 2,
      });
      broadcast(backend, {
        type: 'action.version',
        actionId: 'action-project',
        action: 'new-project',
        version: PROJECT_VERSION,
      });
      broadcast(backend, {
        type: 'action.changed',
        action: {
          ...action,
          state: 'done',
          result: {
            summary: 'Created Demo Series.',
            steps: [
              {
                action: 'create-project',
                actionId: 'child-project',
                result: { projectId: 'project-9' },
              },
            ],
            versions: [PROJECT_VERSION],
            output: { projectId: 'project-9' },
          },
        },
      });
      return;
    }
    if (actionSegment === 'move-edit') {
      await route.fulfill({
        contentType: 'application/json',
        body: envelope({
          status: 'done',
          action: {
            id: 'action-move',
            name: 'move-edit',
            state: 'done',
            mode: 'direct',
            input: dispatch.input,
            plan: null,
            result: {
              editId: 'edit-16',
              order: 1,
              versions: [MOVE_VERSION],
            },
          },
        }),
      });
      return;
    }
    if (actionSegment === 'undo-version') {
      await route.fulfill({
        contentType: 'application/json',
        body: envelope({
          status: 'done',
          action: {
            id: 'action-undo',
            name: 'undo-version',
            state: 'done',
            mode: 'direct',
            input: dispatch.input,
            plan: null,
            result: { undone: true, currentVersionId: 'version-restored' },
          },
        }),
      });
      return;
    }
    if (actionSegment === 'delete-edit') {
      if (options.deferDeleteConfirmation === true || dispatch.confirmed !== true) {
        await route.fulfill({
          contentType: 'application/json',
          body: envelope({
            status: 'awaiting-confirmation',
            ...(options.deferDeleteConfirmation === true
              ? { pendingActionId: 'action-delete' }
              : {}),
            action: {
              id: 'action-delete',
              name: 'delete-edit',
              state: 'proposed',
              mode: 'direct',
              input: dispatch.input,
              plan: null,
              result: null,
            },
          }),
        });
        return;
      }
      await route.fulfill({
        contentType: 'application/json',
        body: envelope({
          status: 'done',
          action: {
            id: 'action-delete',
            name: 'delete-edit',
            state: 'done',
            mode: 'direct',
            input: dispatch.input,
            plan: null,
            result: { editId: 'edit-16', deleted: true },
          },
        }),
      });
      return;
    }
    if (actionSegment === 'set-priority') {
      await route.fulfill({
        contentType: 'application/json',
        body: envelope({
          status: 'done',
          action: {
            id: 'action-priority',
            name: 'set-priority',
            state: 'done',
            mode: 'direct',
            input: dispatch.input,
            plan: null,
            result: dispatch.input,
          },
        }),
      });
      return;
    }
    await route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: errorEnvelope('CR-E9350', 'Unknown action.'),
    });
  });

  let deliveredCount = 0;
  await page.route('**/api/events', async (route) => {
    while (deliveredCount >= backend.events.length) {
      await new Promise<void>((resolve) => {
        backend.waiters.push(resolve);
      });
    }
    const payload = backend.events[deliveredCount] ?? '';
    deliveredCount += 1;
    backend.eventSeq += 1;
    await route.fulfill({
      contentType: 'text/event-stream',
      body: `id: ${String(backend.eventSeq)}\ndata: ${payload}\n\n`,
    });
  });
}

/**
 * Opens the command harness at one page context.
 *
 * @param page - The page to open.
 * @param pageName - The simulated page name.
 */
async function openHarness(page: Page, pageName: 'projects' | 'edit'): Promise<void> {
  await page.route(/\/command-harness\?/u, async (route) => {
    await route.fulfill({
      contentType: 'text/html',
      body:
        '<!doctype html><title>command harness</title><div id="root"></div>' +
        '<script type="module" src="/test/command-harness.tsx"></script>',
    });
  });
  await page.goto(`/command-harness?page=${pageName}&lang=en`);
  await expect(page.getByTestId('command-box')).toBeVisible();
}

const LOADED_EDITS = [
  { id: 'edit-16', title: 'reel 16', projectId: 'project-16' },
  { id: 'edit-17', title: 'reel 17', projectId: 'project-16' },
];

test('types the two-action sentence, runs both proposed actions and undoes the version, with Ctrl K on another page', async ({
  page,
}) => {
  const backend = makeBackend();
  await installFakeApi(page, backend);
  await openHarness(page, 'edit');
  await expect(page.getByTestId('harness-page')).toHaveText('edit');

  // Ctrl K focuses the command box on every page, including the edit page.
  await page.keyboard.press('Control+k');
  await expect(page.getByTestId('command-input')).toBeFocused();
  await page.getByTestId('command-input').fill('make reel 16 urgent and move it before 17');
  await page.keyboard.press('Enter');

  await expect(page.getByTestId('command-proposal')).toHaveCount(2);
  await expect(page.getByTestId('command-proposal').nth(0)).toHaveAttribute(
    'data-action',
    'set-priority',
  );
  await expect(page.getByTestId('command-proposal').nth(1)).toHaveAttribute(
    'data-action',
    'move-edit',
  );
  expect(backend.commands[0]).toEqual({
    text: 'make reel 16 urgent and move it before 17',
    context: { editId: 'edit-16', edits: LOADED_EDITS },
  });

  await page.getByRole('button', { name: 'Run set-priority' }).click();
  await expect(page.getByTestId('command-proposal')).toHaveCount(1);
  await expect(page.getByTestId('command-actions')).toContainText('set-priority');
  await expect(page.getByTestId('command-actions')).toContainText('Done');

  await page.getByRole('button', { name: 'Run move-edit' }).click();
  await expect(page.getByTestId('command-proposal')).toHaveCount(0);
  await expect(page.getByTestId('version-undo-version-move')).toBeVisible();
  expect(backend.dispatches).toEqual([
    {
      method: 'POST',
      path: '/api/actions/set-priority',
      name: 'set-priority',
      body: { input: { projectId: 'project-16', priority: 'urgent' } },
    },
    {
      method: 'POST',
      path: '/api/actions/move-edit',
      name: 'move-edit',
      body: { input: { editId: 'edit-16', beforeEditId: 'edit-17' } },
    },
  ]);

  await page.getByTestId('version-undo-version-move').click();
  await expect(page.getByTestId('command-actions')).toContainText('Undone');
  expect(backend.dispatches[2]).toEqual({
    method: 'POST',
    path: '/api/actions/undo-version',
    name: 'undo-version',
    body: { input: { versionId: 'version-move' } },
  });
});

test('asks for a second click before running a destructive proposed action', async ({ page }) => {
  const backend = makeBackend();
  await installFakeApi(page, backend);
  await openHarness(page, 'projects');
  await page.getByTestId('command-input').fill('delete reel 16');
  await page.getByTestId('command-input').press('Enter');
  await expect(page.getByTestId('command-proposal')).toHaveCount(1);
  await page.getByRole('button', { name: 'Run delete-edit' }).click();
  await expect(page.getByTestId('command-proposal')).toHaveCount(1);
  await expect(page.getByTestId('command-confirm-hint')).toBeVisible();
  expect(backend.dispatches).toEqual([]);
  await page.getByRole('button', { name: 'Confirm delete-edit' }).click();
  await expect(page.getByTestId('command-proposal')).toHaveCount(0);
  expect(backend.dispatches).toEqual([
    {
      method: 'POST',
      path: '/api/actions/delete-edit',
      name: 'delete-edit',
      body: { input: { editId: 'edit-16' }, confirmed: true },
    },
  ]);
});

test('keeps an awaiting-confirmation proposal and confirms it through the server action', async ({
  page,
}) => {
  const backend = makeBackend();
  await installFakeApi(page, backend, { deferDeleteConfirmation: true });
  await openHarness(page, 'projects');
  await page.getByTestId('command-input').fill('delete reel 16');
  await page.getByTestId('command-input').press('Enter');
  await page.getByRole('button', { name: 'Run delete-edit' }).click();
  await page.getByRole('button', { name: 'Confirm delete-edit' }).click();

  await expect(page.getByTestId('command-proposal')).toHaveCount(1);
  await expect(page.getByTestId('command-proposal')).toHaveAttribute(
    'data-pending-action-id',
    'action-delete',
  );
  await expect(page.getByTestId('command-pending-hint')).toBeVisible();

  await page.getByRole('button', { name: 'Confirm delete-edit' }).click();
  await expect(page.getByTestId('command-proposal')).toHaveCount(0);
  await expect(page.getByTestId('command-actions')).toContainText('delete-edit');
  await expect(page.getByTestId('command-actions')).toContainText('Done');
  expect(backend.dispatches).toEqual([
    {
      method: 'POST',
      path: '/api/actions/delete-edit',
      name: 'delete-edit',
      body: { input: { editId: 'edit-16' }, confirmed: true },
    },
    {
      method: 'POST',
      path: '/api/actions/action-delete/confirm',
      name: 'confirm',
      body: {},
    },
  ]);
});

test('an agent button creates a project through the fake adapter with plan, progress, result and undo', async ({
  page,
}) => {
  const backend = makeBackend();
  await installFakeApi(page, backend);
  await openHarness(page, 'projects');
  await expect(page.getByTestId('harness-page')).toHaveText('projects');

  await page.getByTestId('agent-new-project').click();
  const form = page.getByTestId('agent-new-project-form');
  await expect(form).toBeVisible();
  await form.getByLabel('Project name').fill('Demo Series');
  await form.getByLabel('Priority').selectOption('high');
  await form.getByRole('button', { name: 'Run' }).click();

  await expect(form).toHaveCount(0);
  const card = page.getByTestId('action-status-action-project');
  await expect(card).toBeVisible();
  await expect(card).toContainText('Create the project and its first format.');
  await expect(card).toContainText('create-project');
  await expect(card).toContainText('Creating the project.');
  await expect(card).toContainText('Created Demo Series.');
  await expect(card).toContainText('project-9');
  await expect(card).toContainText('Created the project and its first format.');
  expect(backend.dispatches[0]).toEqual({
    method: 'POST',
    path: '/api/actions/new-project',
    name: 'new-project',
    body: { input: { name: 'Demo Series', priority: 'high' } },
  });

  await page.getByTestId('version-undo-version-project').click();
  await expect(card).toContainText('Undone');
  expect(backend.dispatches[1]).toEqual({
    method: 'POST',
    path: '/api/actions/undo-version',
    name: 'undo-version',
    body: { input: { versionId: 'version-project' } },
  });
});

test('confirms a destructive step of a paused agent plan from its card', async ({ page }) => {
  const backend = makeBackend();
  await installFakeApi(page, backend, { planPausesForConfirmation: true });
  await openHarness(page, 'projects');

  await page.getByTestId('agent-new-project').click();
  const form = page.getByTestId('agent-new-project-form');
  await form.getByLabel('Project name').fill('Demo Series');
  await form.getByLabel('Priority').selectOption('high');
  await form.getByRole('button', { name: 'Run' }).click();

  const card = page.getByTestId('action-status-action-project');
  await expect(card).toBeVisible();
  await expect(card).toHaveAttribute('data-state', 'proposed');
  await expect(card).toContainText('Waiting for your confirmation.');
  await expect(card).toContainText('pending-delete');
  await expect(card).toHaveAttribute('data-pending-action-id', 'pending-delete');

  await page.getByTestId('action-confirm-pending-delete').click();
  await expect(card).toHaveAttribute('data-state', 'done');
  await expect(card).toContainText('Deleted the old edit and resumed the plan.');
  expect(backend.dispatches).toEqual([
    {
      method: 'POST',
      path: '/api/actions/new-project',
      name: 'new-project',
      body: { input: { name: 'Demo Series', priority: 'high' } },
    },
    {
      method: 'POST',
      path: '/api/actions/pending-delete/confirm',
      name: 'confirm',
      body: {},
    },
  ]);
});
