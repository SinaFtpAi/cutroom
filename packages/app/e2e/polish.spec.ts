import { expect, test } from '@playwright/test';
import type { Locator, Page, Route } from '@playwright/test';

import { expectProjectViewport } from './viewport.js';

/**
 * Phone, accessibility and polish journeys (task P10.10): the full
 * station journey runs from the inbox through all seven stations to
 * final approval in every viewport project, including the phone; the
 * same journey completes with the keyboard alone; a range note is
 * selected and opened with the keyboard; every page fits its
 * viewport at desktop, browser-pane and phone widths with one h1, a
 * skip link and visible focus ring, phone controls are at least 44px
 * tall, Persian pages stay right-to-left without overflow, and the
 * loading, empty and error states keep their next action.
 */

/** Station names in line order. */
const STATION_NAMES = [
  'script',
  'takes',
  'rough-cut',
  'look',
  'captions',
  'graphics-sound',
  'final',
] as const;

/** The English station headings in the same order. */
const STATION_HEADINGS = [
  'Script',
  'Takes',
  'Rough cut',
  'Look',
  'Captions',
  'Graphics and sound',
  'Final',
] as const;

/** One station row in the fake server. */
interface FakeStation {
  id: string;
  editId: string;
  name: (typeof STATION_NAMES)[number];
  state: string;
  ordinal: number;
  rounds: number;
}

/** One note row in the fake server. */
interface FakeNote {
  id: string;
  stationId: string;
  authorId: string;
  scope: string;
  startFrame?: number;
  endFrame?: number;
  text: string;
  resolvedByVersionId: null;
  createdAt: string;
}

/** The fake server state one journey runs against. */
interface FakeBackend {
  stations: FakeStation[];
  notes: Record<string, FakeNote[]>;
  finalApproved: boolean;
  inboxItems: unknown[];
  inboxGate?: Promise<void> | undefined;
  projectsFail: boolean;
  approveCalls: number;
  language: 'en' | 'fa';
  /** When true, sign-in is refused (task P10.10 fix round). */
  loginFail: boolean;
  /** When true, the instance load fails, showing the shell banner. */
  instanceFail: boolean;
  /** When true, the one-edit load fails. */
  editFail: boolean;
  /** When set, the one-edit load waits for this promise. */
  editGate?: Promise<void> | undefined;
  /** When true, the one-project load fails. */
  projectDetailFail: boolean;
  /** When set, the one-project load waits for this promise. */
  projectDetailGate?: Promise<void> | undefined;
  /** When true, the station list load fails. */
  stationsFail: boolean;
  /** When set, the station list load waits for this promise. */
  stationsGate?: Promise<void> | undefined;
  /** When true, the project choices for a new edit are empty. */
  projectsEmpty: boolean;
  /** When true, the format choices for a new edit are empty. */
  formatsEmpty: boolean;
}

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
 * Builds a fresh fake backend with all seven stations.
 *
 * @returns The backend.
 */
function makeBackend(): FakeBackend {
  return {
    stations: STATION_NAMES.map((name, ordinal) => ({
      id: `station-${name}`,
      editId: 'edit-1',
      name,
      state: ordinal === 0 ? 'awaiting-approval' : 'queued',
      ordinal,
      rounds: 1,
    })),
    notes: {},
    finalApproved: false,
    inboxItems: [
      {
        id: 'station-script',
        title: 'Reel 16',
        editId: 'edit-1',
        projectId: 'p-1',
        projectName: 'Launch series',
        stationId: 'station-script',
        stationName: 'script',
        priority: 'urgent',
        deadline: '2026-12-20T00:00:00.000Z',
        waitingSince: '2026-12-14T09:00:00.000Z',
        reviewEstimateSeconds: 600,
      },
    ],
    projectsFail: false,
    approveCalls: 0,
    language: 'en',
    loginFail: false,
    instanceFail: false,
    editFail: false,
    projectDetailFail: false,
    stationsFail: false,
    projectsEmpty: false,
    formatsEmpty: false,
  };
}

/**
 * The edit summary the fake server returns.
 *
 * @param backend - The shared backend.
 * @returns The edit row.
 */
function fakeEdit(backend: FakeBackend): Record<string, unknown> {
  return {
    id: 'edit-1',
    projectId: 'p-1',
    formatId: 'f-1',
    title: 'Reel 16',
    deadline: null,
    state: backend.finalApproved ? 'done' : 'in-line',
  };
}

/**
 * Installs the fake API on one page.
 *
 * @param page - The page to intercept.
 * @param backend - The backend for this journey.
 */
async function installFakeApi(page: Page, backend: FakeBackend): Promise<void> {
  await page.route('**/api/instance', async (route) => {
    if (backend.instanceFail) {
      await route.abort();
      return;
    }
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ name: 'Demo instance', language: backend.language, theme: {} }),
    });
  });
  await page.route('**/api/auth/login', async (route) => {
    if (backend.loginFail) {
      await route.abort();
      return;
    }
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ user: { id: 'u-1', name: 'Sara', language: backend.language } }),
    });
  });
  await page.route('**/api/auth/logout', async (route) => {
    await route.fulfill({ contentType: 'application/json', body: envelope({ loggedOut: true }) });
  });
  await page.route('**/api/me/inbox', async (route) => {
    if (backend.inboxGate !== undefined) {
      await backend.inboxGate;
    }
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ items: backend.inboxItems }),
    });
  });
  await page.route('**/api/projects', async (route) => {
    if (backend.projectsFail) {
      await route.abort();
      return;
    }
    if (route.request().method() === 'POST') {
      const input = route.request().postDataJSON() as { name: string; priority: string };
      await route.fulfill({
        contentType: 'application/json',
        body: envelope({
          project: {
            id: 'p-2',
            name: input.name,
            priority: input.priority,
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
        projects: backend.projectsEmpty
          ? []
          : [{ id: 'p-1', name: 'Launch series', priority: 'high', role: 'owner', memberCount: 2 }],
      }),
    });
  });
  await page.route('**/api/projects/p-1', async (route) => {
    if (backend.projectDetailGate !== undefined) {
      await backend.projectDetailGate;
    }
    if (backend.projectDetailFail) {
      await route.abort();
      return;
    }
    if (route.request().method() === 'PATCH') {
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
          role: 'owner',
          memberCount: 2,
          members: [
            { userId: 'u-1', name: 'Sara', role: 'owner' },
            { userId: 'u-2', name: 'Omid', role: 'operator' },
          ],
          edits: [fakeEdit(backend)],
        },
      }),
    });
  });
  await page.route('**/api/formats', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({
        formats: backend.formatsEmpty
          ? []
          : [{ id: 'f-1', kind: 'reel', creatorSlug: 'demo', displayName: 'Demo reel' }],
      }),
    });
  });
  await page.route('**/api/edits', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ edit: fakeEdit(backend) }),
    });
  });
  await page.route('**/api/edits/edit-1/stations', async (route) => {
    if (backend.stationsGate !== undefined) {
      await backend.stationsGate;
    }
    if (backend.stationsFail) {
      await route.abort();
      return;
    }
    // The shell station row schema is strict and carries no editId
    // or round count; the station page reads the same route through
    // its own tolerant client.
    const stations = backend.stations.map((station) => ({
      id: station.id,
      name: station.name,
      state: station.state,
      ordinal: station.ordinal,
    }));
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ stations }),
    });
  });
  await page.route('**/api/edits/edit-1', async (route) => {
    if (backend.editGate !== undefined) {
      await backend.editGate;
    }
    if (backend.editFail) {
      await route.abort();
      return;
    }
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ edit: fakeEdit(backend) }),
    });
  });
  await page.route('**/api/stations/*/notes', async (route) => {
    const stationId = route.request().url().split('/').at(-2) ?? 'station-script';
    const stored = backend.notes[stationId] ?? [];
    if (route.request().method() === 'POST') {
      const input = route.request().postDataJSON() as Partial<FakeNote>;
      const note: FakeNote = {
        id: `note-${String(stored.length + 1)}`,
        stationId,
        authorId: 'u-1',
        scope: input.scope ?? 'station',
        ...(input.startFrame === undefined ? {} : { startFrame: input.startFrame }),
        ...(input.endFrame === undefined ? {} : { endFrame: input.endFrame }),
        text: input.text ?? '',
        resolvedByVersionId: null,
        createdAt: '2026-12-14T10:00:00.000Z',
      };
      backend.notes[stationId] = [...stored, note];
      await route.fulfill({ contentType: 'application/json', body: envelope({ note }) });
      return;
    }
    await route.fulfill({ contentType: 'application/json', body: envelope({ notes: stored }) });
  });
  await page.route('**/api/stations/*/approve', async (route) => {
    const stationId = route.request().url().split('/').at(-2) ?? 'station-script';
    backend.approveCalls += 1;
    const index = backend.stations.findIndex((station) => station.id === stationId);
    const current = backend.stations[index];
    const next = backend.stations[index + 1];
    if (current !== undefined) {
      current.state = 'approved';
    }
    if (next?.state === 'queued') {
      next.state = 'awaiting-approval';
    }
    if (next === undefined) {
      backend.finalApproved = true;
    }
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({
        stationId,
        state: 'approved',
        ...(next === undefined ? {} : { nextStationId: next.id }),
      }),
    });
  });
  await page.route('**/api/stations/*/hold', async (route) => {
    const stationId = route.request().url().split('/').at(-2) ?? 'station-script';
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({
        hold: {
          stationId,
          userId: 'u-1',
          userName: 'Sara',
          acquiredAt: '2026-12-14T10:00:00.000Z',
          renewedAt: '2026-12-14T10:00:00.000Z',
          expiresAt: '2999-01-01T00:00:00.000Z',
        },
      }),
    });
  });
  await page.route('**/api/stations/*/release', async (route) => {
    await route.fulfill({ contentType: 'application/json', body: envelope({ released: true }) });
  });
  await page.route('**/api/stations/*/request-changes', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ state: 'changes-requested' }),
    });
  });
  await page.route('**/api/stations/*/redo', async (route) => {
    await route.fulfill({ contentType: 'application/json', body: envelope({ state: 'drafting' }) });
  });
  await page.route('**/api/events', async (route: Route) => {
    await route.fulfill({
      contentType: 'text/event-stream',
      body: 'id: 1\ndata: {"type":"hold.acquired"}\n\n',
    });
  });
}

/**
 * Signs in through the real form.
 *
 * @param page - The page already showing the app.
 * @param language - Which language the form is in.
 */
async function signIn(page: Page, language: 'en' | 'fa' = 'en'): Promise<void> {
  await page.goto('/login');
  await page.getByLabel(language === 'fa' ? 'نام یا ایمیل' : 'Name or email').fill('sara');
  await page.getByLabel(language === 'fa' ? 'گذرواژه' : 'Password').fill('secret');
  await page.getByRole('button', { name: language === 'fa' ? 'ورود' : 'Sign in' }).click();
}

/**
 * Presses Tab until the locator holds focus.
 *
 * @param page - The page.
 * @param locator - The element that must receive focus.
 * @param maxSteps - Tab presses before failing.
 */
async function tabUntilFocused(page: Page, locator: Locator, maxSteps = 60): Promise<void> {
  for (let step = 0; step < maxSteps; step += 1) {
    await page.keyboard.press('Tab');
    const focused = await locator
      .evaluate((element) => element === document.activeElement)
      .catch(() => false);
    if (focused) {
      return;
    }
  }
  throw new Error('Tab never reached the element.');
}

/**
 * Presses Shift+Tab until the element with a test id holds focus.
 *
 * @param page - The page.
 * @param testId - The `data-testid` that must receive focus.
 * @param maxSteps - Shift+Tab presses before failing.
 */
async function shiftTabUntilTestId(page: Page, testId: string, maxSteps = 60): Promise<void> {
  for (let step = 0; step < maxSteps; step += 1) {
    await page.keyboard.press('Shift+Tab');
    const focused = await page.evaluate(
      (wanted) => (document.activeElement as HTMLElement | null)?.dataset.testid === wanted,
      testId,
    );
    if (focused) {
      return;
    }
  }
  throw new Error(`Shift+Tab never reached ${testId}.`);
}

/**
 * Fails when the document scrolls sideways at the active viewport.
 *
 * @param page - The page to check.
 */
async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(
    overflow.scrollWidth,
    `page is ${String(overflow.scrollWidth)}px wide in a ${String(overflow.innerWidth)}px viewport`,
  ).toBeLessThanOrEqual(overflow.innerWidth + 1);
}

/**
 * Fails when a page has no single visible h1 or skips a heading level.
 *
 * @param page - The page to check.
 */
async function expectHeadingStructure(page: Page): Promise<void> {
  const levels = await page.locator('h1, h2, h3, h4, h5, h6').evaluateAll((elements) =>
    elements
      .filter((element) => {
        const rect = element.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      })
      .map((element) => Number(element.tagName.slice(1))),
  );
  expect(
    levels.filter((level) => level === 1),
    'exactly one h1',
  ).toHaveLength(1);
  expect(levels[0], 'page starts at h1').toBe(1);
  for (let index = 1; index < levels.length; index += 1) {
    const current = levels[index] ?? 1;
    const previous = levels[index - 1] ?? 1;
    expect(
      current - previous,
      `heading jumps from h${String(previous)} to h${String(current)}`,
    ).toBeLessThanOrEqual(1);
  }
}

/**
 * Fails when a visible control on a touch layout is shorter than 44px
 * (design spec section 4 and section 9).
 *
 * @param page - The page to check.
 */
async function expectTouchTargets(page: Page): Promise<void> {
  const tooSmall = await page.evaluate(() => {
    const selectors = [
      'button',
      'a:not(.skip-link)',
      'input:not([type="checkbox"]):not([type="radio"])',
      'select',
      'textarea',
    ];
    const results: string[] = [];
    for (const element of document.querySelectorAll<HTMLElement>(selectors.join(','))) {
      const rect = element.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) {
        continue;
      }
      if ((element as HTMLButtonElement).disabled) {
        continue;
      }
      if (rect.height < 43.5) {
        const label =
          element.getAttribute('data-testid') ?? element.textContent.trim().slice(0, 30);
        results.push(`${element.tagName.toLowerCase()} ${label}: ${String(rect.height)}px`);
      }
    }
    return results;
  });
  expect(tooSmall, tooSmall.join('; ')).toEqual([]);
}

test('runs the full station journey from the inbox through all seven stations to final approval', async ({
  page,
}, testInfo) => {
  expectProjectViewport(page, testInfo.project.name);
  const backend = makeBackend();
  await installFakeApi(page, backend);
  await signIn(page);
  await expect(page.getByTestId('inbox-item')).toContainText('Reel 16');
  await page.getByTestId('inbox-item').getByRole('link').click();
  await expect(page.getByTestId('station-strip')).toBeVisible();
  await expect(page.getByTestId('station-link')).toHaveCount(7);
  await expectNoHorizontalOverflow(page);
  await page.getByTestId('station-link').first().click();

  for (const [index, heading] of STATION_HEADINGS.entries()) {
    const frame = page.getByTestId('station-frame');
    await expect(frame).toBeVisible();
    await expect(frame.getByRole('heading', { level: 1 })).toHaveText(heading);
    await expect(page.getByTestId('station-state')).toHaveText('Awaiting approval');
    await expectNoHorizontalOverflow(page);
    await expectHeadingStructure(page);
    if (index < STATION_HEADINGS.length - 1) {
      await page.getByTestId('station-approve').click();
    } else {
      await page.getByTestId('station-approve').click();
      await expect(page.getByTestId('station-approve')).toHaveText('Confirm final approval');
      await page.getByTestId('station-approve').click();
    }
  }
  await expect(page).toHaveURL(/\/edits\/edit-1$/u);
  await expect(page.getByTestId('edit-state')).toHaveText('Done');
  expect(backend.finalApproved).toBe(true);
  expect(backend.approveCalls).toBe(7);
});

test('approves from inbox to final using only the keyboard', async ({ page }, testInfo) => {
  expectProjectViewport(page, testInfo.project.name);
  const backend = makeBackend();
  await installFakeApi(page, backend);
  await page.goto('/login');

  const nameField = page.getByLabel('Name or email');
  await tabUntilFocused(page, nameField);
  await page.keyboard.type('sara');
  const passwordField = page.getByLabel('Password');
  await tabUntilFocused(page, passwordField);
  await page.keyboard.type('secret');
  await tabUntilFocused(page, page.getByTestId('sign-in-submit'));
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('inbox-item')).toBeVisible();

  const inboxLink = page.getByTestId('inbox-item').getByRole('link');
  await tabUntilFocused(page, inboxLink);
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('station-strip')).toBeVisible();
  const firstStationLink = page.getByTestId('station-link').first();
  await tabUntilFocused(page, firstStationLink);
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('station-frame')).toBeVisible();

  for (let index = 0; index < STATION_NAMES.length - 1; index += 1) {
    await expect(page.getByTestId('station-frame').getByRole('heading', { level: 1 })).toHaveText(
      STATION_HEADINGS[index] ?? '',
    );
    await expect(page.getByTestId('station-state')).toHaveText('Awaiting approval');
    await page.keyboard.press('a');
  }
  await expect(page.getByTestId('station-frame').getByRole('heading', { level: 1 })).toHaveText(
    'Final',
  );
  await expect(page.getByTestId('station-state')).toHaveText('Awaiting approval');
  await page.keyboard.press('Control+Enter');
  await expect(page.getByTestId('station-approve')).toHaveText('Confirm final approval');
  await page.keyboard.press('Control+Enter');
  await expect(page).toHaveURL(/\/edits\/edit-1$/u);
  await expect(page.getByTestId('edit-state')).toHaveText('Done');
});

test('selects a range and opens a note on it using only the keyboard', async ({ page }) => {
  const notes: FakeNote[] = [];
  await page.route('**/api/stations/station-captions/notes', async (route) => {
    if (route.request().method() === 'POST') {
      const input = route.request().postDataJSON() as Partial<FakeNote>;
      const note: FakeNote = {
        id: `note-${String(notes.length + 1)}`,
        stationId: 'station-captions',
        authorId: 'u-1',
        scope: input.scope ?? 'range',
        ...(input.startFrame === undefined ? {} : { startFrame: input.startFrame }),
        ...(input.endFrame === undefined ? {} : { endFrame: input.endFrame }),
        text: input.text ?? '',
        resolvedByVersionId: null,
        createdAt: '2026-12-14T10:00:00.000Z',
      };
      notes.push(note);
      await route.fulfill({ contentType: 'application/json', body: envelope({ note }) });
      return;
    }
    await route.fulfill({ contentType: 'application/json', body: envelope({ notes }) });
  });
  await page.route(/^http:\/\/127\.0\.0\.1:5173\/player-harness\?/, async (route) => {
    await route.fulfill({
      contentType: 'text/html',
      body:
        '<!doctype html><title>player harness</title><div id="root"></div>' +
        '<script type="module" src="/test/player-harness.tsx"></script>',
    });
  });
  await page.goto(
    '/player-harness?station=station-captions&lang=en&total=480&rateNum=30&rateDen=1',
  );
  await expect(page.getByTestId('player')).toBeVisible();

  await page.getByTestId('player').focus();
  for (let step = 0; step < 12; step += 1) {
    await page.keyboard.press('Shift+ArrowRight');
  }
  await expect(page.getByTestId('player-frame')).toContainText('Frame 120');
  for (let step = 0; step < 60; step += 1) {
    const onTrack = await page.evaluate(
      () => (document.activeElement as HTMLElement | null)?.dataset.testid === 'timeline-track',
    );
    if (onTrack) {
      break;
    }
    await page.keyboard.press('Tab');
  }
  await expect
    .poll(() =>
      page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.testid ?? ''),
    )
    .toBe('timeline-track');
  await page.keyboard.press('i');
  await expect(page.getByTestId('harness-selection')).toHaveText('range:120-121');

  await page.getByTestId('player').focus();
  for (let step = 0; step < 12; step += 1) {
    await page.keyboard.press('Shift+ArrowRight');
  }
  await expect(page.getByTestId('player-frame')).toContainText('Frame 240');
  for (let step = 0; step < 60; step += 1) {
    const onTrack = await page.evaluate(
      () => (document.activeElement as HTMLElement | null)?.dataset.testid === 'timeline-track',
    );
    if (onTrack) {
      break;
    }
    await page.keyboard.press('Tab');
  }
  await expect
    .poll(() =>
      page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset.testid ?? ''),
    )
    .toBe('timeline-track');
  await page.keyboard.press('o');
  await expect(page.getByTestId('harness-selection')).toHaveText('range:120-241');

  const noteText = page.getByTestId('range-note-text');
  await tabUntilFocused(page, noteText);
  await page.keyboard.type('Tighten this line.');
  const submit = page.getByTestId('range-note-submit');
  await tabUntilFocused(page, submit);
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('note-mark')).toHaveCount(1);
  // Before opening, the playhead is at 240 and no note is selected:
  // the assertions after Enter must be able to fail, unlike the
  // selection range, which Enter leaves unchanged (P10.10 fix round).
  await expect(page.getByTestId('harness-frame')).toHaveText('frame:240');
  await expect(page.getByTestId('harness-note-selected')).toHaveText('note:none');
  await shiftTabUntilTestId(page, 'note-mark');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('harness-frame')).toHaveText('frame:120');
  await expect(page.getByTestId('player-frame')).toContainText('Frame 120');
  await expect(page.getByTestId('harness-selection')).toHaveText('range:120-241');
  await expect(page.getByTestId('harness-note-selected')).toHaveText('note:note-1');
});

test('every page fits its viewport, has one h1, a skip link and a visible focus ring', async ({
  page,
}, testInfo) => {
  expectProjectViewport(page, testInfo.project.name);
  const backend = makeBackend();
  await installFakeApi(page, backend);

  await page.goto('/login');
  await expect(page.getByRole('heading', { name: 'Sign in to Cutwright' })).toBeVisible();
  await page.keyboard.press('Tab');
  const skipLink = page.locator('.skip-link');
  await expect(skipLink).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('#main')).toBeFocused();
  await expectNoHorizontalOverflow(page);
  await expectHeadingStructure(page);
  await page.keyboard.press('Tab');
  const focusStyle = await page.evaluate(() => {
    const active = document.activeElement;
    if (active === null) {
      return null;
    }
    const style = getComputedStyle(active);
    return { style: style.outlineStyle, width: style.outlineWidth };
  });
  expect(focusStyle).toEqual({ style: 'solid', width: '2px' });
  if (testInfo.project.name === 'phone') {
    await expectTouchTargets(page);
  }

  await signIn(page);
  const checkPage = async (ready: string): Promise<void> => {
    await expect(page.getByTestId(ready)).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await expectHeadingStructure(page);
    if (testInfo.project.name === 'phone') {
      await expectTouchTargets(page);
    }
  };
  const nav = page.getByTestId('app-nav');

  await checkPage('inbox-item');
  await nav.getByRole('link', { name: 'Projects' }).click();
  await checkPage('projects-list');
  await page.getByRole('link', { name: 'Launch series' }).click();
  await checkPage('project-members');
  await nav.getByRole('link', { name: 'New edit' }).click();
  await checkPage('edit-create');
  await nav.getByRole('link', { name: 'Inbox' }).click();
  await page.getByTestId('inbox-item').getByRole('link').click();
  await checkPage('station-strip');
  await page.getByTestId('edit-upload-link').click();
  await checkPage('upload-input');
  await nav.getByRole('link', { name: 'Inbox' }).click();
  await page.getByTestId('inbox-item').getByRole('link').click();
  await page.getByTestId('station-link').first().click();
  await checkPage('station-frame');
});

test('Persian pages render right to left at every viewport without horizontal overflow', async ({
  page,
}, testInfo) => {
  expectProjectViewport(page, testInfo.project.name);
  const backend = makeBackend();
  backend.language = 'fa';
  await installFakeApi(page, backend);
  await signIn(page, 'fa');
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page.getByTestId('inbox-item')).toContainText('Reel 16');
  await expectNoHorizontalOverflow(page);
  await expectHeadingStructure(page);
  await page.getByTestId('inbox-item').getByRole('link').click();
  await expect(page.getByTestId('station-strip')).toBeVisible();
  await expectNoHorizontalOverflow(page);
  await expectHeadingStructure(page);
});

test('inbox shows loading, then the empty state with its New edit action; new edit recovers from an error', async ({
  page,
}) => {
  const backend = makeBackend();
  backend.inboxItems = [];
  let releaseInbox: () => void = () => undefined;
  backend.inboxGate = new Promise<void>((resolve) => {
    releaseInbox = resolve;
  });
  await installFakeApi(page, backend);
  await signIn(page);
  await expect(page.getByTestId('inbox-loading')).toBeVisible();
  await expect(page.getByTestId('inbox-empty')).toHaveCount(0);
  releaseInbox();
  await expect(page.getByTestId('inbox-empty')).toBeVisible();
  await expect(page.getByTestId('inbox-new-edit')).toBeVisible();
  await expect(page.getByTestId('inbox-new-edit')).toHaveAttribute('href', '/edits/new');

  backend.projectsFail = true;
  await page.getByTestId('inbox-new-edit').click();
  await expect(page.getByTestId('new-edit-error')).toBeVisible();
  await expect(page.getByTestId('new-edit-retry')).toBeVisible();
  backend.projectsFail = false;
  await page.getByTestId('new-edit-retry').click();
  await expect(page.getByTestId('edit-create')).toBeVisible();
});

test('edit, project and station loading and error states keep the page h1 first', async ({
  page,
}) => {
  const backend = makeBackend();
  await installFakeApi(page, backend);

  // The instance banner sits after the routed page, so the sign-in
  // h1 still opens the heading outline while it shows.
  backend.instanceFail = true;
  await page.goto('/login');
  await expect(page.getByTestId('instance-error')).toBeVisible();
  await expectHeadingStructure(page);
  backend.instanceFail = false;
  await page.getByTestId('instance-retry').click();
  await expect(page.getByTestId('instance-error')).toHaveCount(0);

  await signIn(page);
  await expect(page.getByTestId('inbox-item')).toBeVisible();
  const nav = page.getByTestId('app-nav');

  // Edit page: loading behind a held reply, then a failed load. The
  // journey moves inside the app (nav links), never by reloading:
  // a cold load at a signed-in address races the session restore.
  let releaseEdit: () => void = () => undefined;
  backend.editGate = new Promise<void>((resolve) => {
    releaseEdit = resolve;
  });
  await page.getByTestId('inbox-item').getByRole('link').click();
  await expect(page.getByTestId('edit-loading')).toBeVisible();
  await expectHeadingStructure(page);
  releaseEdit();
  backend.editGate = undefined;
  await expect(page.getByTestId('station-strip')).toBeVisible();

  backend.editFail = true;
  await nav.getByRole('link', { name: 'Projects' }).click();
  await expect(page.getByTestId('projects-list')).toBeVisible();
  await page.getByRole('link', { name: 'Launch series' }).click();
  await expect(page.getByTestId('project-members')).toBeVisible();
  await page.getByRole('link', { name: 'Reel 16' }).click();
  await expect(page.getByTestId('edit-error')).toBeVisible();
  await expectHeadingStructure(page);
  backend.editFail = false;
  await page.getByTestId('edit-retry').click();
  await expect(page.getByTestId('station-strip')).toBeVisible();

  // Project page: loading behind a held reply, then a failed load.
  let releaseProject: () => void = () => undefined;
  backend.projectDetailGate = new Promise<void>((resolve) => {
    releaseProject = resolve;
  });
  await nav.getByRole('link', { name: 'Projects' }).click();
  await expect(page.getByTestId('projects-list')).toBeVisible();
  await page.getByRole('link', { name: 'Launch series' }).click();
  await expect(page.getByTestId('project-loading')).toBeVisible();
  await expectHeadingStructure(page);
  releaseProject();
  backend.projectDetailGate = undefined;
  await expect(page.getByTestId('project-members')).toBeVisible();

  backend.projectDetailFail = true;
  await nav.getByRole('link', { name: 'Inbox' }).click();
  await expect(page.getByTestId('inbox-item')).toBeVisible();
  await nav.getByRole('link', { name: 'Projects' }).click();
  await expect(page.getByTestId('projects-list')).toBeVisible();
  await page.getByRole('link', { name: 'Launch series' }).click();
  await expect(page.getByTestId('project-error')).toBeVisible();
  await expectHeadingStructure(page);
  backend.projectDetailFail = false;
  await page.getByTestId('project-retry').click();
  await expect(page.getByTestId('project-members')).toBeVisible();

  // Station page: loading behind a held reply, then a failed load.
  await page.getByRole('link', { name: 'Reel 16' }).click();
  await expect(page.getByTestId('station-strip')).toBeVisible();
  let releaseStations: () => void = () => undefined;
  backend.stationsGate = new Promise<void>((resolve) => {
    releaseStations = resolve;
  });
  await page.getByTestId('station-link').first().click();
  await expect(page.getByTestId('station-page-loading')).toBeVisible();
  await expectHeadingStructure(page);
  releaseStations();
  backend.stationsGate = undefined;
  await expect(page.getByTestId('station-frame')).toBeVisible();
  await expectHeadingStructure(page);

  await nav.getByRole('link', { name: 'Inbox' }).click();
  await expect(page.getByTestId('inbox-item')).toBeVisible();
  await page.getByTestId('inbox-item').getByRole('link').click();
  await expect(page.getByTestId('station-strip')).toBeVisible();
  backend.stationsFail = true;
  await page.getByTestId('station-link').first().click();
  await expect(page.getByTestId('station-page-error')).toBeVisible();
  await expectHeadingStructure(page);
  backend.stationsFail = false;
  await page.getByTestId('station-page-retry').click();
  await expect(page.getByTestId('station-frame')).toBeVisible();
});

test('form errors mark only the failing field invalid: sign-in, project and new edit', async ({
  page,
}) => {
  const backend = makeBackend();
  await installFakeApi(page, backend);

  // Sign-in: a refused attempt marks both credential fields and
  // points both at the findings region.
  backend.loginFail = true;
  await page.goto('/login');
  const nameField = page.getByLabel('Name or email');
  const passwordField = page.getByLabel('Password');
  await nameField.fill('sara');
  await passwordField.fill('secret');
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('findings')).toBeVisible();
  await expect(nameField).toHaveAttribute('aria-invalid', 'true');
  await expect(nameField).toHaveAttribute('aria-describedby', 'sign-in-findings');
  await expect(passwordField).toHaveAttribute('aria-invalid', 'true');
  await expect(passwordField).toHaveAttribute('aria-describedby', 'sign-in-findings');
  backend.loginFail = false;
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('inbox-item')).toBeVisible();

  // Project create: an empty name marks the name input only.
  await page.getByTestId('app-nav').getByRole('link', { name: 'Projects' }).click();
  await expect(page.getByTestId('projects-list')).toBeVisible();
  await page.getByTestId('project-create').click();
  await expect(page.getByTestId('project-form-error')).toContainText('Write a project name.');
  const projectName = page.locator('input[name="projectName"]');
  const projectPriority = page.locator('select[name="projectPriority"]');
  await expect(projectName).toHaveAttribute('aria-invalid', 'true');
  await expect(projectName).toHaveAttribute('aria-describedby', 'project-create-error');
  await expect(projectPriority).not.toHaveAttribute('aria-invalid', 'true');
  await expect(projectPriority).not.toHaveAttribute('aria-describedby', 'project-create-error');

  // New edit, title: only the title input is invalid.
  await page.getByTestId('app-nav').getByRole('link', { name: 'New edit' }).click();
  await expect(page.getByTestId('edit-create')).toBeVisible();
  const editTitle = page.locator('input[name="editTitle"]');
  const editProject = page.locator('select[name="editProject"]');
  const editFormat = page.locator('select[name="editFormat"]');
  await page.getByTestId('edit-create').click();
  await expect(page.getByTestId('edit-form-error')).toContainText('Write an edit title.');
  await expect(editTitle).toHaveAttribute('aria-invalid', 'true');
  await expect(editTitle).toHaveAttribute('aria-describedby', 'edit-form-error');
  await expect(editProject).toHaveAttribute('aria-invalid', 'false');
  await expect(editProject).not.toHaveAttribute('aria-describedby', 'edit-form-error');
  await expect(editFormat).toHaveAttribute('aria-invalid', 'false');

  // New edit, project: a valid title must not be announced invalid.
  // Leave and return so the form remounts against the empty choices.
  backend.projectsEmpty = true;
  await page.getByTestId('app-nav').getByRole('link', { name: 'Inbox' }).click();
  await expect(page.getByTestId('inbox-item')).toBeVisible();
  await page.getByTestId('app-nav').getByRole('link', { name: 'New edit' }).click();
  await expect(page.getByTestId('edit-create')).toBeVisible();
  await page.locator('input[name="editTitle"]').fill('Reel 16');
  await page.getByTestId('edit-create').click();
  await expect(page.getByTestId('edit-form-error')).toContainText('Choose a project.');
  await expect(page.locator('input[name="editTitle"]')).toHaveAttribute('aria-invalid', 'false');
  await expect(page.locator('input[name="editTitle"]')).not.toHaveAttribute(
    'aria-describedby',
    'edit-form-error',
  );
  await expect(page.locator('select[name="editProject"]')).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('select[name="editProject"]')).toHaveAttribute(
    'aria-describedby',
    'edit-form-error',
  );
  await expect(page.locator('select[name="editFormat"]')).toHaveAttribute('aria-invalid', 'false');

  // New edit, format: only the format select is invalid.
  backend.projectsEmpty = false;
  backend.formatsEmpty = true;
  await page.getByTestId('app-nav').getByRole('link', { name: 'Inbox' }).click();
  await expect(page.getByTestId('inbox-item')).toBeVisible();
  await page.getByTestId('app-nav').getByRole('link', { name: 'New edit' }).click();
  await expect(page.getByTestId('edit-create')).toBeVisible();
  await page.locator('input[name="editTitle"]').fill('Reel 16');
  await page.getByTestId('edit-create').click();
  await expect(page.getByTestId('edit-form-error')).toContainText('Choose a format.');
  await expect(page.locator('input[name="editTitle"]')).toHaveAttribute('aria-invalid', 'false');
  await expect(page.locator('select[name="editProject"]')).toHaveAttribute('aria-invalid', 'false');
  await expect(page.locator('select[name="editFormat"]')).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('select[name="editFormat"]')).toHaveAttribute(
    'aria-describedby',
    'edit-form-error',
  );
  backend.formatsEmpty = false;
});
