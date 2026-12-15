import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

/**
 * Final station journeys (task P10.09, F-116): the full-resolution
 * player steps frames and QA, judge, stills and cover links seek to
 * their frames; a note at final is posted to the station it names
 * and reopens; and approving final with its one confirmation marks
 * the edit done and reads back its final version. The harness
 * mounts the real station frame, final station and final API
 * client; routes are intercepted with a fake backend because the
 * P9 server routes are not built yet.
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
 * The fake backend one journey runs against.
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
  notes: { stationId: string; body: Record<string, unknown> }[];
  edits: Record<string, { id: string; state: string }>;
  versions: Record<
    string,
    {
      id: string;
      editId: string;
      parentId: string | null;
      specSha256: string;
      author: string;
      reason: string;
      createdAt: string;
    }[]
  >;
  approveCalls: string[];
  /** When true, the next reopen note is refused with a finding. */
  refuseNextNote: boolean;
}

/**
 * Builds a fresh fake backend for one journey.
 *
 * @returns The backend.
 */
function makeBackend(): FakeBackend {
  return {
    stations: [
      {
        id: 'station-script',
        editId: 'edit-1',
        name: 'script',
        state: 'approved',
        ordinal: 0,
        rounds: 1,
      },
      {
        id: 'station-look',
        editId: 'edit-1',
        name: 'look',
        state: 'approved',
        ordinal: 3,
        rounds: 1,
      },
      {
        id: 'station-captions',
        editId: 'edit-1',
        name: 'captions',
        state: 'approved',
        ordinal: 4,
        rounds: 1,
      },
      {
        id: 'station-final',
        editId: 'edit-1',
        name: 'final',
        state: 'awaiting-approval',
        ordinal: 6,
        rounds: 1,
      },
    ],
    notes: [],
    edits: { 'edit-1': { id: 'edit-1', state: 'in-line' } },
    versions: {
      'edit-1': [
        {
          id: 'version-1',
          editId: 'edit-1',
          parentId: null,
          specSha256: 'a'.repeat(64),
          author: 'server',
          reason: 'Draft.',
          createdAt: '2026-12-14T10:00:00.000Z',
        },
      ],
    },
    approveCalls: [],
    refuseNextNote: false,
  };
}

/**
 * Installs the fake final station API on one page.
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
    const stationId = route.request().url().split('/').at(-2) ?? '';
    const body = route.request().postDataJSON() as Record<string, unknown>;
    if (backend.refuseNextNote) {
      backend.refuseNextNote = false;
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          ok: false,
          command: 'stations.notes.create',
          version: '0.1.0',
          durationMs: 1,
          findings: [
            {
              code: 'CR-E9625',
              severity: 'error',
              message: 'The station does not accept a note now.',
              hint: 'Retry after the station reopens.',
            },
          ],
        }),
      });
      return;
    }
    backend.notes.push({ stationId, body });
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({
        id: `note-${String(backend.notes.length)}`,
        stationId,
        authorId: 'user-sara',
        scope: body.scope ?? 'station',
        text: body.text ?? '',
        resolvedByVersionId: null,
        createdAt: '2026-12-14T10:00:00.000Z',
      }),
    });
  });
  await page.route('**/api/stations/*/approve', async (route) => {
    const stationId = route.request().url().split('/').at(-2) ?? '';
    backend.approveCalls.push(stationId);
    const station = backend.stations.find((candidate) => candidate.id === stationId);
    if (station === undefined) {
      await route.fulfill({ status: 404, body: 'not found' });
      return;
    }
    station.state = 'approved';
    // Approving final marks the edit done and appends its final version.
    const edit = backend.edits['edit-1'];
    if (edit !== undefined) {
      edit.state = 'done';
    }
    backend.versions['edit-1']?.push({
      id: 'version-final',
      editId: 'edit-1',
      parentId: 'version-1',
      specSha256: 'b'.repeat(64),
      author: 'user:user-sara',
      reason: 'Final approval.',
      createdAt: '2026-12-14T11:00:00.000Z',
    });
    await route.fulfill({
      contentType: 'application/json',
      body: envelope(station),
    });
  });
  await page.route(/\/api\/edits\/edit-1$/u, async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: envelope(backend.edits['edit-1']),
    });
  });
  await page.route('**/api/edits/edit-1/versions', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ versions: backend.versions['edit-1'] ?? [] }),
    });
  });
}

/**
 * Opens the final station harness.
 *
 * @param page - The page to open.
 * @param language - The interface language.
 */
async function openHarness(page: Page, language: 'en' | 'fa' = 'en'): Promise<void> {
  await page.route(/^http:\/\/127\.0\.0\.1:5173\/final-harness\?/, async (route) => {
    await route.fulfill({
      contentType: 'text/html',
      body:
        '<!doctype html><html lang="en"><head><title>final harness</title></head>' +
        '<body><div id="root"></div>' +
        '<script type="module" src="/test/final-harness.tsx"></script></body></html>',
    });
  });
  await page.goto(`/final-harness?lang=${language}`);
  await expect(page.getByTestId('station-frame')).toBeVisible();
}

test('QA, judge, stills and cover links seek the full-resolution player to their frames', async ({
  page,
}) => {
  const backend = makeBackend();
  await installFakeApi(page, backend);
  await openHarness(page);
  await expect(page.getByTestId('player-video')).toHaveAttribute('src', '/final-2700p.mp4');
  await expect(page.getByTestId('player-frame')).toContainText('Frame 0');

  await page.getByTestId('final-export-qa-finding-0').click();
  await expect(page.getByTestId('player-frame')).toContainText('Frame 30');

  await page.getByTestId('final-cue-qa-finding-0').click();
  await expect(page.getByTestId('player-frame')).toContainText('Frame 96');

  await page.getByTestId('final-judge-problem-0').click();
  await expect(page.getByTestId('player-frame')).toContainText('Frame 1,200');

  await page.getByTestId('final-still-still-close').click();
  await expect(page.getByTestId('player-frame')).toContainText('Frame 900');

  await page.getByTestId('final-cover-open').click();
  await expect(page.getByTestId('player-frame')).toContainText('Frame 0');

  // The player still steps one frame at a time at the last seeked frame.
  await page.getByTestId('final-still-still-close').click();
  await page.getByTestId('player-step-forward').click();
  await expect(page.getByTestId('player-frame')).toContainText('Frame 901');
});

test('a note at final names the station it reopens and posts to that station', async ({ page }) => {
  const backend = makeBackend();
  await installFakeApi(page, backend);
  await openHarness(page);
  await expect(page.getByTestId('final-note-station')).toBeVisible();
  await page.getByTestId('final-note-station').selectOption('station-captions');
  await page.getByTestId('final-note-text').fill('Fix the caption on line 2.');
  await page.getByTestId('final-note-submit').click();
  await expect(page.getByTestId('final-note-added')).toContainText('Note added to Captions.');
  await expect.poll(() => backend.notes.length).toBe(1);
  expect(backend.notes[0]).toEqual({
    stationId: 'station-captions',
    body: { scope: 'station', text: 'Fix the caption on line 2.' },
  });
  await expect(page.getByTestId('final-note-text')).toHaveValue('');
});

test('a refused reopen note keeps the text and shows the server finding', async ({ page }) => {
  const backend = makeBackend();
  backend.refuseNextNote = true;
  await installFakeApi(page, backend);
  await openHarness(page);
  await page.getByTestId('final-note-station').selectOption('station-look');
  await page.getByTestId('final-note-text').fill('Brighten the face at 12 s.');
  await page.getByTestId('final-note-submit').click();
  await expect(page.getByTestId('final-note-error')).toContainText('CR-E9625');
  await expect(page.getByTestId('final-note-error')).toContainText(
    'Retry after the station reopens.',
  );
  await expect(page.getByTestId('final-note-text')).toHaveValue('Brighten the face at 12 s.');
  expect(backend.notes).toEqual([]);
  await expect(page.getByTestId('final-note-added')).toHaveCount(0);
});

test('approving final asks one confirmation and marks the edit done with its final version', async ({
  page,
}) => {
  const backend = makeBackend();
  await installFakeApi(page, backend);
  await openHarness(page);
  const approve = page.getByTestId('station-approve');
  await expect(approve).toHaveText('Approve final');
  await approve.click();
  await expect(approve).toHaveText('Confirm final approval');
  await expect(page.getByTestId('station-state')).toHaveText('Awaiting approval');
  expect(backend.approveCalls).toEqual([]);

  await approve.click();
  await expect(page.getByTestId('station-state')).toHaveText('Approved');
  await expect(page.getByTestId('harness-moved')).toHaveText('approved');
  await expect(page.getByTestId('harness-final-outcome')).toHaveText(
    'edit:done:version:version-final',
  );
  expect(backend.approveCalls).toEqual(['station-final']);
  expect(backend.edits['edit-1']?.state).toBe('done');
  expect(backend.versions['edit-1']?.at(-1)?.id).toBe('version-final');
});
