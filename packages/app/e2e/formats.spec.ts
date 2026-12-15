import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

/**
 * Creators and formats journeys (task P10.14): an owner edits a
 * playbook rule by hand, sees the new version and its diff, undoes
 * it and sees the original values again while history keeps every
 * version; a creator page opens its formats; a non-owner reads the
 * page without edit or undo controls. The API is intercepted at the
 * network layer because the P9.13 format routes carry only the narrow
 * row shape today (open question in the task report).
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

const PRESET = {
  version: 1,
  format: { width: 1080, height: 1920, fps: 30, export: 'reel' },
  sound: { master: { lufs: -14 } },
};

const STATIONS = ['script', 'takes', 'rough-cut', 'look', 'captions', 'graphics-sound', 'final'];

const ORIGINAL_PLAYBOOK = 'Keep every sentence short.\nCut dead air.';

/**
 * One version as the fake backend stores it.
 */
interface FakeVersion {
  id: string;
  formatId: string;
  parentId: string | null;
  preset: unknown;
  playbook: string;
  rubric: string;
  stations: string[];
  goldenSet: string;
  author: string;
  reason: string;
  proposalId: string | null;
  createdAt: string;
}

/**
 * Reads a field of a posted JSON body as text, for the fake backend.
 *
 * @param value - The posted field value.
 * @returns The text, or an empty string for a non-string value.
 */
function asText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/**
 * The state of the fake formats backend across one journey.
 */
interface FakeBackend {
  versions: FakeVersion[];
  /** Every POST body the server received, in order. */
  bodies: Record<string, unknown>[];
}

/**
 * Installs a stateful fake formats API on one page: one format for
 * one creator, its version history, and POST appending a new version
 * from the posted content.
 *
 * @param page - The page to intercept.
 * @returns The backend state.
 */
async function installFakeApi(page: Page): Promise<FakeBackend> {
  const backend: FakeBackend = {
    versions: [
      {
        id: 'v-1',
        formatId: 'f-1',
        parentId: null,
        preset: PRESET,
        playbook: ORIGINAL_PLAYBOOK,
        rubric: 'Match the tone.',
        stations: STATIONS,
        goldenSet: 'Reel 15 is the bar.',
        author: 'user:u-1',
        reason: 'First version.',
        proposalId: null,
        createdAt: '2026-12-01T10:00:00.000Z',
      },
    ],
    bodies: [],
  };

  await page.route('**/api/formats/f-1/versions', async (route) => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      backend.bodies.push(body);
      const latest = backend.versions[backend.versions.length - 1];
      const nextNumber = backend.versions.length + 1;
      const created: FakeVersion = {
        id: `v-${String(nextNumber)}`,
        formatId: 'f-1',
        parentId: latest?.id ?? null,
        preset: body.preset,
        playbook: asText(body.playbook),
        rubric: asText(body.rubric),
        stations: Array.isArray(body.stations)
          ? body.stations.filter((item): item is string => typeof item === 'string')
          : [],
        goldenSet: asText(body.goldenSet),
        author: 'user:u-1',
        reason: asText(body.reason),
        proposalId: null,
        createdAt: `2026-12-${String(10 + nextNumber).padStart(2, '0')}T10:00:00.000Z`,
      };
      backend.versions.push(created);
      await route.fulfill({
        contentType: 'application/json',
        body: envelope(created),
      });
      return;
    }
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ versions: backend.versions }),
    });
  });

  await page.route('**/api/formats', async (route) => {
    const latest = backend.versions[backend.versions.length - 1];
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({
        formats: [
          {
            id: 'f-1',
            workspaceId: 'w-1',
            creatorId: 'c-1',
            kind: 'reel',
            currentVersionId: latest?.id ?? null,
            creatorSlug: 'editorial',
            creatorDisplayName: 'Editorial team',
            creatorHandle: '@editorial',
            creatorProfile: 'Warm, direct tone.',
            displayName: 'Demo reel',
          },
        ],
      }),
    });
  });

  return backend;
}

/**
 * Opens the formats harness for one page query.
 *
 * @param page - The page to open.
 * @param query - Query values such as `page=format`, `format=f-1`.
 */
async function openHarness(page: Page, query: Record<string, string>): Promise<void> {
  await page.route(/^http:\/\/127\.0\.0\.1:5173\/formats-harness\?/, async (route) => {
    await route.fulfill({
      contentType: 'text/html',
      body:
        '<!doctype html><title>formats harness</title><div id="root"></div>' +
        '<script type="module" src="/test/formats-harness.tsx"></script>',
    });
  });
  const search = new URLSearchParams(query);
  await page.goto(`/formats-harness?${search.toString()}`);
}

test('editing a playbook rule shows a new version and diff; undo restores the original', async ({
  page,
}) => {
  const backend = await installFakeApi(page);
  await openHarness(page, { page: 'format', format: 'f-1', lang: 'en' });
  await expect(page.getByTestId('format-page')).toBeVisible();
  await expect(page.getByTestId('format-playbook')).toContainText('Keep every sentence short.');
  await expect(page.getByTestId('version-row')).toHaveCount(1);

  // Edit the playbook by hand and give the new version a reason.
  const editedPlaybook = `${ORIGINAL_PLAYBOOK}\nEnd on the point.`;
  await page.getByTestId('format-playbook-input').fill(editedPlaybook);
  await page.getByTestId('format-reason').fill('End on the point.');
  await page.getByTestId('format-save').click();

  // The new version is the newest row and keeps the preset unchanged.
  await expect(page.getByTestId('version-row')).toHaveCount(2);
  const newest = page.getByTestId('version-row').first();
  await expect(newest).toHaveAttribute('data-version-id', 'v-2');
  await expect(newest).toContainText('v2');
  await expect(newest).toContainText('End on the point.');
  await expect(page.getByTestId('format-playbook')).toContainText('End on the point.');
  expect(backend.bodies[0]).toEqual({
    preset: PRESET,
    playbook: editedPlaybook,
    rubric: 'Match the tone.',
    stations: STATIONS,
    goldenSet: 'Reel 15 is the bar.',
    reason: 'End on the point.',
  });

  // View the diff against the parent: the playbook change is shown.
  await page.getByTestId('version-diff-v-2').click();
  const diff = page.getByTestId('version-diff');
  await expect(diff).toBeVisible();
  await expect(diff).toContainText('playbook');
  await expect(diff).toContainText('Keep every sentence short.');
  await expect(diff).toContainText('End on the point.');
  await expect(diff).toContainText('Changed');

  // Undo v2: a new version restores v1's values; history keeps all three.
  await page.getByTestId('version-undo-v-2').click();
  await expect(page.getByTestId('version-row')).toHaveCount(3);
  await expect(page.getByTestId('version-row').first()).toHaveAttribute('data-version-id', 'v-3');
  await expect(page.getByTestId('version-row').first()).toContainText('Undo to version 1.');
  await expect(page.getByTestId('format-playbook')).toContainText('Cut dead air.');
  await expect(page.getByTestId('format-playbook')).not.toContainText('End on the point.');
  expect(backend.bodies[1]).toEqual({
    preset: PRESET,
    playbook: ORIGINAL_PLAYBOOK,
    rubric: 'Match the tone.',
    stations: STATIONS,
    goldenSet: 'Reel 15 is the bar.',
    reason: 'Undo to version 1.',
  });
  await expect(page.locator('[data-testid="version-row"][data-version-id="v-1"]')).toHaveCount(1);
  await expect(page.locator('[data-testid="version-row"][data-version-id="v-2"]')).toHaveCount(1);
});

test('switching the interface language keeps unsaved owner edits', async ({ page }) => {
  await installFakeApi(page);
  await openHarness(page, { page: 'format', format: 'f-1', lang: 'en' });
  await expect(page.getByTestId('format-page')).toBeVisible();

  // Edit every hand-edit field, including a station, without saving.
  await page.getByTestId('format-playbook-input').fill('Keep every sentence short.\nDraft edit.');
  await page.getByTestId('format-rubric-input').fill('Draft rubric.');
  await page.getByTestId('format-reason').fill('Draft reason.');
  await page.getByTestId('format-station-takes').uncheck();

  // Switch the language prop; the page reloads its data in the new language.
  const reloaded = page.waitForResponse(
    (response) =>
      response.url().includes('/api/formats/f-1/versions') && response.request().method() === 'GET',
  );
  await page.getByTestId('harness-switch-language').click();
  await reloaded;
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            resolve();
          });
        });
      }),
  );

  await expect(page.getByTestId('format-page')).toContainText('قالب: ریل');
  await expect(page.getByTestId('format-playbook-input')).toHaveValue(
    'Keep every sentence short.\nDraft edit.',
  );
  await expect(page.getByTestId('format-rubric-input')).toHaveValue('Draft rubric.');
  await expect(page.getByTestId('format-reason')).toHaveValue('Draft reason.');
  await expect(page.getByTestId('format-station-takes')).not.toBeChecked();
});

test('a creator page shows the profile and opens its formats', async ({ page }) => {
  await installFakeApi(page);
  await openHarness(page, { page: 'creators', lang: 'en' });
  await expect(page.getByTestId('creators-list')).toBeVisible();
  const card = page.getByTestId('creator-card');
  await expect(card).toContainText('Editorial team');
  await expect(card).toContainText('@editorial');
  await expect(card).toContainText('1 format');

  await card.getByRole('link', { name: 'Open formats' }).click();
  await expect(page.getByTestId('creator-page')).toBeVisible();
  await expect(page.getByTestId('creator-profile')).toContainText('Warm, direct tone.');
  await page.getByTestId('creator-formats').getByRole('link', { name: 'Demo reel' }).click();
  await expect(page.getByTestId('format-page')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Format: Reel' })).toBeVisible();
});

test('a non-owner reads the format page without edit or undo controls', async ({ page }) => {
  await installFakeApi(page);
  await openHarness(page, { page: 'format', format: 'f-1', role: 'viewer', lang: 'en' });
  await expect(page.getByTestId('format-page')).toBeVisible();
  await expect(page.getByTestId('format-owner-hint')).toContainText(
    'Only an owner can edit a format.',
  );
  await expect(page.getByTestId('format-save')).toHaveCount(0);
  await expect(page.getByTestId('format-playbook-input')).toHaveCount(0);
  await expect(page.locator('[data-testid^="version-undo-"]')).toHaveCount(0);
});
