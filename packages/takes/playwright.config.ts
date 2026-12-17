import { defineConfig } from '@playwright/test';

/**
 * Playwright config for the picks app end-to-end tests (task P4.02):
 * one serial worker, because the spec drives one managed server
 * started by the real `cutwright picks --open` binary.
 */
export default defineConfig({
  testDir: './e2e',
  timeout: 90_000,
  workers: 1,
  reporter: 'list',
  use: {
    headless: true,
  },
});
