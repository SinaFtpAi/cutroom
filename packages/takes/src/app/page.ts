import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { fileOperationError } from '../finding.js';
import type { PicksManifest } from './manifest.js';

/**
 * The picks page (task P4.02): the HTML shell with the manifest as
 * embedded JSON, and the static page script and styles served beside
 * it. The shell is generic (the Python takepick page, behaviour for
 * behaviour): the reel's own text is HTML-escaped, and the manifest
 * JSON escapes `<` so no value can end the script element early.
 */

/** Folder holding the browser assets (`picks.js`, `picks.css`). */
const PAGE_DIR = join(dirname(fileURLToPath(import.meta.url)), 'page');

/** Escape a JSON string may carry for `<`, keeping `</script>` out of the data. */
const LESS_THAN_ESCAPE = '\\u003c';

/**
 * Escapes text for HTML content and attributes.
 *
 * @param value - The text to escape.
 * @returns The escaped text.
 */
function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Renders the picks page HTML for one manifest.
 *
 * @param manifest - The manifest to embed as JSON.
 * @returns The HTML document.
 */
export function renderPicksPage(manifest: PicksManifest): string {
  const data = JSON.stringify(manifest).replaceAll('<', LESS_THAN_ESCAPE);
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(manifest.title)} | Choose takes</title>`,
    '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Vazirmatn:wght@400;700&display=swap">',
    '<link rel="stylesheet" href="/picks.css">',
    '</head>',
    '<body>',
    `<header><div><h1>Choose the takes</h1><p>${escapeHtml(manifest.title)}</p></div><div class="save"><button id="save" type="button">Save choices</button><span id="status" role="status" aria-live="polite">Loading saved choices...</span></div></header>`,
    '<main>',
    `<p class="intro">${escapeHtml(manifest.intro)}</p>`,
    `<p class="source">Source footage: <bdi dir="ltr">${escapeHtml(manifest.source)}</bdi></p>`,
    '<nav id="nav" aria-label="Jump to line"></nav><form id="picks"></form>',
    '</main>',
    `<script type="application/json" id="data">${data}</script>`,
    '<script src="/picks.js"></script>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

/**
 * Reads the static browser assets the server answers for the page.
 * The script drives the form (one clip per take, the suggested pick,
 * other range, leave out, notes, questions) and posts the choices to
 * `/choices`; the styles are the dark takepick sheet.
 *
 * @returns The script and style texts.
 * @throws {CutwrightError} `CR-E4303` when a page asset cannot be read.
 */
export async function readPicksPageAssets(): Promise<{ js: string; css: string }> {
  try {
    const [js, css] = await Promise.all([
      readFile(join(PAGE_DIR, 'picks.js'), 'utf8'),
      readFile(join(PAGE_DIR, 'picks.css'), 'utf8'),
    ]);
    return { js, css };
  } catch (error) {
    throw fileOperationError('The picks page assets could not be read.', PAGE_DIR, error);
  }
}
