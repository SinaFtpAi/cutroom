import { test } from '@playwright/test';

import { expectProjectViewport } from './viewport.js';

/**
 * Pins every Playwright project's declared viewport (task P10.12 fix
 * round): desktop, both browser-pane widths and phone. A future
 * config edit that drops or changes a project's width, or a spec
 * pin in this file, fails here in the project whose width changed.
 */
test('runs at the viewport width its Playwright project declares', ({ page }, testInfo) => {
  expectProjectViewport(page, testInfo.project.name);
});
