import { defineConfig } from '@playwright/test';

/**
 * Playwright journeys for the app shell (task P10.01): the Vite dev
 * server serves the real app, and the spec intercepts the API at the
 * network layer because the P9 server routes are not built yet
 * (P9.03). When the server lands, the same journeys run against it
 * by dropping the interception.
 */
export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  workers: 1,
  reporter: 'list',
  use: {
    baseURL: 'http://127.0.0.1:5173',
    headless: true,
  },
  webServer: {
    command: 'pnpm exec vite --port 5173 --strictPort --host 127.0.0.1',
    url: 'http://127.0.0.1:5173',
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
