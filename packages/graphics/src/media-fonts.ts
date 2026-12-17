import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { CutwrightError, finding } from '@cutwright/core';

import { maskHtmlComments } from './manifest.js';
import {
  FILE_IO_CODE,
  INVALID_VALUE_CODE,
  PATH_NOT_FOUND_CODE,
  PROCESS_FAILED_CODE,
  lineAtOffset,
} from './media-shared.js';

/** One remote font reference found in a page, with its 1-based line. */
export interface RemoteFontReference {
  /** The remote URL as written. */
  url: string;
  /** 1-based line of the reference. */
  line: number;
}

/** Absolute http(s) or protocol-relative URL body. */
const REMOTE_URL_BODY = String.raw`(?:https?:)?//[^\s"'()<>]+`;
/** A URL that names a font or stylesheet, so fetching it is a font fetch. */
const FONT_URL_PATTERN = /font|googleapis|gstatic|\.(?:woff2?|ttf|otf|css)(?:[?#]|$)/i;

/**
 * Blanks every CSS block comment (`/* ... *\/`, plus an unterminated
 * comment running to end of text) with spaces, preserving offsets
 * and newlines, so a commented-out `url(...)` never counts as a font
 * fetch while line numbers stay aligned with the original text.
 *
 * @param text - Source text to mask.
 * @returns The masked text, the same length as the input.
 */
function maskCssComments(text: string): string {
  const masked: string[] = [];
  for (let index = 0; index < text.length; index += 1) {
    masked.push(text.charAt(index));
  }
  const blankRange = (start: number, end: number): void => {
    for (let index = start; index < end && index < masked.length; index += 1) {
      if (masked[index] !== '\n') {
        masked[index] = ' ';
      }
    }
  };
  let searchFrom = 0;
  for (;;) {
    const commentStart = text.indexOf('/*', searchFrom);
    if (commentStart === -1) {
      break;
    }
    const commentEnd = text.indexOf('*/', commentStart + 2);
    if (commentEnd === -1) {
      blankRange(commentStart, text.length);
      break;
    }
    blankRange(commentStart, commentEnd + 2);
    searchFrom = commentEnd + 2;
  }
  return masked.join('');
}

/**
 * Finds the remote font references of one HTML page: absolute
 * http(s) or protocol-relative URLs in `href`/`src` attributes
 * (quoted or unquoted), `url(...)` values, and `@import`s that name
 * a font or stylesheet. References inside HTML or CSS comments are
 * inert and never count, and a `url(...)` counts only when it names
 * a font or stylesheet, so a remote image is not a font fetch. A
 * render may only use fonts localised into the workspace, so every
 * such reference must be gone before HyperFrames opens the page.
 *
 * @param html - Page or composition source text.
 * @returns The references in document order, de-duplicated by line.
 */
export function findRemoteFontReferences(html: string): RemoteFontReference[] {
  // Comment masking reuses the manifest module's HTML mask (offsets
  // preserved) and adds the CSS block-comment mask, so commented-out
  // references never count while match offsets still index `html`.
  const maskedHtml = maskCssComments(maskHtmlComments(html));
  const found: RemoteFontReference[] = [];
  const seen = new Set<string>();
  const record = (url: string, offset: number, force: boolean): void => {
    if (!force && !FONT_URL_PATTERN.test(url)) {
      return;
    }
    const line = lineAtOffset(html, offset);
    const key = `${String(line)}|${url}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    found.push({ url, line });
  };
  const attributePattern = new RegExp(
    String.raw`\b(?:href|src)\s*=\s*(?:"(${REMOTE_URL_BODY})"|'(${REMOTE_URL_BODY})'|(${REMOTE_URL_BODY}))`,
    'gi',
  );
  for (const match of maskedHtml.matchAll(attributePattern)) {
    record(match[1] ?? match[2] ?? match[3] ?? '', match.index, false);
  }
  const urlPattern = new RegExp(String.raw`url\(\s*["']?(${REMOTE_URL_BODY})`, 'gi');
  for (const match of maskedHtml.matchAll(urlPattern)) {
    // A `url(...)` is a font fetch only when it names a font or
    // stylesheet; a remote image must not be refused as a font.
    record(match[1] ?? '', match.index, false);
  }
  const importPattern = new RegExp(
    String.raw`@import\s+(?:url\(\s*)?["'](${REMOTE_URL_BODY})`,
    'gi',
  );
  for (const match of maskedHtml.matchAll(importPattern)) {
    record(match[1] ?? '', match.index, true);
  }
  return found.sort((left, right) => left.line - right.line || left.url.localeCompare(right.url));
}

/**
 * Outcome of one `hyperframes-localize-fonts` run by an injected
 * runner: either it ran (and returned the localised HTML) or it
 * could not run at all. The CLI supplies the real runner; tests
 * inject a canned one, so this package never spawns a process.
 */
export type FontLocalizeOutcome =
  { status: 'ran'; html: string } | { status: 'failed'; detail: string };

/**
 * Localises the fonts of one HTML page: reads the page on stdin,
 * writes the localised page on stdout (`hyperframes-localize-fonts`).
 * The CLI supplies the real implementation.
 */
export type FontLocalizeRunner = (html: string) => Promise<FontLocalizeOutcome>;

/**
 * Localises the remote fonts of one page through the injected
 * runner and verifies the result: a page with no remote font
 * reference is returned untouched (the runner is not even called),
 * and a localised page that still references a remote font is
 * refused, because a render must never fetch from the network.
 *
 * @param html - Page source text, possibly with remote fonts.
 * @param runner - `hyperframes-localize-fonts` runner.
 * @returns The page with local fonts only.
 * @throws {CutwrightError} `CR-E2001` when the runner fails or throws;
 *   `CR-E1104` when the localised page still fetches a remote font.
 */
export async function localizeHtmlFonts(html: string, runner: FontLocalizeRunner): Promise<string> {
  if (findRemoteFontReferences(html).length === 0) {
    return html;
  }
  let outcome: FontLocalizeOutcome;
  try {
    outcome = await runner(html);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CutwrightError(
      finding(PROCESS_FAILED_CODE, {
        message: `hyperframes-localize-fonts could not run: ${detail}`,
        hint: 'Run cutwright doctor to fix the local setup, then run the command again.',
        data: { detail },
      }),
      { cause: error },
    );
  }
  if (outcome.status === 'failed') {
    throw new CutwrightError(
      finding(PROCESS_FAILED_CODE, {
        message: `hyperframes-localize-fonts could not localise the page fonts: ${outcome.detail}`,
        hint: 'Run cutwright doctor to fix the local setup, then run the command again.',
        data: { detail: outcome.detail },
      }),
    );
  }
  const remaining = findRemoteFontReferences(outcome.html);
  const firstRemaining = remaining[0];
  if (firstRemaining !== undefined) {
    throw new CutwrightError(
      finding(INVALID_VALUE_CODE, {
        message: `Localised page still fetches a remote font ('${firstRemaining.url}' at line ${String(firstRemaining.line)}).`,
        hint: 'Localise the font into the workspace assets/fonts folder (cutwright doctor names the pinned font location) so no render fetches from the network.',
        location: { line: firstRemaining.line },
        data: { url: firstRemaining.url },
      }),
    );
  }
  return outcome.html;
}

/** What {@link localizeStageFonts} reports for one staged project. */
export interface LocalizedStageFonts {
  /** Project-relative HTML files checked, sorted. */
  filesChecked: string[];
  /** Project-relative HTML files whose fonts were localised, sorted. */
  filesLocalized: string[];
}

/**
 * Lists every HTML file below one folder as absolute paths, sorted.
 * A symlink is listed as one entry and never walked, so a link cycle
 * cannot loop the walk.
 *
 * @param folder - Absolute folder to walk.
 * @returns Absolute HTML file paths, sorted.
 */
function listHtmlFiles(folder: string): string[] {
  const files: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const entryPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(entryPath);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.html')) {
        files.push(entryPath);
      }
    }
  };
  walk(folder);
  return files.sort();
}

/**
 * Localises fonts across one staged layer project before a render:
 * the page and every staged block composition are checked, remote
 * font references are rewritten through the runner in place, and a
 * page that cannot be localised fails before HyperFrames opens it.
 * Files without remote fonts are left byte-identical.
 *
 * @param stageDir - Absolute stage folder holding `index.html`.
 * @param runner - `hyperframes-localize-fonts` runner.
 * @returns The checked and localised project-relative files.
 * @throws {CutwrightError} `CR-E8002` when the stage folder is missing;
 *   `CR-E8004` when a file cannot be read or written; plus every
 *   error {@link localizeHtmlFonts} raises.
 */
export async function localizeStageFonts(
  stageDir: string,
  runner: FontLocalizeRunner,
): Promise<LocalizedStageFonts> {
  let stats: ReturnType<typeof statSync>;
  try {
    stats = statSync(stageDir);
  } catch {
    throw new CutwrightError(
      finding(PATH_NOT_FOUND_CODE, {
        message: `Stage folder ${stageDir} was not found.`,
        hint: 'Generate the layer page into the stage folder first, then localise its fonts.',
        location: { file: stageDir },
        data: { path: stageDir },
      }),
    );
  }
  if (!stats.isDirectory()) {
    throw new CutwrightError(
      finding(PATH_NOT_FOUND_CODE, {
        message: `Stage path ${stageDir} is not a folder.`,
        hint: 'Point font localization at the stage folder holding the generated index.html.',
        location: { file: stageDir },
        data: { path: stageDir },
      }),
    );
  }
  const filesChecked: string[] = [];
  const filesLocalized: string[] = [];
  for (const filePath of listHtmlFiles(stageDir)) {
    const relativePath = relative(stageDir, filePath).split(sep).join('/');
    filesChecked.push(relativePath);
    let text: string;
    try {
      text = readFileSync(filePath, 'utf8');
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new CutwrightError(
        finding(FILE_IO_CODE, {
          message: `Staged page ${filePath} could not be read: ${detail}`,
          hint: 'Check that the stage folder is readable, then run the command again.',
          location: { file: filePath },
          data: { path: filePath },
        }),
        { cause: error },
      );
    }
    if (findRemoteFontReferences(text).length === 0) {
      continue;
    }
    const localized = await localizeHtmlFonts(text, runner);
    try {
      writeFileSync(filePath, localized, 'utf8');
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new CutwrightError(
        finding(FILE_IO_CODE, {
          message: `Localised page ${filePath} could not be written: ${detail}`,
          hint: 'Check that the stage folder is writable, then run the command again.',
          location: { file: filePath },
          data: { path: filePath },
        }),
        { cause: error },
      );
    }
    filesLocalized.push(relativePath);
  }
  return { filesChecked: filesChecked.sort(), filesLocalized: filesLocalized.sort() };
}
