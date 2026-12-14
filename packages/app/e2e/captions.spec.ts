import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

/**
 * Captions station journey (task P10.07, F-114): fixing one word in
 * one caption sends one caption-text direct change and re-renders
 * only that caption range, which the job log shows; the style
 * picker offers only the preset styles; and the Persian lines stay
 * in logical order with their Latin runs isolated. The harness
 * page mounts the real station; the direct-change route is
 * intercepted with a fake backend because the P9 server routes are
 * not built yet.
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
    command: 'direct-change',
    version: '0.1.0',
    durationMs: 1,
    result,
    findings: [],
  });
}

/**
 * The fake backend one journey runs against: chunk ranges by id,
 * kept across the journey, plus every change it received.
 */
interface FakeBackend {
  ranges: Record<string, { startFrame: number; endFrame: number }>;
  changes: Record<string, unknown>[];
}

/**
 * Installs the fake direct-change API on one page.
 *
 * @param page - The page to intercept.
 * @param backend - The backend shared across the journey.
 */
async function installFakeApi(page: Page, backend: FakeBackend): Promise<void> {
  await page.route('**/api/stations/*/direct-change', async (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>;
    backend.changes.push(body);
    const captionId =
      typeof body.caption === 'string'
        ? body.caption
        : typeof body.captionId === 'string'
          ? body.captionId
          : '';
    const range = backend.ranges[captionId] ?? { startFrame: 0, endFrame: 0 };
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({
        changedRanges: [{ start: range.startFrame, end: range.endFrame }],
        jobId: 'job-7',
      }),
    });
  });
}

/**
 * Serves the harness page at `/captions-harness`.
 *
 * @param page - The page to intercept.
 */
async function installHarness(page: Page): Promise<void> {
  await page.route(/^http:\/\/127\.0\.0\.1:5173\/captions-harness\?/, async (route) => {
    await route.fulfill({
      contentType: 'text/html',
      body: [
        '<!doctype html><html lang="en"><head><title>Captions harness</title></head>',
        '<body><div id="root"></div>',
        '<script type="module" src="/test/captions-harness.tsx"></script>',
        '</body></html>',
      ].join(''),
    });
  });
}

test('fixing one word re-renders only that range and the job log shows it', async ({ page }) => {
  const backend: FakeBackend = {
    ranges: {
      'cap-1': { startFrame: 120, endFrame: 180 },
      'cap-2': { startFrame: 180, endFrame: 240 },
      'cap-3': { startFrame: 240, endFrame: 300 },
    },
    changes: [],
  };
  await installFakeApi(page, backend);
  await installHarness(page);
  await page.goto('/captions-harness?lang=en');

  const cap2Row = page.locator('[data-testid="caption-row"][data-caption-id="cap-2"]');
  await expect(cap2Row).toContainText('Superpowers');
  await cap2Row.locator('[data-testid="caption-edit"]').click();
  await cap2Row
    .locator('[data-testid="caption-edit-text"]')
    .fill('من skill Superpowers را خیلی دوست دارم');
  await cap2Row.locator('[data-testid="caption-save"]').click();

  await expect(cap2Row).toContainText('خیلی');
  const jobEntry = page.locator('[data-testid="caption-job-entry"]');
  await expect(jobEntry).toHaveCount(1);
  await expect(jobEntry).toHaveAttribute('data-kind', 'caption-text');
  await expect(jobEntry).toHaveAttribute('data-caption-id', 'cap-2');
  await expect(jobEntry).toHaveAttribute('data-range-start', '180');
  await expect(jobEntry).toHaveAttribute('data-range-end', '240');
  await expect(jobEntry).toHaveAttribute('data-job-id', 'job-7');
  await expect(jobEntry).toContainText('Frames 180 to 240');

  expect(backend.changes).toHaveLength(1);
  expect(backend.changes[0]).toMatchObject({
    kind: 'caption-text',
    caption: 'cap-2',
    text: 'من skill Superpowers را خیلی دوست دارم',
  });
});

test('the style picker offers only the preset styles', async ({ page }) => {
  const backend: FakeBackend = { ranges: {}, changes: [] };
  await installFakeApi(page, backend);
  await installHarness(page);
  await page.goto('/captions-harness?lang=en');

  const styleSelect = page.locator('[data-testid="caption-style"][data-caption-id="cap-1"]');
  const optionValues = await styleSelect
    .locator('option')
    .evaluateAll((options) => options.map((option) => (option as HTMLOptionElement).value));
  expect(optionValues).toEqual(['band', 'lower-third']);
});

test('Persian lines display with isolated Latin runs', async ({ page }) => {
  const backend: FakeBackend = { ranges: {}, changes: [] };
  await installFakeApi(page, backend);
  await installHarness(page);
  await page.goto('/captions-harness?lang=fa');

  const cap2Text = page.locator(
    '[data-testid="caption-row"][data-caption-id="cap-2"] [data-testid="caption-text"]',
  );
  await expect(cap2Text).toContainText('Superpowers');
  const bdiText = await cap2Text.locator('bdi').first().textContent();
  expect(bdiText).toContain('skill Superpowers');
  const cap3Text = page.locator(
    '[data-testid="caption-row"][data-caption-id="cap-3"] [data-testid="caption-text"]',
  );
  await expect(cap3Text).toContainText('می\u200Cخواهم نسخه\u200Cی جدید را ببینم');
});
