import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

/**
 * Rough-cut, look and graphics-sound station journeys (task P10.08):
 * a cut nudge moves the shared boundary and sends the frozen
 * `cut-nudge` change, the look strip shows a still at every cut with
 * the before and after grade, and a change requested on a cue range
 * comes back as the revised draft with the range highlighted.
 *
 * The harness mounts the real station frame and body; the API is
 * intercepted at the network layer with a fake backend, because the
 * P9 server routes (P9.09) are not built yet. The backend holds the
 * revised draft between requests and broadcasts the invalidation the
 * server would send, so the page shows the revision without a reload.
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
 * One refusal envelope as the server returns it.
 *
 * @param findings - The findings explaining the refusal.
 * @returns The JSON text.
 */
function refusedEnvelope(
  findings: { code: string; severity: string; message: string; hint: string }[],
): string {
  return JSON.stringify({
    ok: false,
    command: 'test',
    version: '0.1.0',
    durationMs: 1,
    findings,
  });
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
  notes: Record<string, unknown>[];
  directChanges: { stationId: string; body: unknown }[];
  /** When set, the next direct-change reply waits for this promise. */
  directChangeGate?: Promise<void> | undefined;
  /** When true, the next direct-change reply refuses the change. */
  refuseNextDirectChange: boolean;
  /** Every broadcast payload in order; the page drains its own cursor. */
  events: string[];
  waiters: (() => void)[];
  eventSeq: number;
}

/**
 * Builds a fresh backend for one journey.
 *
 * @param stationName - The station the journey opens.
 * @returns The backend.
 */
function makeBackend(stationName: string): FakeBackend {
  return {
    stations: [
      {
        id: `station-${stationName}`,
        editId: 'edit-1',
        name: stationName,
        state: 'awaiting-approval',
        ordinal: 3,
        rounds: 1,
      },
    ],
    notes: [],
    directChanges: [],
    refuseNextDirectChange: false,
    events: [],
    waiters: [],
    eventSeq: 0,
  };
}

/**
 * Sends one event payload to the open stream connection.
 *
 * @param backend - The shared backend.
 * @param event - The stream event value.
 */
function broadcast(backend: FakeBackend, event: unknown): void {
  // Queue first, then wake the open stream: a page between reconnects
  // still receives the event on its next connection.
  backend.events.push(JSON.stringify(event));
  const waiters = backend.waiters.splice(0, backend.waiters.length);
  for (const waiter of waiters) {
    waiter();
  }
}

/**
 * The invalidation the fake server broadcasts when a change request
 * on one range comes back as a revised draft.
 *
 * @param stationName - The station name the event names.
 * @param changedRanges - The frames the revision re-rendered.
 * @returns The stream event value.
 */
function invalidatedEvent(
  stationName: string,
  changedRanges: { start: number; end: number }[],
): Record<string, unknown> {
  return {
    type: 'station.invalidated',
    edit: 'edit-1',
    station: `station-${stationName}`,
    name: stationName,
    changedKeys: ['draft'],
    changedRanges,
  };
}

/**
 * Installs the fake station API on one page.
 *
 * @param page - The page to intercept.
 * @param backend - The backend for this journey.
 */
async function installFakeApi(page: Page, backend: FakeBackend): Promise<void> {
  await page.route('**/api/edits/edit-1/stations', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ stations: backend.stations }),
    });
  });
  await page.route('**/api/stations/*/notes', async (route) => {
    const stationId = route.request().url().split('/').at(-2) ?? 'station-graphics-sound';
    if (route.request().method() === 'POST') {
      const input = route.request().postDataJSON() as {
        scope: string;
        startFrame?: number;
        endFrame?: number;
        topic?: string;
        text: string;
      };
      // The stored note keeps the exact frames the client sent, so the
      // test proves the request names the cue range.
      const note: Record<string, unknown> = {
        id: `note-${String(backend.notes.length + 1)}`,
        stationId,
        authorId: 'user-sara',
        scope: input.scope,
        text: input.text,
        resolvedByVersionId: null,
        createdAt: '2026-12-14T10:00:00.000Z',
      };
      if (input.startFrame !== undefined) {
        note.startFrame = input.startFrame;
      }
      if (input.endFrame !== undefined) {
        note.endFrame = input.endFrame;
      }
      if (input.topic !== undefined) {
        note.topic = input.topic;
      }
      backend.notes.push(note);
      const stationName = stationId.replace('station-', '');
      broadcast(
        backend,
        invalidatedEvent(stationName, [{ start: input.startFrame ?? 0, end: input.endFrame ?? 0 }]),
      );
      await route.fulfill({ contentType: 'application/json', body: envelope({ note }) });
      return;
    }
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ notes: backend.notes }),
    });
  });
  await page.route('**/api/stations/*/direct-change', async (route) => {
    const stationId = route.request().url().split('/').at(-2) ?? 'station-rough-cut';
    const body = route.request().postDataJSON() as { kind: string; frames?: number };
    backend.directChanges.push({ stationId, body });
    // A journey may hold the reply to inspect the optimistic state
    // before the server answers.
    const gate = backend.directChangeGate;
    backend.directChangeGate = undefined;
    if (gate !== undefined) {
      await gate;
    }
    if (backend.refuseNextDirectChange) {
      backend.refuseNextDirectChange = false;
      await route.fulfill({
        contentType: 'application/json',
        body: refusedEnvelope([
          {
            code: 'CR-E9701',
            severity: 'error',
            message: 'The server refused the change.',
            hint: 'Try again.',
          },
        ]),
      });
      return;
    }
    // A one frame cut nudge moves the boundary from 240 to 241 and
    // re-renders the frames on both sides: the end-exclusive range
    // [239, 242) the server reports to the station.
    const changedRanges =
      body.kind === 'cut-nudge' ? [{ start: 239, end: 242 }] : [{ start: 96, end: 192 }];
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ changedRanges, versionId: 'v2' }),
    });
  });
  // This page's cursor into the event log: reconnects resume where the
  // last connection stopped, like Last-Event-ID on the real server.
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
 * Fails when the visible headings skip a level or do not start at
 * the frame h1: the graphics-sound lane headings once sat at h5
 * under the cues h3 (task P10.10 fix round).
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
 * Opens the stations harness for one station.
 *
 * @param page - The page to open.
 * @param stationName - The station to show.
 */
async function openHarness(page: Page, stationName: string): Promise<void> {
  await page.route(/^http:\/\/127\.0\.0\.1:5173\/stations-harness\?/, async (route) => {
    await route.fulfill({
      contentType: 'text/html',
      body:
        '<!doctype html><title>stations harness</title><div id="root"></div>' +
        '<script type="module" src="/test/stations-harness.tsx"></script>',
    });
  });
  const query = new URLSearchParams({
    user: 'user-sara',
    lang: 'en',
    station: `station-${stationName}`,
  });
  await page.goto(`/stations-harness?${query.toString()}`);
  await expect(page.getByTestId('station-frame')).toBeVisible();
  await expectHeadingStructure(page);
}

test('requesting a change on a cue range shows the revised draft with the range highlighted', async ({
  page,
}) => {
  const backend = makeBackend('graphics-sound');
  await installFakeApi(page, backend);
  await openHarness(page, 'graphics-sound');
  await expect(page.getByTestId('cue-item-cue-title')).toContainText('Title card');

  // Selecting the cue selects exactly its range for the request.
  await page.getByTestId('cue-select-cue-title').click();
  await expect(page.getByTestId('range-note-range')).toContainText('Frames 96 to 192');
  await page.getByTestId('range-note-text').fill('Drop the title lower.');
  await page.getByTestId('range-note-submit').click();

  // The fake server stored a range note on the cue frames and sent the
  // invalidation a revision would send.
  await expect.poll(() => backend.notes.length).toBe(1);
  expect(backend.notes[0]).toMatchObject({
    scope: 'range',
    startFrame: 96,
    endFrame: 192,
    text: 'Drop the title lower.',
  });

  // Without a reload the revised cue replaces the old one and the
  // changed range is highlighted on the cue row and in the frame.
  const cue = page.getByTestId('cue-item-cue-title');
  await expect(cue).toContainText('Title card revised');
  await expect(cue).toHaveAttribute('data-changed', 'true');
  await expect(page.getByTestId('cue-item-cue-lower')).toHaveAttribute('data-changed', 'false');
  await expect(page.getByTestId('changed-range')).toContainText('Frames 96 to 192');
  await expect(page.getByTestId('station-work')).toHaveAttribute('data-changed-range-count', '1');
});

test('toggling a cue sends the frozen cue-toggle change and restores it on a refusal', async ({
  page,
}) => {
  const backend = makeBackend('graphics-sound');
  await installFakeApi(page, backend);
  await openHarness(page, 'graphics-sound');
  const cue = page.getByTestId('cue-item-cue-title');
  await expect(cue).toHaveAttribute('data-enabled', 'true');

  // Hold the reply so the optimistic hide is observable, and refuse
  // the change: the cue must come back and the finding must show.
  const gate = { release: (): void => undefined };
  backend.directChangeGate = new Promise<void>((resolve) => {
    gate.release = resolve;
  });
  backend.refuseNextDirectChange = true;
  await page.getByTestId('cue-toggle-cue-title').click();
  await expect.poll(() => backend.directChanges.length).toBe(1);
  expect(backend.directChanges[0]).toMatchObject({
    stationId: 'station-graphics-sound',
    body: { kind: 'cue-toggle', cue: 'cue-title', enabled: false },
  });
  await expect(cue).toHaveAttribute('data-enabled', 'false');
  await expect(page.getByTestId('cue-toggle-cue-title')).toHaveAttribute('aria-pressed', 'false');

  gate.release();
  await expect(cue).toHaveAttribute('data-enabled', 'true');
  await expect(page.getByTestId('cue-toggle-cue-title')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('gs-toggle-error')).toContainText('CR-E9701');
});

test('nudging a cut moves the boundary and sends the frozen cut-nudge change', async ({ page }) => {
  const backend = makeBackend('rough-cut');
  await installFakeApi(page, backend);
  await openHarness(page, 'rough-cut');
  await expect(page.getByTestId('rough-cut-frame-shot-close')).toContainText('Frame 240');

  // One frame forward moves the shared boundary at once; the server
  // answers with the range it re-rendered, which the row highlights.
  await page.getByTestId('rough-nudge-forward-shot-close').click();
  await expect(page.getByTestId('rough-cut-frame-shot-close')).toContainText('Frame 241');
  await expect(page.getByTestId('rough-shot-shot-wide')).toHaveAttribute('data-end-frame', '241');
  await expect(page.getByTestId('rough-shot-shot-close')).toHaveAttribute(
    'data-start-frame',
    '241',
  );
  expect(backend.directChanges).toHaveLength(1);
  expect(backend.directChanges[0]).toMatchObject({
    stationId: 'station-rough-cut',
    body: { kind: 'cut-nudge', cut: 'shot-close', frames: 1 },
  });
  await expect(page.getByTestId('rough-cut-row-shot-close')).toHaveAttribute(
    'data-changed',
    'true',
  );
});

test('the look station shows a still at every cut and switches before and after grade', async ({
  page,
}) => {
  const backend = makeBackend('look');
  await installFakeApi(page, backend);
  await openHarness(page, 'look');
  await expect(page.getByTestId('look-still-still-shot-wide')).toContainText('Frame 0');
  await expect(page.getByTestId('look-still-still-shot-close')).toContainText('Frame 240');
  await expect(page.getByTestId('look-still-preview')).toHaveAttribute('src', '/before-0.png');

  // After grade shows the same still with the graded image.
  await page.getByTestId('look-grade-after').click();
  await expect(page.getByTestId('look-still-preview')).toHaveAttribute('src', '/after-0.png');

  // Choosing the second still seeks the player to its cut frame.
  await page.getByTestId('look-still-still-shot-close').click();
  await expect(page.getByTestId('look-still-preview')).toHaveAttribute('src', '/after-240.png');
  await expect(page.getByTestId('look-still-frame-label')).toContainText('Frame 240');
  await expect(page.getByTestId('player-frame')).toContainText('Frame 240');
});
