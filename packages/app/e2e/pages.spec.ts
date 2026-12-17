import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

import { expectProjectViewport } from './viewport.js';

/**
 * Inbox, project, edit and upload journeys (task P10.02): an
 * operator creates an edit from a format, uploads footage to it,
 * interrupts the upload mid-chunk and resumes it from the server
 * offset, and the edit then appears in the inbox with its review
 * estimate when station 1 is ready. A second journey checks the
 * owner-only project controls.
 *
 * No viewport is pinned here (fix round P10.12): the journeys run
 * in every Playwright project, desktop, both browser-pane widths
 * and phone, and the first journey asserts the page really runs at
 * its project's width. The phone case is the `phone` project, not a
 * spec-level pin that silently overrode the pane projects.
 *
 * The API is intercepted at the network layer, tus included, because
 * the P9 server routes are not built yet; everything else is the
 * real app in a real browser, as in `shell.spec.ts`.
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
 * What the fake server remembers across one journey.
 */
interface FakeApiProbe {
  patchesReceived: () => number;
  tusCreates: () => number;
  createEditBody: () => unknown;
  serverOffset: () => number;
  /** The `Tus-Resumable` header of every tus request, in order. */
  tusVersions: () => (string | undefined)[];
  /** Tus URLs a HEAD answered 404 for (a dead resume record). */
  deadHeads: () => string[];
}

/**
 * Options of {@link installFakeApi}.
 */
interface FakeApiOptions {
  /** The signed-in user's role in project p-1; owner by default. */
  projectRole?: string | undefined;
}

/**
 * Installs the fake API (envelopes plus a stateful tus upload) on one
 * page. The first tus PATCH records its bytes as stored, then stalls
 * its reply, which is the interruption the journey pauses and
 * resumes; later PATCH requests answer at once. The inbox stays
 * empty until the finished upload is registered, then holds the new
 * edit waiting at the takes station. The upload journey reloads
 * the page mid-upload, so only the stored resume record can resume
 * it. Later journeys check the owner-only project controls from
 * both sides: the owner editing, and an approver seeing none.
 *
 * @param page - The page to intercept.
 * @param options - The signed-in user's project role (owner by default).
 * @returns The probe of what the fake server received.
 */
async function installFakeApi(page: Page, options?: FakeApiOptions): Promise<FakeApiProbe> {
  const projectRole = options?.projectRole ?? 'owner';
  let patchesReceived = 0;
  let tusCreates = 0;
  let serverOffset = 0;
  let stationReady = false;
  let editBody: unknown = undefined;
  const tusVersions: (string | undefined)[] = [];
  const deadHeads: string[] = [];
  const edit = {
    id: 'edit-9',
    projectId: 'p-1',
    formatId: 'f-1',
    title: 'Reel 16',
    deadline: null,
    state: 'intake',
  };
  await page.route('**/api/instance', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ name: 'Demo instance', language: 'en', theme: {} }),
    });
  });
  await page.route('**/api/auth/login', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ user: { id: 'u-1', name: 'Sara', language: 'en' } }),
    });
  });
  await page.route('**/api/auth/logout', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ loggedOut: true }),
    });
  });
  await page.route('**/api/me/inbox', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({
        items: stationReady
          ? [
              {
                id: 'st-2',
                title: 'Reel 16',
                editId: 'edit-9',
                projectId: 'p-1',
                projectName: 'Launch series',
                stationId: 'st-2',
                stationName: 'takes',
                priority: 'urgent',
                deadline: '2026-12-20T00:00:00.000Z',
                waitingSince: '2026-12-14T09:00:00.000Z',
                reviewEstimateSeconds: 600,
              },
            ]
          : [],
      }),
    });
  });
  await page.route('**/api/projects', async (route) => {
    if (route.request().method() === 'POST') {
      await route.fulfill({
        contentType: 'application/json',
        body: envelope({
          project: {
            id: 'p-2',
            name: 'New series',
            priority: 'normal',
            role: 'owner',
            memberCount: 1,
          },
        }),
      });
      return;
    }
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({
        projects: [
          { id: 'p-1', name: 'Launch series', priority: 'high', role: projectRole, memberCount: 2 },
        ],
      }),
    });
  });
  await page.route('**/api/projects/p-1/members', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ member: { userId: 'u-9', name: 'Neda', role: 'approver' } }),
    });
  });
  await page.route('**/api/projects/p-1', async (route) => {
    if (route.request().method() === 'PATCH') {
      // A real PATCH reply may leave out the viewer's role and the
      // member count: the page must keep what it already shows.
      const input = route.request().postDataJSON() as { name: string; priority: string };
      await route.fulfill({
        contentType: 'application/json',
        body: envelope({ project: { id: 'p-1', name: input.name, priority: input.priority } }),
      });
      return;
    }
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({
        project: {
          id: 'p-1',
          name: 'Launch series',
          priority: 'high',
          role: projectRole,
          memberCount: 2,
          members: [
            { userId: 'u-1', name: 'Sara', role: 'owner' },
            { userId: 'u-2', name: 'Omid', role: 'operator' },
          ],
          edits: [{ ...edit, state: 'in-line' }],
        },
      }),
    });
  });
  await page.route('**/api/formats', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({
        formats: [{ id: 'f-1', kind: 'reel', creatorSlug: 'demo', displayName: 'Demo reel' }],
      }),
    });
  });
  await page.route('**/api/edits', async (route) => {
    editBody = JSON.parse(route.request().postData() ?? '{}') as unknown;
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ edit }),
    });
  });
  await page.route('**/api/edits/edit-9/stations', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({
        stations: [
          {
            id: 'st-1',
            name: 'script',
            ordinal: 0,
            state: 'approved',
            assigneeId: null,
            queuePosition: null,
            etaSeconds: null,
          },
          {
            id: 'st-2',
            name: 'takes',
            ordinal: 1,
            state: 'queued',
            assigneeId: null,
            queuePosition: 3,
            etaSeconds: 720,
          },
        ],
      }),
    });
  });
  await page.route('**/api/edits/edit-9', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ edit: { ...edit, state: 'in-line' } }),
    });
  });
  await page.route('**/api/uploads/tus', async (route) => {
    tusCreates += 1;
    tusVersions.push(route.request().headers()['tus-resumable']);
    await route.fulfill({
      status: 201,
      headers: { Location: '/api/uploads/tus/tus-1' },
      body: '',
    });
  });
  await page.route('**/api/uploads/tus/**', async (route) => {
    const request = route.request();
    tusVersions.push(request.headers()['tus-resumable']);
    if (request.url().endsWith('/dead-1')) {
      // An upload the server expired: tus answers HEAD with 404.
      deadHeads.push(request.url());
      await route.fulfill({ status: 404, body: '' });
      return;
    }
    if (request.method() === 'HEAD') {
      await route.fulfill({
        status: 200,
        headers: { 'Upload-Offset': String(serverOffset) },
        body: '',
      });
      return;
    }
    patchesReceived += 1;
    const chunkLength = request.postDataBuffer()?.length ?? 0;
    serverOffset += chunkLength;
    const thisPatch = patchesReceived;
    if (thisPatch === 1) {
      // The interruption: the bytes are stored, the reply stalls,
      // and the journey pauses the upload before it lands.
      await new Promise((resolve) => {
        setTimeout(resolve, 3000);
      });
    }
    try {
      await route.fulfill({
        status: 204,
        headers: { 'Upload-Offset': String(serverOffset) },
        body: '',
      });
    } catch {
      // The client already hung up (the pause); the stored bytes are
      // what the resume will ask about with HEAD.
    }
  });
  await page.route('**/api/uploads', async (route) => {
    stationReady = true;
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ upload: { id: 'up-1', state: 'complete', mediaSha256: 'abc123' } }),
    });
  });
  await page.route('**/api/events', async (route) => {
    await route.fulfill({
      contentType: 'text/event-stream',
      body: 'id: 1\ndata: {"type":"hold.acquired"}\n\n',
    });
  });
  return {
    patchesReceived: () => patchesReceived,
    tusCreates: () => tusCreates,
    createEditBody: () => editBody,
    serverOffset: () => serverOffset,
    tusVersions: () => tusVersions,
    deadHeads: () => deadHeads,
  };
}

/**
 * Signs in through the real form with the fake API installed.
 *
 * @param page - The page already showing the app.
 */
async function signIn(page: Page): Promise<void> {
  await page.goto('/login');
  await page.getByLabel('Name or email').fill('sara');
  await page.getByLabel('Password').fill('secret');
  await page.getByRole('button', { name: 'Sign in' }).click();
}

/**
 * Picks the shoot file through the real input with a fixed
 * modification time, so picking the same file again after a reload
 * gives the same upload fingerprint and finds the stored resume
 * record, exactly as re-picking one unchanged file on a phone does.
 * A network-assigned pick would stamp a fresh modification time on
 * every pick and could never resume.
 *
 * @param page - The page showing the upload page.
 */
async function pickShootFile(page: Page): Promise<void> {
  await page.evaluate(() => {
    const input = document.querySelector<HTMLInputElement>('[data-testid="upload-input"]');
    if (input === null) {
      throw new Error('The upload input is not on the page.');
    }
    const file = new File([new Uint8Array(9 * 1024 * 1024).fill(7)], 'shoot.mov', {
      type: 'video/quicktime',
      lastModified: 1_700_000_000_000,
    });
    const transfer = new DataTransfer();
    transfer.items.add(file);
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

test('an operator uploads to a new edit, interrupts and resumes, and the edit reaches the inbox', async ({
  page,
}, testInfo) => {
  // The journey runs in every project, phone included: pin the
  // project's width first so a spec-level viewport pin cannot make
  // the pane projects pass at phone width without anyone noticing.
  expectProjectViewport(page, testInfo.project.name);
  const probe = await installFakeApi(page);
  await signIn(page);
  await expect(page.getByTestId('inbox-empty')).toBeVisible();

  // New edit from a format, through the empty inbox's own action.
  await page.getByTestId('inbox-new-edit').click();
  await page.getByLabel(/Title/u).fill('Reel 16');
  await page.getByTestId('edit-create').click();
  await expect(page.getByTestId('station-strip')).toBeVisible();
  expect(probe.createEditBody()).toEqual({ projectId: 'p-1', formatId: 'f-1', title: 'Reel 16' });
  await expect(page.getByTestId('station-strip')).toContainText('Script');
  await expect(page.getByTestId('station-strip')).toContainText('Approved');
  await expect(page.getByTestId('station-strip')).toContainText(
    'Queue position 3, about 12 minutes',
  );

  // Upload footage larger than one chunk, interrupt, reload the
  // page, re-pick the same file and resume from the stored record.
  await page.getByTestId('edit-upload-link').click();
  await pickShootFile(page);
  await expect(page.getByTestId('upload-file-name')).toContainText('shoot.mov');
  await page.getByTestId('upload-start').click();
  await expect.poll(() => probe.patchesReceived()).toBeGreaterThanOrEqual(1);
  await page.getByTestId('upload-pause').click();
  await expect(page.getByTestId('upload-paused')).toBeVisible();
  expect(probe.serverOffset()).toBeGreaterThan(0);
  expect(probe.tusCreates()).toBe(1);

  // The reload drops all in-memory state: only the stored resume
  // record can bring this file back as paused and resumable. The
  // shell opens on the inbox after a reload, so open the upload
  // page again as a user returning to the edit would.
  await page.reload();
  await expect(page.getByTestId('inbox-empty')).toBeVisible();
  await page.getByRole('link', { name: 'Projects' }).first().click();
  await page.getByRole('link', { name: 'Launch series' }).click();
  await page.getByRole('link', { name: 'Reel 16' }).click();
  await page.getByTestId('edit-upload-link').click();
  await expect(page.getByTestId('upload-input')).toBeVisible();
  await pickShootFile(page);
  await expect(page.getByTestId('upload-file-name')).toContainText('shoot.mov');
  await expect(page.getByTestId('upload-paused')).toBeVisible();

  await page.getByTestId('upload-start').click();
  await expect(page.getByTestId('upload-done')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('upload-percent')).toContainText('100%');
  expect(probe.serverOffset()).toBe(9 * 1024 * 1024);
  // The resume asked the server for its offset instead of creating
  // a new tus upload.
  expect(probe.tusCreates()).toBe(1);
  // Every tus request (create, HEAD, PATCH) declared the protocol
  // version, which `@tus/server` requires.
  expect(probe.tusVersions().length).toBeGreaterThanOrEqual(3);
  expect(new Set(probe.tusVersions())).toEqual(new Set(['1.0.0']));

  // Station 1 is ready for the approver: the edit is in the inbox.
  await page.getByTestId('upload-open-edit').click();
  await expect(page.getByTestId('station-strip')).toBeVisible();
  await page.getByRole('link', { name: 'Inbox' }).first().click();
  const inboxItem = page.getByTestId('inbox-item');
  await expect(inboxItem).toBeVisible();
  await expect(inboxItem).toContainText('Reel 16');
  await expect(page.getByTestId('inbox-estimate')).toContainText('10 minutes');
});

test('the project owner edits the project and adds a member; the form is absent for others', async ({
  page,
}) => {
  await installFakeApi(page);
  await signIn(page);
  await expect(page.getByTestId('inbox-empty')).toBeVisible();
  await page.getByRole('link', { name: 'Projects' }).first().click();
  await expect(page.getByTestId('projects-list')).toContainText('Launch series');
  await page.getByRole('link', { name: 'Launch series' }).click();
  await expect(page.getByTestId('project-members')).toContainText('Omid');
  await expect(page.getByTestId('project-save')).toBeVisible();
  // An empty user ID is answered inside the add-member form itself,
  // not silently dropped or shown only in the edit form.
  await page.getByTestId('project-add-member').click();
  await expect(page.getByTestId('project-member-form-error')).toContainText('Write a user ID.');
  await page.getByLabel(/User ID/u).fill('u-9');
  await page.getByTestId('project-add-member').click();
  await expect(page.getByTestId('project-members')).toContainText('Neda');
});

test('a non-owner sees no project edit or add-member controls, only the owner hint', async ({
  page,
}) => {
  await installFakeApi(page, { projectRole: 'approver' });
  await signIn(page);
  await expect(page.getByTestId('inbox-empty')).toBeVisible();
  await page.getByRole('link', { name: 'Projects' }).first().click();
  await expect(page.getByTestId('projects-list')).toContainText('Launch series');
  await page.getByRole('link', { name: 'Launch series' }).click();
  await expect(page.getByTestId('project-members')).toContainText('Omid');
  await expect(page.getByTestId('project-owner-hint')).toContainText(
    'Only the project owner can edit this project.',
  );
  await expect(page.getByTestId('project-save')).toHaveCount(0);
  await expect(page.getByTestId('project-add-member')).toHaveCount(0);
});

/**
 * Opens the upload page of edit-9 through the project and edit pages,
 * as an operator returning to the edit would.
 *
 * @param page - The signed-in page.
 */
async function openEditUpload(page: Page): Promise<void> {
  await page.getByRole('link', { name: 'Projects' }).first().click();
  await page.getByRole('link', { name: 'Launch series' }).click();
  await page.getByRole('link', { name: 'Reel 16' }).click();
  await page.getByTestId('edit-upload-link').click();
  await expect(page.getByTestId('upload-input')).toBeVisible();
}

test('saving the project keeps the owner role and the edit form', async ({ page }) => {
  await installFakeApi(page);
  await signIn(page);
  await expect(page.getByTestId('inbox-empty')).toBeVisible();
  await page.getByRole('link', { name: 'Projects' }).first().click();
  await page.getByRole('link', { name: 'Launch series' }).click();
  await expect(page.getByTestId('project-role')).toContainText('Owner');
  await page.getByLabel('Project name').fill('Launch series two');
  await page.getByTestId('project-save').click();
  await expect(page.getByRole('heading', { name: 'Launch series two' })).toBeVisible();
  // The PATCH reply had no role: the owner must not become a viewer
  // and lose the form they just used.
  await expect(page.getByTestId('project-role')).toContainText('Owner');
  await expect(page.getByTestId('project-save')).toBeVisible();
});

test('a resume record whose tus upload is gone starts a fresh upload instead of failing forever', async ({
  page,
}) => {
  const probe = await installFakeApi(page);
  await signIn(page);
  await expect(page.getByTestId('inbox-empty')).toBeVisible();
  // A record from an earlier visit, for an upload the server has
  // since expired.
  await page.evaluate(() => {
    window.localStorage.setItem(
      `cutwright.upload.shoot.mov:${String(9 * 1024 * 1024)}:1700000000000`,
      JSON.stringify({ uploadUrl: '/api/uploads/tus/dead-1', editId: 'edit-9' }),
    );
  });
  await openEditUpload(page);
  await pickShootFile(page);
  await expect(page.getByTestId('upload-paused')).toBeVisible();
  await page.getByTestId('upload-start').click();
  await expect(page.getByTestId('upload-done')).toBeVisible({ timeout: 30_000 });
  expect(probe.deadHeads()).toHaveLength(1);
  expect(probe.tusCreates()).toBe(1);
  expect(probe.serverOffset()).toBe(9 * 1024 * 1024);
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('leaving the upload page stops its running upload', async ({ page }) => {
  const probe = await installFakeApi(page);
  await signIn(page);
  await expect(page.getByTestId('inbox-empty')).toBeVisible();
  await openEditUpload(page);
  await pickShootFile(page);
  await page.getByTestId('upload-start').click();
  // The first PATCH stalls for three seconds on the fake server. Leave
  // the page while it is in flight.
  await expect.poll(() => probe.patchesReceived()).toBe(1);
  await page.getByRole('link', { name: 'Inbox' }).first().click();
  await expect(page.getByTestId('inbox-empty')).toBeVisible();
  // Without the abort on unmount, the loop would send the second
  // chunk once the stalled reply lands.
  await page.waitForTimeout(4_500);
  expect(probe.patchesReceived()).toBe(1);
});

test('each station on the edit page links to its station page, which shows the live frame', async ({
  page,
}) => {
  await installFakeApi(page);
  await page.route('**/api/stations/st-2/notes', async (route) => {
    await route.fulfill({ contentType: 'application/json', body: envelope({ notes: [] }) });
  });
  // Once the station page is open, the shell's one event stream
  // carries a station change for st-2; the frame must apply it.
  let stationPageOpen = false;
  await page.route('**/api/events', async (route) => {
    const stationChanged = {
      type: 'station.changed',
      edit: 'edit-9',
      event: {
        id: 'event-st-2',
        stationId: 'st-2',
        fromState: 'checking',
        toState: 'awaiting-approval',
        event: 'checks-passed',
        actor: 'user:u-1',
        reason: '',
        changedRanges: null,
        at: '2026-12-14T10:20:00.000Z',
      },
    };
    await route.fulfill({
      contentType: 'text/event-stream',
      body: stationPageOpen
        ? `id: 2\ndata: ${JSON.stringify(stationChanged)}\n\n`
        : 'id: 1\ndata: {"type":"hold.acquired"}\n\n',
    });
  });
  await signIn(page);
  await expect(page.getByTestId('inbox-empty')).toBeVisible();
  await page.getByRole('link', { name: 'Projects' }).first().click();
  await page.getByRole('link', { name: 'Launch series' }).click();
  await page.getByRole('link', { name: 'Reel 16' }).click();
  const links = page.getByTestId('station-link');
  await expect(links).toHaveCount(2);
  await expect(links.nth(1)).toHaveAttribute('href', '/stations/st-2?edit=edit-9');
  await links.nth(1).click();
  await expect(page).toHaveURL(/\/stations\/st-2\?edit=edit-9$/u);
  await expect(page.getByTestId('station-frame')).toBeVisible();
  await expect(page.getByTestId('station-state')).toHaveText('Queued');
  stationPageOpen = true;
  await expect(page.getByTestId('station-state')).toHaveText('Awaiting approval', {
    timeout: 15_000,
  });
});
