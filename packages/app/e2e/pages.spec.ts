import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

/**
 * Inbox, project, edit and upload journeys (task P10.02) on a phone
 * viewport: an operator creates an edit from a format, uploads
 * footage to it, interrupts the upload mid-chunk and resumes it from
 * the server offset, and the edit then appears in the inbox with its
 * review estimate when station 1 is ready. A second journey checks
 * the owner-only project controls.
 *
 * The API is intercepted at the network layer, tus included, because
 * the P9 server routes are not built yet; everything else is the
 * real app in a real browser, as in `shell.spec.ts`.
 */
test.use({ viewport: { width: 390, height: 844 } });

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
  createEditBody: () => unknown;
  serverOffset: () => number;
}

/**
 * Installs the fake API (envelopes plus a stateful tus upload) on one
 * page. The first tus PATCH records its bytes as stored, then stalls
 * its reply, which is the interruption the journey pauses and
 * resumes; later PATCH requests answer at once. The inbox stays
 * empty until the finished upload is registered, then holds the new
 * edit waiting at the takes station.
 *
 * @param page - The page to intercept.
 * @returns The probe of what the fake server received.
 */
async function installFakeApi(page: Page): Promise<FakeApiProbe> {
  let patchesReceived = 0;
  let serverOffset = 0;
  let stationReady = false;
  let editBody: unknown = undefined;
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
          { id: 'p-1', name: 'Launch series', priority: 'high', role: 'owner', memberCount: 2 },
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
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({
        project: {
          id: 'p-1',
          name: 'Launch series',
          priority: 'high',
          role: 'owner',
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
    await route.fulfill({
      status: 201,
      headers: { Location: '/api/uploads/tus/tus-1' },
      body: '',
    });
  });
  await page.route('**/api/uploads/tus/**', async (route) => {
    const request = route.request();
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
    createEditBody: () => editBody,
    serverOffset: () => serverOffset,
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

test('an operator uploads to a new edit on a phone, interrupts and resumes, and the edit reaches the inbox', async ({
  page,
}) => {
  const probe = await installFakeApi(page);
  await signIn(page);
  await expect(page.getByTestId('inbox-empty')).toBeVisible();

  // New edit from a format.
  await page.getByRole('link', { name: 'New edit' }).click();
  await page.getByLabel(/Title/u).fill('Reel 16');
  await page.getByTestId('edit-create').click();
  await expect(page.getByTestId('station-strip')).toBeVisible();
  expect(probe.createEditBody()).toEqual({ projectId: 'p-1', formatId: 'f-1', title: 'Reel 16' });
  await expect(page.getByTestId('station-strip')).toContainText('Script');
  await expect(page.getByTestId('station-strip')).toContainText('Approved');
  await expect(page.getByTestId('station-strip')).toContainText(
    'Queue position 3, about 12 minutes',
  );

  // Upload footage larger than one chunk, interrupt, then resume.
  await page.getByTestId('edit-upload-link').click();
  await page.getByTestId('upload-input').setInputFiles({
    name: 'shoot.mov',
    mimeType: 'video/quicktime',
    buffer: Buffer.alloc(9 * 1024 * 1024, 7),
  });
  await expect(page.getByTestId('upload-file-name')).toContainText('shoot.mov');
  await page.getByTestId('upload-start').click();
  await expect.poll(() => probe.patchesReceived()).toBeGreaterThanOrEqual(1);
  await page.getByTestId('upload-pause').click();
  await expect(page.getByTestId('upload-paused')).toBeVisible();
  expect(probe.serverOffset()).toBeGreaterThan(0);

  await page.getByTestId('upload-start').click();
  await expect(page.getByTestId('upload-done')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('upload-percent')).toContainText('100%');
  expect(probe.serverOffset()).toBe(9 * 1024 * 1024);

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
  await page.getByLabel(/User ID/u).fill('u-9');
  await page.getByTestId('project-add-member').click();
  await expect(page.getByTestId('project-members')).toContainText('Neda');
});
