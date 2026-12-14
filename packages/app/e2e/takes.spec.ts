import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

/**
 * Takes station journeys (task P10.06): the agent pick is marked
 * with its reason, clicking another take posts one direct change,
 * the line then shows the new take as current and the edit-timeline
 * ranges the reply named, and the outcome handed to the next station
 * names the same ranges, which is how the rough-cut station shows
 * the change. A reply that names no ranges still marks the line
 * changed, with none. A refused pick keeps the take in the cut and
 * shows its findings. The P9 server routes are not built yet, so
 * the spec intercepts the API at the network layer with a fake
 * backend, exactly as the player spec does.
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
 * The fake backend one journey runs against: the direct changes and
 * notes it received, kept for assertions.
 */
interface FakeBackend {
  changes: Record<string, unknown>[];
  notes: Record<string, unknown>[];
  /** When true, direct changes fail so the pick keeps the old take. */
  failChanges?: boolean;
  /**
   * Edit-timeline ranges the direct-change reply names; omitted uses
   * the default cut span, and an empty list names none.
   */
  changedRanges?: unknown[];
}

/**
 * Installs the fake takes API on one page.
 *
 * @param page - The page to intercept.
 * @param backend - The backend shared across the journey.
 */
async function installFakeApi(page: Page, backend: FakeBackend): Promise<void> {
  await page.route('**/api/stations/*/direct-change', async (route) => {
    if (backend.failChanges === true) {
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          ok: false,
          command: 'test',
          version: '0.1.0',
          durationMs: 1,
          findings: [
            {
              code: 'CR-E9301',
              severity: 'error',
              message: 'The station is not awaiting approval.',
              hint: 'Wait for the draft, then pick again.',
            },
          ],
        }),
      });
      return;
    }
    const change = route.request().postDataJSON() as Record<string, unknown>;
    backend.changes.push(change);
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({
        // Edit-timeline frames of line 3a's cut span, never the take
        // source frames (120-180 and 210-285): the station must show
        // exactly what the server names.
        changedRanges: backend.changedRanges ?? [{ startFrame: 96, endFrame: 156 }],
        versionId: 'version-2',
      }),
    });
  });
  await page.route('**/api/stations/*/notes', async (route) => {
    const input = route.request().postDataJSON() as Record<string, unknown>;
    backend.notes.push(input);
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({
        note: {
          id: `note-${String(backend.notes.length)}`,
          stationId: 'station-takes',
          authorId: 'user-sara',
          scope: 'take',
          ref: input.ref,
          text: input.text,
          resolvedByVersionId: null,
          createdAt: '2026-12-14T10:00:00.000Z',
        },
      }),
    });
  });
}

/**
 * Opens the takes harness for one journey.
 *
 * @param page - The page to open.
 */
async function openHarness(page: Page): Promise<void> {
  await page.route(/^http:\/\/127\.0\.0\.1:5173\/takes-harness\?/, async (route) => {
    await route.fulfill({
      contentType: 'text/html',
      body:
        '<!doctype html><title>takes harness</title><div id="root"></div>' +
        '<script type="module" src="/test/takes-harness.tsx"></script>',
    });
  });
  const query = new URLSearchParams({ lang: 'en', station: 'station-takes' });
  await page.goto(`/takes-harness?${query.toString()}`);
  await expect(page.getByTestId('takes-station')).toBeVisible();
}

test('choosing the agent pick posts one direct change, marks the line changed and hands the ranges to the next station', async ({
  page,
}) => {
  const backend: FakeBackend = { changes: [], notes: [] };
  await installFakeApi(page, backend);
  await openHarness(page);

  // Take 2 is in the cut; take 1 is the agent pick with its reason.
  const takeOne = page.locator('[data-testid="take-candidate"][data-take-id="take-1"]');
  const takeTwo = page.locator('[data-testid="take-candidate"][data-take-id="take-2"]');
  await expect(takeOne.getByTestId('take-agent-pick')).toContainText("Agent's pick");
  await expect(takeOne.getByTestId('take-reason')).toContainText('Cleanest wording');
  await expect(takeTwo).toHaveAttribute('data-selected', 'true');
  await expect(page.getByTestId('harness-outcome')).toHaveText('outcome:none');

  // One click on the agent pick posts the frozen direct change.
  await page.locator('[data-testid="take-use"][data-take-id="take-1"]').click();

  // The line now uses take 1, is marked changed with the edit-timeline
  // ranges the server named, and the outcome for the rough-cut station
  // names them.
  await expect(takeOne).toHaveAttribute('data-selected', 'true');
  await expect(takeTwo).not.toHaveAttribute('data-selected', 'true');
  const line = page.locator('[data-testid="take-line"][data-line-id="3a"]');
  await expect(line).toHaveAttribute('data-changed', 'true');
  await expect(page.getByTestId('take-line-changed')).toContainText('Changed');
  await expect(page.getByTestId('take-changed-range')).toHaveText('Frames 96 to 156');
  await expect(page.getByTestId('harness-outcome')).toHaveText('outcome:3a:take-2->take-1:96-156');
  expect(backend.changes).toEqual([{ kind: 'take', line: '3a', take: 'take-1' }]);

  // A note on the line now pins to the take in the cut.
  await page
    .locator('[data-testid="take-line-note-text"][data-line-id="3a"]')
    .fill('More energy here.');
  await page.locator('[data-testid="take-line-note-add"][data-line-id="3a"]').click();
  await expect
    .poll(() => backend.notes)
    .toEqual([{ scope: 'take', ref: 'take-1', text: 'More energy here.' }]);
});

test('a reply that names no ranges still marks the line changed and hands none on', async ({
  page,
}) => {
  const backend: FakeBackend = { changes: [], notes: [], changedRanges: [] };
  await installFakeApi(page, backend);
  await openHarness(page);

  await page.locator('[data-testid="take-use"][data-take-id="take-1"]').click();

  // The change happened, so the line is marked changed; with no
  // ranges named the station shows no range list and hands none on
  // instead of spanning the takes' source frames.
  const line = page.locator('[data-testid="take-line"][data-line-id="3a"]');
  await expect(line).toHaveAttribute('data-changed', 'true');
  await expect(page.getByTestId('take-line-changed')).toContainText('Changed');
  await expect(page.getByTestId('take-changed-range')).toHaveCount(0);
  await expect(page.getByTestId('harness-outcome')).toHaveText('outcome:3a:take-2->take-1:none');
  expect(backend.changes).toEqual([{ kind: 'take', line: '3a', take: 'take-1' }]);
});

test('a refused pick shows its findings and keeps the take in the cut', async ({ page }) => {
  const backend: FakeBackend = { changes: [], notes: [], failChanges: true };
  await installFakeApi(page, backend);
  await openHarness(page);

  await page.locator('[data-testid="take-use"][data-take-id="take-1"]').click();

  const error = page.getByTestId('takes-action-error');
  await expect(error).toBeVisible();
  await expect(error).toContainText('That take was not changed.');
  await expect(error).toContainText('CR-E9301');
  await expect(error).toContainText('The station is not awaiting approval.');
  const takeTwo = page.locator('[data-testid="take-candidate"][data-take-id="take-2"]');
  await expect(takeTwo).toHaveAttribute('data-selected', 'true');
  await expect(page.getByTestId('harness-outcome')).toHaveText('outcome:none');
  expect(backend.changes).toEqual([]);
});
