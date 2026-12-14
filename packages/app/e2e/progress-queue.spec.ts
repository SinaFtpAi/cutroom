import { expect, test } from '@playwright/test';
import type { Page, Route } from '@playwright/test';

/**
 * Progress and queue journeys (task P10.11): a draft's layer bars
 * advance live as progress events arrive, with no reload, and
 * cancelling a job from the Queue page reflects within one
 * second. The harness mounts the real components with the real
 * stream and queue clients; the API is intercepted with one
 * fake backend because the P9 server routes are not built yet.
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
  jobs: {
    id: string;
    pool: string;
    kind: string;
    state: string;
    attempts: number;
    projectName: string;
    position: number | null;
    etaSeconds: number | null;
  }[];
  /** Every broadcast payload in order; each browser drains its own cursor. */
  events: string[];
  waiters: (() => void)[];
  eventSeq: number;
  /** How many times the jobs list route was fetched. */
  jobsRequests: number;
}

/**
 * Builds a fresh backend with one queued render job.
 *
 * @returns The backend.
 */
function makeBackend(): FakeBackend {
  return {
    jobs: [
      {
        id: 'job-render-1',
        pool: 'render',
        kind: 'render-layer',
        state: 'queued',
        attempts: 0,
        projectName: 'Launch series',
        position: 2,
        etaSeconds: 180,
      },
    ],
    events: [],
    waiters: [],
    eventSeq: 0,
    jobsRequests: 0,
  };
}

/**
 * Sends one event payload to every open stream connection.
 *
 * @param backend - The shared backend.
 * @param event - The stream event value.
 */
function broadcast(backend: FakeBackend, event: unknown): void {
  backend.events.push(JSON.stringify(event));
  const waiters = backend.waiters.splice(0, backend.waiters.length);
  for (const waiter of waiters) {
    waiter();
  }
}

/**
 * Installs the fake jobs API and event stream on one page.
 *
 * @param page - The page to intercept.
 * @param backend - The backend shared with the page.
 */
async function installFakeApi(page: Page, backend: FakeBackend): Promise<void> {
  await page.route('**/api/jobs', async (route) => {
    backend.jobsRequests += 1;
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({ jobs: backend.jobs }),
    });
  });
  await page.route('**/api/jobs/*/cancel', async (route) => {
    const job = backend.jobs[0];
    if (job !== undefined) {
      job.state = 'cancelled';
    }
    broadcast(backend, {
      type: 'job.cancelled',
      jobId: 'job-render-1',
      pool: 'render',
      kind: 'render-layer',
    });
    await route.fulfill({
      contentType: 'application/json',
      body: envelope({
        id: 'job-render-1',
        pool: 'render',
        kind: 'render-layer',
        state: 'cancelled',
        attempts: 0,
      }),
    });
  });
  let deliveredCount = 0;
  await page.route('**/api/events', async (route: Route) => {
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
 * Opens the progress harness for one view.
 *
 * @param page - The page to open.
 * @param view - `draft` for the layer panel, `queue` for the Queue page.
 */
async function openHarness(page: Page, view: string): Promise<void> {
  await page.route(/^http:\/\/127\.0\.0\.1:5173\/progress-harness\?/, async (route) => {
    await route.fulfill({
      contentType: 'text/html',
      body:
        '<!doctype html><title>progress harness</title><div id="root"></div>' +
        '<script type="module" src="/test/progress-harness.tsx"></script>',
    });
  });
  const query = new URLSearchParams({ lang: 'en', view });
  await page.goto(`/progress-harness?${query.toString()}`);
}

test('a draft layer bar advances live without a reload', async ({ page }) => {
  const backend = makeBackend();
  await installFakeApi(page, backend);
  await openHarness(page, 'draft');
  await expect(page.getByTestId('draft-progress')).toBeVisible();
  await expect(page.getByTestId('draft-progress')).toContainText('No progress yet.');

  broadcast(backend, {
    type: 'progress',
    job: 'job-render-1',
    edit: 'edit-1',
    station: 'station-captions',
    node: 'render-layer',
    stage: 'rendering',
    layer: 'captions',
    done: 120,
    total: 480,
    unit: 'frames',
    etaSeconds: 12,
  });
  const captionsBarValue = (): Promise<string | null> =>
    page
      .locator('[data-layer="captions"] progress')
      .evaluate((element) => element.getAttribute('value'));
  await expect.poll(captionsBarValue).toBe('120');
  await expect(page.getByTestId('draft-progress')).toContainText('120 of 480 frames');

  broadcast(backend, {
    type: 'progress',
    job: 'job-render-1',
    edit: 'edit-1',
    station: 'station-captions',
    node: 'render-layer',
    stage: 'rendering',
    layer: 'captions',
    done: 360,
    total: 480,
    unit: 'frames',
    etaSeconds: 4,
  });
  await expect.poll(captionsBarValue).toBe('360');
  await expect(page.getByTestId('draft-progress')).toContainText('360 of 480 frames');

  broadcast(backend, { type: 'job', job: 'job-render-1', state: 'done' });
  await expect(page.getByTestId('draft-progress')).toContainText('Done');
});

test('progress broadcasts do not reload the job list', async ({ page }) => {
  const backend = makeBackend();
  await installFakeApi(page, backend);
  await openHarness(page, 'queue');
  await expect(page.getByTestId('queue-job-row')).toContainText('render-layer');
  expect(backend.jobsRequests).toBe(1);

  // Several progress payloads (up to four a second in production)
  // must not re-run the jobs fetch on every broadcast.
  for (const done of [120, 240, 360]) {
    broadcast(backend, {
      type: 'progress',
      job: 'job-render-1',
      edit: 'edit-1',
      station: 'station-captions',
      node: 'render-layer',
      stage: 'rendering',
      layer: 'captions',
      done,
      total: 480,
      unit: 'frames',
    });
  }
  // A final job event proves the stream reached the page.
  broadcast(backend, { type: 'job', job: 'job-render-1', state: 'leased' });
  await expect(page.getByTestId('queue-job-row')).toContainText('Running');
  expect(backend.jobsRequests).toBe(1);
});

test('cancelling a queued job from the Queue page reflects within one second', async ({ page }) => {
  const backend = makeBackend();
  await installFakeApi(page, backend);
  await openHarness(page, 'queue');
  await expect(page.getByTestId('queue-job-row')).toContainText('render-layer');
  await expect(page.getByTestId('queue-job-row')).toContainText('Queue position 2');

  const startedAt = Date.now();
  await page.getByTestId('job-cancel').click();
  await expect(page.getByTestId('queue-job-row')).toContainText('Cancelled', { timeout: 1_000 });
  expect(Date.now() - startedAt).toBeLessThan(1_000);
  await expect(page.getByTestId('job-cancel')).toHaveCount(0);
});
