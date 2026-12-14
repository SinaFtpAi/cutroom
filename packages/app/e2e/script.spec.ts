import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

import { expectProjectViewport } from './viewport.js';

/**
 * Script station journeys (task P10.05, F-111): editing a line and
 * seeing the read sheet update, with a seeded transcript marking
 * its mismatches beside the script; space and swipe advance the
 * read sheet; the read sheet still reads with the network off (the
 * offline cache); and a reload shows the saved line from the server
 * again.
 *
 * No viewport is forced here (fix round P10.12): the journeys run
 * in every Playwright project, desktop, both browser-pane widths
 * and phone, and `openHarness` asserts the project's width first.
 * The phone case is the `phone` project, not a `setViewportSize`
 * pin that silently overrode the pane projects.
 *
 * The harness page mounts the real station; the API is intercepted
 * at the network layer with one fake backend, because the P9 server
 * routes are not built yet (the same pattern as `station.spec.ts`).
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
 * The shared fake backend one journey runs against.
 */
interface FakeBackend {
  lines: { id: string; text: string; optional?: boolean }[];
  words: { text: string; start: number; end: number }[];
}

/**
 * Builds a fresh backend seeded with a two-line script and a
 * transcript that substitutes one word on line 1.
 *
 * @returns The backend.
 */
function makeBackend(): FakeBackend {
  return {
    lines: [
      { id: '1', text: 'من سایت را با سرعت ساختم' },
      { id: '2', text: 'این خط دوم است', optional: true },
    ],
    words: [
      { text: 'من', start: 0, end: 0.4 },
      { text: 'وبسایت', start: 0.4, end: 0.9 },
      { text: 'را', start: 0.9, end: 1.2 },
      { text: 'با', start: 1.2, end: 1.5 },
      { text: 'سرعت', start: 1.5, end: 2.0 },
      { text: 'ساختم', start: 2.0, end: 2.5 },
    ],
  };
}

/**
 * Installs the fake script API on one page.
 *
 * @param page - The page to intercept.
 * @param backend - The fake backend state.
 */
async function installFakeApi(page: Page, backend: FakeBackend): Promise<void> {
  await page.route('**/api/edits/edit-1/script', async (route) => {
    if (route.request().method() === 'POST') {
      const body = route.request().postDataJSON() as {
        lines: FakeBackend['lines'];
      };
      backend.lines = body.lines;
      await route.fulfill({
        contentType: 'application/json',
        body: envelope({ script: backend.lines }),
      });
      return;
    }
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ script: backend.lines }),
    });
  });
  await page.route('**/api/edits/edit-1/transcript', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ words: backend.words }),
    });
  });
}

/**
 * Opens the script station harness at its project's viewport. The
 * width assertion runs first: a `setViewportSize` here used to force
 * phone width in every project, so the pane projects never really
 * ran this journey at pane width.
 *
 * @param page - The page to open.
 * @param projectName - Name of the Playwright project running the test.
 */
async function openHarness(page: Page, projectName: string): Promise<void> {
  expectProjectViewport(page, projectName);
  await page.route(/^http:\/\/127\.0\.0\.1:5173\/script-harness\?/, async (route) => {
    await route.fulfill({
      contentType: 'text/html',
      body:
        '<!doctype html><title>script harness</title><div id="root"></div>' +
        '<script type="module" src="/test/script-harness.tsx"></script>',
    });
  });
  await page.goto('/script-harness?edit=edit-1&lang=en');
  await expect(page.getByTestId('script-editor')).toBeVisible();
}

test('disables the editor while the first script load is delayed, then enables it', async ({
  page,
}, testInfo) => {
  const backend = makeBackend();
  let releaseLoad: () => void = () => undefined;
  const loadGate = new Promise<void>((resolve) => {
    releaseLoad = resolve;
  });
  await page.route('**/api/edits/edit-1/script', async (route) => {
    await loadGate;
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ script: backend.lines }),
    });
  });
  await page.route('**/api/edits/edit-1/transcript', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ words: backend.words }),
    });
  });
  await openHarness(page, testInfo.project.name);

  // While the load is pending the station says so and nothing can be
  // edited, saved or opened in the read sheet over unknown lines.
  await expect(page.getByTestId('script-loading')).toBeVisible();
  await expect(page.getByTestId('script-add-line')).toBeDisabled();
  await expect(page.getByTestId('read-sheet-open')).toBeDisabled();
  await expect(page.getByTestId('script-save')).toBeDisabled();
  await expect(page.getByTestId('script-editor')).not.toContainText('No script lines yet.');

  releaseLoad();
  await expect(page.getByTestId('script-loading')).toHaveCount(0);
  await expect(page.getByTestId('script-add-line')).toBeEnabled();
  await expect(page.getByTestId('read-sheet-open')).toBeEnabled();
  await expect(page.getByTestId('script-line-text').first()).toHaveValue(
    'من سایت را با سرعت ساختم',
  );
});

test('keeps the editor disabled after a failed first load so no partial script saves', async ({
  page,
}, testInfo) => {
  await page.route('**/api/edits/edit-1/script', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        ok: false,
        command: 'test',
        version: '0.1.0',
        durationMs: 1,
        findings: [],
      }),
    });
  });
  await page.route('**/api/edits/edit-1/transcript', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ words: [] }),
    });
  });
  await openHarness(page, testInfo.project.name);

  await expect(page.getByTestId('script-load-error')).toBeVisible();
  await expect(page.getByTestId('script-loading')).toHaveCount(0);
  await expect(page.getByTestId('script-add-line')).toBeDisabled();
  await expect(page.getByTestId('read-sheet-open')).toBeDisabled();
  await expect(page.getByTestId('script-save')).toBeDisabled();
  await expect(page.getByTestId('script-retry')).toBeEnabled();
});

test('editing a line, saving, and reading it in the sheet', async ({ page, context }, testInfo) => {
  const backend = makeBackend();
  await installFakeApi(page, backend);
  await openHarness(page, testInfo.project.name);

  // The seeded transcript marks its substitution beside the script.
  await expect(page.getByTestId('transcript-panel')).toBeVisible();
  await expect(page.locator('[data-mark="missing"]', { hasText: 'سایت' })).toBeVisible();
  await expect(page.locator('[data-mark="extra"]', { hasText: 'وبسایت' })).toBeVisible();

  // Edit line 2 and save; the server keeps the new text.
  const secondLine = page.getByTestId('script-line-text').nth(1);
  await secondLine.fill('نسخه تازه برای خواندن');
  await page.getByTestId('script-save').click();
  await expect(page.getByTestId('script-saved')).toBeVisible();

  // The read sheet shows the edited line; space advances it.
  await page.getByTestId('read-sheet-open').click();
  await expect(page.getByTestId('read-sheet-line')).toContainText('من سایت را با سرعت ساختم');
  await page.keyboard.press(' ');
  await expect(page.getByTestId('read-sheet-position')).toHaveText('Line 2 of 2');
  await expect(page.getByTestId('read-sheet-line')).toContainText('نسخه تازه برای خواندن');

  // A swipe back (right) returns to line 1, and a swipe on (left) to line 2.
  const sheet = page.getByTestId('read-sheet');
  await sheet.evaluate((element) => {
    const touchAt = (clientX: number): Touch =>
      new Touch({ identifier: 1, target: element, clientX, clientY: 400 });
    element.dispatchEvent(
      new TouchEvent('touchstart', {
        bubbles: true,
        cancelable: true,
        changedTouches: [touchAt(100)],
      }),
    );
    element.dispatchEvent(
      new TouchEvent('touchend', {
        bubbles: true,
        cancelable: true,
        changedTouches: [touchAt(300)],
      }),
    );
  });
  await expect(page.getByTestId('read-sheet-position')).toHaveText('Line 1 of 2');
  await sheet.evaluate((element) => {
    const touchAt = (clientX: number): Touch =>
      new Touch({ identifier: 1, target: element, clientX, clientY: 400 });
    element.dispatchEvent(
      new TouchEvent('touchstart', {
        bubbles: true,
        cancelable: true,
        changedTouches: [touchAt(300)],
      }),
    );
    element.dispatchEvent(
      new TouchEvent('touchend', {
        bubbles: true,
        cancelable: true,
        changedTouches: [touchAt(100)],
      }),
    );
  });
  await expect(page.getByTestId('read-sheet-position')).toHaveText('Line 2 of 2');

  // With the network off the read sheet still reads from the cache.
  await page.getByTestId('read-sheet-back').click();
  await context.setOffline(true);
  await page.getByTestId('read-sheet-open').click();
  await expect(page.getByTestId('read-sheet-line')).toContainText('من سایت را با سرعت ساختم');
  await context.setOffline(false);

  // A reload loads the saved line from the server again.
  await page.reload();
  await expect(page.getByTestId('script-editor')).toBeVisible();
  await expect(page.getByTestId('script-line-text').nth(1)).toHaveValue('نسخه تازه برای خواندن');
});
