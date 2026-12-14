import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';

/**
 * App-shell journeys (task P10.01): sign in in English and in Persian,
 * see the empty inbox in both directions, survive a server restart
 * (the event stream resumes with the last event id), and see an
 * instance theme change colours and logo with no code change.
 *
 * The API is intercepted at the network layer because the P9 server
 * routes (P9.03) are not built yet; everything else is the real app
 * in a real browser.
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
 * Installs the fake API on one page. The event stream answers the
 * first connection with one event and then ends (the "restart"); the
 * second answer records its `Last-Event-ID` header for the assert.
 *
 * @param page - The page to intercept.
 * @param options - Instance language and theme overrides.
 * @returns A probe whose `resumedWithId` fills in on reconnect.
 */
async function installFakeApi(
  page: Page,
  options: { language: 'en' | 'fa'; themePrimary?: string; logoSrc?: string },
): Promise<{ resumedWithId: () => string | null }> {
  let resumedWithId: string | null = null;
  let eventCalls = 0;
  await page.route('**/api/instance', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({
        name: 'Demo instance',
        language: options.language,
        theme: {
          ...(options.themePrimary === undefined
            ? {}
            : { tokens: { primary: options.themePrimary } }),
          ...(options.logoSrc === undefined ? {} : { logo: { src: options.logoSrc } }),
        },
      }),
    });
  });
  await page.route('**/api/auth/login', async (route) => {
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ user: { id: 'u1', name: 'Sara', language: options.language } }),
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
      body: envelope({ items: [] }),
    });
  });
  await page.route('**/api/events', async (route: Route) => {
    eventCalls += 1;
    if (eventCalls > 1 && resumedWithId === null) {
      // Only the first reconnect is the resume under test; later
      // reconnect cycles carry newer ids and must not overwrite it.
      resumedWithId = route.request().headers()['last-event-id'] ?? null;
    }
    // Every fulfilled stream ends at once (the simulated restart);
    // what matters is the `Last-Event-ID` the client sends to reopen.
    const body =
      eventCalls === 1
        ? 'id: 41\ndata: {"type":"station.changed"}\n\n'
        : 'id: 42\ndata: {"type":"hold.acquired"}\n\n';
    await route.fulfill({
      contentType: 'text/event-stream',
      body,
    });
  });
  return {
    resumedWithId: () => resumedWithId,
  };
}

/**
 * Signs in through the real form with the fake API installed.
 *
 * @param page - The page already showing the app.
 * @param language - Which language the instance defaults to.
 */
async function signIn(page: Page, language: 'en' | 'fa'): Promise<void> {
  await page.goto('/login');
  await page.getByLabel(language === 'fa' ? 'نام یا ایمیل' : 'Name or email').fill('sara');
  await page.getByLabel(language === 'fa' ? 'گذرواژه' : 'Password').fill('secret');
  await page.getByRole('button', { name: language === 'fa' ? 'ورود' : 'Sign in' }).click();
}

test('signs in in English, sees the empty inbox left-to-right, and the stream resumes after a restart', async ({
  page,
}) => {
  const probe = await installFakeApi(page, { language: 'en' });
  await signIn(page, 'en');
  await expect(page.getByTestId('inbox-empty')).toBeVisible();
  await expect(page.getByText('Your inbox is empty.')).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
  // The first stream ended (server restart): the client must have
  // reconnected carrying the last event id it saw. (The badge text
  // cycles between Connected and Reconnecting while the fake streams
  // keep ending; the exact state sequence is pinned in unit tests.)
  await expect.poll(() => probe.resumedWithId()).toBe('41');
  await expect(page.getByTestId('connection-state')).toContainText(/Connected|Reconnecting/u);
});

test('signs in in Persian, sees the empty inbox right-to-left, and the stream resumes after a restart', async ({
  page,
}) => {
  const probe = await installFakeApi(page, { language: 'fa' });
  await signIn(page, 'fa');
  await expect(page.getByTestId('inbox-empty')).toBeVisible();
  await expect(page.getByText('صندوق ورودی شما خالی است.')).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect.poll(() => probe.resumedWithId()).toBe('41');
});

test('an instance theme changes the primary colour and the logo without code changes', async ({
  page,
}) => {
  await installFakeApi(page, {
    language: 'en',
    themePrimary: '#b91c1c',
    logoSrc: '/instance-logo.svg',
  });
  await page.route('**/instance-logo.svg', async (route) => {
    await route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>',
    });
  });
  await signIn(page, 'en');
  await expect(page.getByTestId('inbox-empty')).toBeVisible();
  const primary = await page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue('--cutroom-primary').trim(),
  );
  expect(primary).toBe('#b91c1c');
  await expect(page.getByTestId('theme-logo')).toHaveAttribute('src', '/instance-logo.svg');
});
