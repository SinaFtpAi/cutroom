import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';

/**
 * Station frame journeys (task P10.03): two users on one station see
 * each other's presence, the second takes over after the first hold
 * expires with a visible notice, and approving moves to the next
 * station live in both browsers. A second journey proves final
 * approval asks its one confirmation (and that the approve shortcut
 * never does it silently).
 *
 * The harness page mounts the real frame; the API is intercepted at
 * the network layer with one fake backend shared by both pages in a
 * test, because the P9 server routes (P9.09) are not built yet.
 * Stream connections stay open until the fake backend broadcasts,
 * so each browser receives the same events the server would send.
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
 * One fake hold row.
 */
interface FakeHold {
  stationId: string;
  userId: string;
  userName: string;
  acquiredAt: string;
  renewedAt: string;
  expiresAt: string;
}

/**
 * The shared fake backend one journey runs against.
 */
interface FakeBackend {
  stations: {
    id: string;
    editId: string;
    name: string;
    state: string;
    ordinal: number;
    rounds: number;
  }[];
  hold: FakeHold | null;
  notes: Record<string, unknown>[];
  /** Every broadcast payload in order; each browser drains its own cursor. */
  events: string[];
  waiters: (() => void)[];
  eventSeq: number;
}

/**
 * Builds a fresh backend for one journey.
 *
 * @param finalState - State of the final station row.
 * @returns The backend.
 */
function makeBackend(finalState: string): FakeBackend {
  return {
    stations: [
      {
        id: 'station-captions',
        editId: 'edit-1',
        name: 'captions',
        state: 'awaiting-approval',
        ordinal: 4,
        rounds: 1,
      },
      {
        id: 'station-final',
        editId: 'edit-1',
        name: 'final',
        state: finalState,
        ordinal: 5,
        rounds: 0,
      },
    ],
    hold: null,
    notes: [],
    events: [],
    waiters: [],
    eventSeq: 0,
  };
}

/**
 * Sends one event payload to every open stream connection.
 *
 * @param backend - The shared backend.
 * @param event - The stream event value.
 */
function broadcast(backend: FakeBackend, event: unknown): void {
  // Queue first, then wake the open streams: a browser that is
  // between reconnects still receives the event on its next
  // connection, instead of losing it to the reconnect gap.
  backend.events.push(JSON.stringify(event));
  const waiters = backend.waiters.splice(0, backend.waiters.length);
  for (const waiter of waiters) {
    waiter();
  }
}

/**
 * The station changed event the fake server broadcasts on approve.
 *
 * @param stationId - The approved station.
 * @param userId - The approver.
 * @param fromState - The state before approval.
 * @returns The stream event value.
 */
function stationChangedEvent(
  stationId: string,
  userId: string,
  fromState: string,
): Record<string, unknown> {
  return {
    type: 'station.changed',
    edit: 'edit-1',
    event: {
      id: `event-${stationId}`,
      stationId,
      fromState,
      toState: 'approved',
      event: 'approve',
      actor: `user:${userId}`,
      reason: '',
      changedRanges: null,
      at: '2026-12-14T10:20:00.000Z',
    },
  };
}

/**
 * Installs the fake station API on one page.
 *
 * @param page - The page to intercept.
 * @param backend - The backend shared with the other browser.
 * @param user - The signed-in user of this page.
 */
async function installFakeApi(
  page: Page,
  backend: FakeBackend,
  user: { id: string; name: string },
): Promise<void> {
  await page.route('**/api/edits/edit-1/stations', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ stations: backend.stations }),
    });
  });
  await page.route('**/api/stations/*/notes', async (route) => {
    const stationId = route.request().url().split('/').at(-2) ?? 'station-captions';
    if (route.request().method() === 'POST') {
      const input = route.request().postDataJSON() as { scope: string; text: string };
      const note = {
        id: `note-${String(backend.notes.length + 1)}`,
        stationId,
        authorId: user.id,
        scope: input.scope,
        text: input.text,
        resolvedByVersionId: null,
        createdAt: '2026-12-14T10:00:00.000Z',
      };
      backend.notes.push(note);
      broadcast(backend, { type: 'note.added', edit: 'edit-1', station: stationId, note });
      await route.fulfill({ contentType: 'application/json', body: envelope({ note }) });
      return;
    }
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ notes: backend.notes }),
    });
  });
  await page.route('**/api/stations/*/hold', async (route) => {
    const stationId = route.request().url().split('/').at(-2) ?? 'station-captions';
    const previous = backend.hold;
    const now = new Date();
    const hold: FakeHold = {
      stationId,
      userId: user.id,
      userName: user.name,
      acquiredAt: now.toISOString(),
      renewedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 600_000).toISOString(),
    };
    backend.hold = hold;
    if (previous !== null && previous.userId !== user.id) {
      broadcast(backend, {
        type: 'hold.taken-over',
        edit: 'edit-1',
        hold,
        previousUserId: previous.userId,
      });
    } else {
      broadcast(backend, { type: 'hold.acquired', edit: 'edit-1', hold });
    }
    await route.fulfill({ contentType: 'application/json', body: envelope({ hold }) });
  });
  await page.route('**/api/stations/*/release', async (route) => {
    const stationId = route.request().url().split('/').at(-2) ?? 'station-captions';
    const userId = backend.hold?.userId ?? user.id;
    backend.hold = null;
    broadcast(backend, { type: 'hold.released', edit: 'edit-1', station: stationId, userId });
    await route.fulfill({ contentType: 'application/json', body: envelope({ released: true }) });
  });
  await page.route('**/api/stations/*/approve', async (route) => {
    const stationId = route.request().url().split('/').at(-2) ?? 'station-captions';
    const station = backend.stations.find((candidate) => candidate.id === stationId);
    const fromState = station?.state ?? 'awaiting-approval';
    if (station !== undefined) {
      station.state = 'approved';
    }
    broadcast(backend, stationChangedEvent(stationId, user.id, fromState));
    const index = backend.stations.findIndex((candidate) => candidate.id === stationId);
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({
        stationId,
        state: 'approved',
        nextStationId: backend.stations[index + 1]?.id,
      }),
    });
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
  // This page's cursor into the shared event log: reconnects resume
  // where the last connection stopped, like Last-Event-ID on a real
  // server.
  let deliveredCount = 0;
  await page.route('**/api/events', async (route: Route) => {
    // Hold the stream open until the backend broadcasts, then end it:
    // the real client reconnects with its last event id, exactly as
    // it would after a server restart.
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
 * Opens the station frame harness for one user.
 *
 * @param page - The page to open.
 * @param user - The signed-in user.
 * @param stationId - The station to show.
 * @returns The harness URL on the page.
 */
async function openHarness(
  page: Page,
  user: { id: string; name: string },
  stationId: string,
): Promise<void> {
  await page.route(/^http:\/\/127\.0\.0\.1:5173\/station-harness\?/, async (route) => {
    await route.fulfill({
      contentType: 'text/html',
      body:
        '<!doctype html><title>station harness</title><div id="root"></div>' +
        '<script type="module" src="/test/station-harness.tsx"></script>',
    });
  });
  const query = new URLSearchParams({
    user: user.id,
    name: user.name,
    lang: 'en',
    station: stationId,
  });
  await page.goto(`/station-harness?${query.toString()}`);
  await expect(page.getByTestId('station-frame')).toBeVisible();
}

test('two users see presence, take over after expiry, and approve moves live in both browsers', async ({
  browser,
}) => {
  const backend = makeBackend('queued');
  const contextA = await browser.newContext();
  const contextB = await browser.newContext();
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();
  const sara = { id: 'user-sara', name: 'Sara' };
  const omar = { id: 'user-omar', name: 'Omar' };
  await installFakeApi(pageA, backend, sara);
  await installFakeApi(pageB, backend, omar);
  await openHarness(pageA, sara, 'station-captions');
  await openHarness(pageB, omar, 'station-captions');
  await expect(pageA.getByTestId('station-state')).toHaveText('Awaiting approval');
  await expect(pageB.getByTestId('station-state')).toHaveText('Awaiting approval');

  // Sara takes the hold; Omar sees her presence without a reload.
  await pageA.getByTestId('hold-take').click();
  await expect(pageB.getByTestId('station-hold')).toContainText('Sara is reviewing this station.');
  await expect(pageA.getByTestId('station-hold')).toContainText('You are holding this station.');

  // The hold expires; Sara is told, and Omar can take over.
  if (backend.hold !== null) {
    backend.hold.expiresAt = '2020-01-01T00:00:00.000Z';
  }
  broadcast(backend, {
    type: 'hold.expired',
    edit: 'edit-1',
    station: 'station-captions',
    userId: 'user-sara',
  });
  await expect(pageA.getByTestId('station-notice')).toContainText('Your hold expired');
  await pageB.getByTestId('hold-take').click();

  // The takeover is visible to the previous holder.
  await expect(pageA.getByTestId('station-notice')).toContainText('Omar took over this station.');
  await expect(pageA.getByTestId('station-hold')).toContainText('Omar is reviewing this station.');

  // One approve click: Omar's browser moves to the next station the
  // server named, and Sara's browser sees the approval live.
  await pageB.getByTestId('station-approve').click();
  await expect(pageB.getByTestId('harness-moved')).toHaveText('next:station-final');
  await expect(pageA.getByTestId('station-state')).toHaveText('Approved');
  await expect(pageB.getByTestId('station-state')).toHaveText('Approved');
  await pageA.getByTestId('station-next').click();
  await expect(pageA.getByTestId('harness-moved')).toHaveText('next:station-final');

  await contextA.close();
  await contextB.close();
});

test('approving final asks its one confirmation, and the A shortcut never approves final', async ({
  page,
}) => {
  const backend = makeBackend('awaiting-approval');
  const sara = { id: 'user-sara', name: 'Sara' };
  await installFakeApi(page, backend, sara);
  await openHarness(page, sara, 'station-final');
  await expect(page.getByTestId('station-approve')).toHaveText('Approve final');

  await page.keyboard.press('a');
  await expect(page.getByTestId('station-state')).toHaveText('Awaiting approval');
  await expect(page.getByTestId('station-approve')).toHaveText('Approve final');

  await page.getByTestId('station-approve').click();
  await expect(page.getByTestId('station-approve')).toHaveText('Confirm final approval');
  await expect(page.getByTestId('station-state')).toHaveText('Awaiting approval');

  await page.getByTestId('station-approve').click();
  await expect(page.getByTestId('station-state')).toHaveText('Approved');
  await expect(page.getByTestId('harness-moved')).toHaveText('approved');
});

test('a second A press while approve is in flight sends no duplicate approve', async ({ page }) => {
  const backend = makeBackend('awaiting-approval');
  const sara = { id: 'user-sara', name: 'Sara' };
  await installFakeApi(page, backend, sara);
  // Registered last, so it runs first: count every approve and hold
  // its reply long enough for repeated presses to land meanwhile.
  let approveCalls = 0;
  await page.route('**/api/stations/*/approve', async (route) => {
    approveCalls += 1;
    await new Promise((resolve) => {
      setTimeout(resolve, 1_000);
    });
    await route.fallback();
  });
  await openHarness(page, sara, 'station-captions');
  await expect(page.getByTestId('station-state')).toHaveText('Awaiting approval');
  await page.keyboard.press('a');
  await page.keyboard.press('a');
  await page.waitForTimeout(200);
  await page.keyboard.press('a');
  await expect(page.getByTestId('harness-moved')).toHaveText('next:station-final');
  expect(approveCalls).toBe(1);
});

test('the A shortcut approves with a Persian keyboard layout active', async ({ page }) => {
  const backend = makeBackend('awaiting-approval');
  const sara = { id: 'user-sara', name: 'Sara' };
  await installFakeApi(page, backend, sara);
  await openHarness(page, sara, 'station-captions');
  await expect(page.getByTestId('station-state')).toHaveText('Awaiting approval');
  // A Persian layout types `ش` on the A key; only the physical code
  // still says `KeyA`.
  await page.evaluate(() => {
    document.body.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ش', code: 'KeyA', bubbles: true }),
    );
  });
  await expect(page.getByTestId('harness-moved')).toHaveText('next:station-final');
  await expect(page.getByTestId('station-state')).toHaveText('Approved');
});
