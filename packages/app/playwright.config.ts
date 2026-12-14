import { defineConfig } from '@playwright/test';

/**
 * Playwright journeys for the app (tasks P10.01 to P10.12): the Vite dev
 * server serves the real app, and the specs intercept the API at the
 * network layer because the P9 server routes are not built yet
 * (P9.03). When the server lands, the same journeys run against it
 * by dropping the interception.
 *
 * Projects (task P10.12, feature F-119): every journey runs on the
 * desktop viewport and at the Claude Code browser pane's widths. The
 * pane band is 720px to 1099px (`plan/design/studio-design.md` section
 * 4), and the pane projects pin its tested widths, 800px and 1024px,
 * so a journey that only fits a full screen fails here first.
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
  projects: [
    {
      name: 'desktop',
      use: { viewport: { width: 1280, height: 720 } },
    },
    {
      name: 'browser-pane-800',
      use: { viewport: { width: 800, height: 900 } },
    },
    {
      name: 'browser-pane-1024',
      use: { viewport: { width: 1024, height: 900 } },
    },
  ],
  webServer: {
    command: 'pnpm exec vite --port 5173 --strictPort --host 127.0.0.1',
    url: 'http://127.0.0.1:5173',
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
