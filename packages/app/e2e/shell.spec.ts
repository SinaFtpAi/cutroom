import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';

import { CLIENT_FAILURE_CODE } from '../src/api/findings.js';
import { SESSION_STORAGE_KEY } from '../src/session/session.js';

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
 * One error envelope body as the server returns it.
 *
 * @param findings - The findings to carry.
 * @returns The JSON text.
 */
function errorEnvelope(findings: unknown[]): string {
  return JSON.stringify({
    ok: false,
    command: 'test',
    version: '0.1.0',
    durationMs: 1,
    findings,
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
  options: {
    language: 'en' | 'fa';
    themePrimary?: string;
    themeBackground?: string;
    logoSrc?: string;
    loginFails?: boolean;
    inboxFails?: boolean;
  },
): Promise<{
  resumedWithId: () => string | null;
  logoutCalls: () => number;
  setInboxFails: (fails: boolean) => void;
  setLogoutFails: (fails: boolean) => void;
  setInstanceFails: (fails: boolean) => void;
}> {
  let resumedWithId: string | null = null;
  let eventCalls = 0;
  let logoutCalls = 0;
  // Failure switches the failure journeys flip mid-test, so one
  // retry click can be proven against the same installed fake API.
  let inboxFails = options.inboxFails ?? false;
  let logoutFails = false;
  let instanceFails = false;
  await page.route('**/api/instance', async (route) => {
    if (instanceFails) {
      await route.abort();
      return;
    }
    const tokens: Record<string, string> = {};
    if (options.themePrimary !== undefined) {
      tokens.primary = options.themePrimary;
    }
    if (options.themeBackground !== undefined) {
      tokens.background = options.themeBackground;
    }
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({
        name: 'Demo instance',
        language: options.language,
        theme: {
          ...(Object.keys(tokens).length === 0 ? {} : { tokens }),
          ...(options.logoSrc === undefined ? {} : { logo: { src: options.logoSrc } }),
        },
      }),
    });
  });
  await page.route('**/api/auth/login', async (route) => {
    if (options.loginFails === true) {
      await route.fulfill({
        contentType: 'application/json',
        body: errorEnvelope([
          {
            code: CLIENT_FAILURE_CODE,
            severity: 'error',
            message: 'Sign-in was refused.',
            hint: 'Check the name and password, then try again.',
            data: { stack: 'fake stack that must never be shown' },
          },
        ]),
      });
      return;
    }
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ user: { id: 'u1', name: 'Sara', language: options.language } }),
    });
  });
  await page.route('**/api/auth/logout', async (route) => {
    logoutCalls += 1;
    if (logoutFails) {
      await route.abort();
      return;
    }
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ loggedOut: true }),
    });
  });
  await page.route('**/api/me/inbox', async (route) => {
    if (inboxFails) {
      await route.abort();
      return;
    }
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
    logoutCalls: () => logoutCalls,
    setInboxFails: (fails) => {
      inboxFails = fails;
    },
    setLogoutFails: (fails) => {
      logoutFails = fails;
    },
    setInstanceFails: (fails) => {
      instanceFails = fails;
    },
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
  // reconnected carrying the last event id it saw. (The badge cycles
  // while the fake streams keep ending; the exact backoff sequence,
  // which doubles across these immediate closes, is pinned in the
  // event-stream unit tests.)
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

test('an instance theme changes rendered colours and the logo without code changes', async ({
  page,
}) => {
  await installFakeApi(page, {
    language: 'en',
    themePrimary: '#b91c1c',
    themeBackground: '#123456',
    logoSrc: '/instance-logo.svg',
  });
  await page.route('**/instance-logo.svg', async (route) => {
    await route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>',
    });
  });
  await page.goto('/login');
  // Rendered colours, not just the variables: the body takes the
  // background token and the submit button takes the primary token.
  // #123456 is rgb(18, 52, 86); #b91c1c is rgb(185, 28, 28).
  await expect
    .poll(async () => page.evaluate(() => getComputedStyle(document.body).backgroundColor))
    .toBe('rgb(18, 52, 86)');
  await expect
    .poll(async () =>
      page
        .getByTestId('sign-in-submit')
        .evaluate((element) => getComputedStyle(element).backgroundColor),
    )
    .toBe('rgb(185, 28, 28)');
  await signIn(page, 'en');
  await expect(page.getByTestId('inbox-empty')).toBeVisible();
  const primary = await page.evaluate(() =>
    getComputedStyle(document.documentElement).getPropertyValue('--cutwright-primary').trim(),
  );
  expect(primary).toBe('#b91c1c');
  await expect(page.getByTestId('theme-logo')).toHaveAttribute('src', '/instance-logo.svg');
});

test('signing out calls the server, clears the saved session and returns to the login page', async ({
  page,
}) => {
  const probe = await installFakeApi(page, { language: 'en' });
  await signIn(page, 'en');
  await expect(page.getByTestId('inbox-empty')).toBeVisible();
  await expect
    .poll(async () => page.evaluate((key) => window.localStorage.getItem(key), SESSION_STORAGE_KEY))
    .not.toBeNull();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in to Cutwright' })).toBeVisible();
  await expect.poll(() => probe.logoutCalls()).toBe(1);
  expect(
    await page.evaluate((key) => window.localStorage.getItem(key), SESSION_STORAGE_KEY),
  ).toBeNull();
});

test('the password is not kept after signing in and signing out', async ({ page }) => {
  await installFakeApi(page, { language: 'en' });
  await signIn(page, 'en');
  await expect(page.getByTestId('inbox-empty')).toBeVisible();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in to Cutwright' })).toBeVisible();
  // The shell stays mounted across sign-in and sign-out: a password
  // left in its state would refill the form here.
  await expect(page.getByLabel('Password')).toHaveValue('');
});

test('a refused sign-in shows the code, message and hint, and never a stack', async ({ page }) => {
  await installFakeApi(page, { language: 'en', loginFails: true });
  await signIn(page, 'en');
  const alert = page.getByTestId('findings');
  await expect(alert).toBeVisible();
  await expect(alert).toContainText(`${CLIENT_FAILURE_CODE}:`);
  await expect(alert).toContainText('Sign-in was refused.');
  await expect(alert).toContainText('Check the name and password, then try again.');
  await expect(page.locator('body')).not.toContainText('fake stack');
  await expect(page.getByTestId('sign-in-submit')).toBeVisible();
});

test('an inbox failure shows an error state with a retry, not the empty inbox', async ({
  page,
}) => {
  const probe = await installFakeApi(page, { language: 'en', inboxFails: true });
  await signIn(page, 'en');
  const error = page.getByTestId('inbox-error');
  await expect(error).toBeVisible();
  await expect(error).toContainText('The inbox could not be loaded.');
  await expect(page.getByTestId('inbox-empty')).toHaveCount(0);
  probe.setInboxFails(false);
  await page.getByTestId('inbox-retry').click();
  await expect(page.getByTestId('inbox-empty')).toBeVisible();
  await expect(page.getByTestId('inbox-error')).toHaveCount(0);
});

test('an instance failure shows an error state with a retry', async ({ page }) => {
  const probe = await installFakeApi(page, { language: 'en' });
  probe.setInstanceFails(true);
  await page.goto('/login');
  const error = page.getByTestId('instance-error');
  await expect(error).toBeVisible();
  await expect(error).toContainText('The instance settings could not be loaded.');
  probe.setInstanceFails(false);
  await page.getByTestId('instance-retry').click();
  await expect(page.getByTestId('instance-error')).toHaveCount(0);
});

test('a failed sign-out stays signed in and shows its findings, then a retry signs out', async ({
  page,
}) => {
  const probe = await installFakeApi(page, { language: 'en' });
  await signIn(page, 'en');
  await expect(page.getByTestId('inbox-empty')).toBeVisible();
  probe.setLogoutFails(true);
  await page.getByRole('button', { name: 'Sign out' }).click();
  const error = page.getByTestId('sign-out-error');
  await expect(error).toBeVisible();
  await expect(error).toContainText('Signing out did not work.');
  // Still signed in, with the saved session intact, after the failure.
  await expect(page.getByTestId('inbox-empty')).toBeVisible();
  expect(
    await page.evaluate((key) => window.localStorage.getItem(key), SESSION_STORAGE_KEY),
  ).not.toBeNull();
  probe.setLogoutFails(false);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in to Cutwright' })).toBeVisible();
  expect(
    await page.evaluate((key) => window.localStorage.getItem(key), SESSION_STORAGE_KEY),
  ).toBeNull();
  await expect.poll(() => probe.logoutCalls()).toBe(2);
});
