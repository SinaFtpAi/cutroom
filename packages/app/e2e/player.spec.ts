import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

/**
 * Player, timeline and range note journeys (task P10.04): at
 * 30 fps, selecting 4.0 to 8.0 seconds stores frames 120 to 240,
 * a note written on that range is still on frames 120 to 240 after
 * a reload, clicking its mark seeks the player, dragging the
 * timeline selects the same frames, and frame stepping with the
 * set-in button moves one frame at a time.
 *
 * The harness page mounts the real player, timeline and form; the
 * station API is intercepted at the network layer with a fake
 * backend holding the notes between the two page loads, because
 * the P9 server routes are not built yet.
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
 * The fake backend one journey runs against: only the stored notes
 * matter, kept across reloads inside this closure.
 */
interface FakeBackend {
  notes: Record<string, unknown>[];
  /** When true, note posts fail so the harness save resolves false. */
  failPosts?: boolean;
}

/**
 * Installs the fake notes API on one page.
 *
 * @param page - The page to intercept.
 * @param backend - The backend shared across reloads.
 */
async function installFakeApi(page: Page, backend: FakeBackend): Promise<void> {
  await page.route('**/api/stations/*/notes', async (route) => {
    const stationId = route.request().url().split('/').at(-2) ?? 'station-captions';
    if (route.request().method() === 'POST') {
      if (backend.failPosts === true) {
        await route.fulfill({ status: 500, contentType: 'text/plain', body: 'boom' });
        return;
      }
      const input = route.request().postDataJSON() as {
        scope: string;
        startFrame?: number;
        endFrame?: number;
        topic?: string;
        text: string;
      };
      // Store the note with the exact frames the client sent, so the
      // reload assertion proves the round trip, not a fixture echo.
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
      await route.fulfill({ contentType: 'application/json', body: envelope({ note }) });
      return;
    }
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ notes: backend.notes }),
    });
  });
}

/**
 * Opens the player harness for one journey.
 *
 * @param page - The page to open.
 */
async function openHarness(page: Page): Promise<void> {
  await page.route(/^http:\/\/127\.0\.0\.1:5173\/player-harness\?/, async (route) => {
    await route.fulfill({
      contentType: 'text/html',
      body:
        '<!doctype html><title>player harness</title><div id="root"></div>' +
        '<script type="module" src="/test/player-harness.tsx"></script>',
    });
  });
  const query = new URLSearchParams({
    lang: 'en',
    station: 'station-captions',
    total: '480',
    rateNum: '30',
    rateDen: '1',
  });
  await page.goto(`/player-harness?${query.toString()}`);
  await expect(page.getByTestId('player')).toBeVisible();
  await expect(page.getByTestId('timeline-lane-segments')).toBeVisible();
}

test('selecting 4.0 to 8.0 seconds stores frames 120 to 240, and the note survives a reload on those frames', async ({
  page,
}) => {
  const backend: FakeBackend = { notes: [] };
  await installFakeApi(page, backend);
  await openHarness(page);
  await expect(page.getByTestId('player-frame')).toHaveText('Frame 0');

  // Type the range at the seconds edge; the player stores frames.
  await page.getByTestId('range-start-seconds').fill('4.0');
  await page.getByTestId('range-end-seconds').fill('8.0');
  await page.getByTestId('range-end-seconds').blur();
  await expect(page.getByTestId('harness-selection')).toHaveText('range:120-240');
  await expect(page.getByTestId('player-range')).toHaveText('Frames 120 to 240');

  // Write the range note with a topic and submit it.
  await page.getByTestId('range-note-topic').selectOption('captions');
  await page.getByTestId('range-note-text').fill('Tighten this line.');
  await page.getByTestId('range-note-submit').click();
  const mark = page.getByTestId('note-mark');
  await expect(mark).toBeVisible();
  await expect(mark).toHaveAttribute('data-start-frame', '120');
  await expect(mark).toHaveAttribute('data-end-frame', '240');
  expect(backend.notes).toHaveLength(1);
  expect(backend.notes[0]).toMatchObject({
    scope: 'range',
    startFrame: 120,
    endFrame: 240,
    topic: 'captions',
    text: 'Tighten this line.',
  });

  // Reload: the note is fetched again and sits on the same frames.
  await page.reload();
  await expect(page.getByTestId('player')).toBeVisible();
  const reloadedMark = page.getByTestId('note-mark');
  await expect(reloadedMark).toBeVisible();
  await expect(reloadedMark).toHaveAttribute('data-start-frame', '120');
  await expect(reloadedMark).toHaveAttribute('data-end-frame', '240');

  // Clicking the mark seeks the player to the note start.
  await reloadedMark.click();
  await expect(page.getByTestId('player-frame')).toHaveText('Frame 120');
  await expect(page.getByTestId('harness-frame')).toHaveText('frame:120');
});

test('a reversed seconds range on blur shows the error, restores the drafts and keeps the selection', async ({
  page,
}) => {
  const backend: FakeBackend = { notes: [] };
  await installFakeApi(page, backend);
  await openHarness(page);

  // A valid 4.0 to 8.0 second range first, so there is a selection to keep.
  await page.getByTestId('range-start-seconds').fill('4.0');
  await page.getByTestId('range-end-seconds').fill('8.0');
  await page.getByTestId('range-end-seconds').blur();
  await expect(page.getByTestId('harness-selection')).toHaveText('range:120-240');

  // The reversed pair is refused on blur, with the message and hint shown.
  await page.getByTestId('range-start-seconds').fill('8.0');
  await page.getByTestId('range-end-seconds').fill('4.0');
  await page.getByTestId('range-end-seconds').blur();
  const error = page.getByTestId('player-range-error');
  await expect(error).toBeVisible();
  await expect(error).toContainText('Range start must be before range end.');
  await expect(error).toContainText('Enter both times in seconds.');
  await expect(page.getByTestId('harness-selection')).toHaveText('range:120-240');
  await expect(page.getByTestId('player-range')).toHaveText('Frames 120 to 240');
  await expect(page.getByTestId('range-start-seconds')).toHaveValue('4.000');
  await expect(page.getByTestId('range-end-seconds')).toHaveValue('8.000');
});

test('a note save resolving false shows the failure and keeps the typed text', async ({ page }) => {
  // Failing posts make the harness onSubmitNote resolve false, exactly
  // the caller contract the form must answer with a visible failure.
  const backend: FakeBackend = { notes: [], failPosts: true };
  await installFakeApi(page, backend);
  await openHarness(page);
  await page.getByTestId('range-start-seconds').fill('4.0');
  await page.getByTestId('range-end-seconds').fill('8.0');
  await page.getByTestId('range-end-seconds').blur();
  await expect(page.getByTestId('harness-selection')).toHaveText('range:120-240');

  await page.getByTestId('range-note-text').fill('Tighten this line later.');
  await page.getByTestId('range-note-submit').click();
  const error = page.getByTestId('range-note-error');
  await expect(error).toBeVisible();
  await expect(error).toContainText('That did not work.');
  await expect(error).toContainText('Your note was not saved. Check the connection and try again.');
  await expect(page.getByTestId('range-note-text')).toHaveValue('Tighten this line later.');
  await expect(page.getByTestId('note-mark')).toHaveCount(0);
  expect(backend.notes).toHaveLength(0);
});

test('dragging the timeline selects frames, and stepping plus safe zones work from the transport', async ({
  page,
}) => {
  const backend: FakeBackend = { notes: [] };
  await installFakeApi(page, backend);
  await openHarness(page);

  // Drag from 25% to 50% of the track: frames 120 to 240 of 480.
  const track = page.getByTestId('timeline-track');
  const box = await track.boundingBox();
  expect(box).not.toBeNull();
  if (box !== null) {
    const middleY = box.y + box.height / 2;
    await page.mouse.move(box.x + box.width * 0.25, middleY);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.5, middleY, { steps: 5 });
    await page.mouse.up();
  }
  await expect(page.getByTestId('harness-selection')).toHaveText('range:120-240');
  await expect(page.getByTestId('harness-frame')).toHaveText('frame:120');

  // Frame stepping moves one frame at a time and pauses.
  await page.getByTestId('player-step-forward').click();
  await expect(page.getByTestId('player-frame')).toHaveText('Frame 121');
  await page.getByTestId('player-step-forward-large').click();
  await expect(page.getByTestId('player-frame')).toHaveText('Frame 131');
  await page.getByTestId('player-step-back').click();
  await expect(page.getByTestId('player-frame')).toHaveText('Frame 130');

  // Setting the range start at the playhead replaces the drag range.
  await page.getByTestId('player-set-in').click();
  await expect(page.getByTestId('harness-selection')).toHaveText('range:130-240');

  // Safe-zone guides appear over the picture when toggled on.
  await page.getByTestId('player-safe-zones').check();
  await expect(page.getByTestId('safe-zone-title-safe')).toBeVisible();
  await expect(page.getByTestId('safe-zone-action-safe')).toBeVisible();

  // A hidden lane leaves the track but keeps its toggle.
  await page.getByTestId('lane-toggle-cues').click();
  await expect(page.getByTestId('timeline-lane-cues')).toHaveCount(0);
  await page.getByTestId('lane-toggle-cues').click();
  await expect(page.getByTestId('timeline-lane-cues')).toBeVisible();
});
