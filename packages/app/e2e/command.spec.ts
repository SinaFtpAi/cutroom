import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';

/**
 * Command box and agent button journeys (task P12.09): the user types
 * "make reel 16 urgent and move it before 17" and sees the two actions
 * proposed, runs them and undoes the version written; a destructive
 * action needs a second click; and the new-project agent button creates
 * a project through the fake adapter with plan, progress, result and
 * undo shown in place. The harness mounts the real components and the
 * fake server speaks the frozen API with action stream events, as the
 * station and page specs do before the P9 routes are built.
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
 * One shared fake backend recording calls and queuing stream events.
 */
interface FakeBackend {
  /** Every action dispatch body by action name, in order. */
  dispatches: { name: string; body: unknown }[];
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

/**
 * Installs the fake command, action and event-stream API on one page.
 *
 * @param page - The page to intercept.
 * @param backend - The shared fake backend.
 * @param options - Command proposal options.
 */
async function installFakeApi(
  page: Page,
  backend: FakeBackend,
  options: { destructive?: boolean } = {},
): Promise<void> {
  await page.route('**/api/command', async (route) => {
    const body = route.request().postDataJSON() as { text: string; context: unknown };
    backend.commands.push(body);
    const proposals = options.destructive
      ? [
          {
            action: 'delete-edit',
            input: { editId: 'edit-16' },
            requiresConfirmation: true,
          },
        ]
      : [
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
        ];
    await route.fulfill({ contentType: 'application/json', body: envelope({ proposals }) });
  });

  await page.route('**/api/actions/*', async (route) => {
    const name = route.request().url().split('/').at(-1) ?? '';
    const body = route.request().postDataJSON() as { input: Record<string, unknown> };
    backend.dispatches.push({ name, body });
    if (name === 'new-project') {
      const action = {
        id: 'action-project',
        name: 'new-project',
        state: 'queued',
        mode: 'agent',
        input: body.input,
        plan: null,
        result: null,
        agentRunId: 'run-1',
      };
      await route.fulfill({
        contentType: 'application/json',
        body: envelope({ status: 'queued', jobId: 'job-1', action }),
      });
      broadcast(backend, {
        type: 'action.plan',
        actionId: 'action-project',
        action: 'new-project',
        plan: {
          summary: 'Create the project and its first format.',
          steps: [
            {
              action: 'create-project',
              input: body.input,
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
    if (name === 'move-edit') {
      await route.fulfill({
        contentType: 'application/json',
        body: envelope({
          status: 'done',
          action: {
            id: 'action-move',
            name: 'move-edit',
            state: 'done',
            mode: 'direct',
            input: body.input,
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
    if (name === 'undo-version') {
      await route.fulfill({
        contentType: 'application/json',
        body: envelope({
          status: 'done',
          action: {
            id: 'action-undo',
            name: 'undo-version',
            state: 'done',
            mode: 'direct',
            input: body.input,
            plan: null,
            result: { undone: true, currentVersionId: 'version-restored' },
          },
        }),
      });
      return;
    }
    if (name === 'delete-edit') {
      await route.fulfill({
        contentType: 'application/json',
        body: envelope({
          status: 'done',
          action: {
            id: 'action-delete',
            name: 'delete-edit',
            state: 'done',
            mode: 'direct',
            input: body.input,
            plan: null,
            result: { editId: 'edit-16', deleted: true },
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
          id: 'action-priority',
          name,
          state: 'done',
          mode: 'direct',
          input: body.input,
          plan: null,
          result: body.input,
        },
      }),
    });
  });

  let deliveredCount = 0;
  await page.route('**/api/events', async (route: Route) => {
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
  await page.route(/^http:\/\/127\.0\.0\.1:5173\/command-harness\?/, async (route) => {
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
  await page
    .getByTestId('command-input')
    .fill('make reel 16 urgent and move it before 17');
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
    context: { editId: 'edit-16' },
  });

  await page.getByRole('button', { name: 'Run set-priority' }).click();
  await expect(page.getByTestId('command-proposal')).toHaveCount(1);
  await expect(page.getByTestId('command-actions')).toContainText('set-priority');
  await expect(page.getByTestId('command-actions')).toContainText('Done');

  await page.getByRole('button', { name: 'Run move-edit' }).click();
  await expect(page.getByTestId('command-proposal')).toHaveCount(0);
  await expect(page.getByTestId('version-undo-version-move')).toBeVisible();
  expect(backend.dispatches.map((call) => call.name)).toEqual(['set-priority', 'move-edit']);
  expect(backend.dispatches[0]?.body).toEqual({
    input: { projectId: 'project-16', priority: 'urgent' },
  });
  expect(backend.dispatches[1]?.body).toEqual({
    input: { editId: 'edit-16', beforeEditId: 'edit-17' },
  });

  await page.getByTestId('version-undo-version-move').click();
  await expect(page.getByTestId('command-actions')).toContainText('Undone');
  expect(backend.dispatches[2]).toEqual({
    name: 'undo-version',
    body: { input: { versionId: 'version-move' } },
  });

  // The same command box is present on the projects page too.
  await page.unroute('**/api/command');
  await page.unroute('**/api/actions/*');
  await page.unroute('**/api/events');
  await page.route(/^http:\/\/127\.0\.0\.1:5173\/command-harness\?/, async (route) => {
    await route.fulfill({
      contentType: 'text/html',
      body:
        '<!doctype html><title>command harness</title><div id="root"></div>' +
        '<script type="module" src="/test/command-harness.tsx"></script>',
    });
  });
  await page.goto('/command-harness?page=projects&lang=en');
  await expect(page.getByTestId('command-box')).toBeVisible();
});

test('asks for a second click before running a destructive proposed action', async ({ page }) => {
  const backend = makeBackend();
  await installFakeApi(page, backend, { destructive: true });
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
    { name: 'delete-edit', body: { input: { editId: 'edit-16' }, confirmed: true } },
  ]);
});

test('an agent button creates a project through the fake adapter with plan, progress, result and undo', async ({
  page,
}) => {
  const backend = makeBackend();
  await installFakeApi(page, backend);
  await openHarness(page, 'projects');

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
    name: 'new-project',
    body: { input: { name: 'Demo Series', priority: 'high' } },
  });

  await page.getByTestId('version-undo-version-project').click();
  await expect(card).toContainText('Undone');
  expect(backend.dispatches[1]).toEqual({
    name: 'undo-version',
    body: { input: { versionId: 'version-project' } },
  });
});
