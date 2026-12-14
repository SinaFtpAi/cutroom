import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';

/**
 * The effective viewport width of every Playwright project in
 * `playwright.config.ts`, keyed by project name. One map for every
 * spec that pins its project's width: the config declares the widths,
 * and these assertions prove a journey really ran at its project's
 * width instead of at a width a spec-level pin forced on it.
 */
export const PROJECT_VIEWPORT_WIDTHS: Readonly<Record<string, number>> = {
  desktop: 1280,
  'browser-pane-800': 800,
  'browser-pane-1024': 1024,
  phone: 390,
};

/**
 * Fails when the page is not running at its project's declared width.
 * A spec-level `test.use({ viewport })` or `page.setViewportSize`
 * silently overrides the project viewport, so the pane projects
 * would claim coverage they never ran; this assertion turns that
 * override into a failure in the project it defeats. An unknown
 * project name expects width -1, which no viewport has, so a new
 * project without a map entry fails here instead of passing vaguely.
 *
 * @param page - The page whose effective viewport is checked.
 * @param projectName - Name of the Playwright project running the test.
 */
export function expectProjectViewport(page: Page, projectName: string): void {
  const expectedWidth = PROJECT_VIEWPORT_WIDTHS[projectName] ?? -1;
  expect(page.viewportSize()?.width).toBe(expectedWidth);
}
