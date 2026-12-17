import { statSync } from 'node:fs';
import { basename } from 'node:path';

import { CutwrightError } from '@cutwright/core';

import { generatorFinding } from './generate-data.js';
import { listFolderFiles } from './generate-files.js';
import type { LayerFont } from './generate-types.js';
import {
  FILE_IO_CODE,
  FONT_FILE_EXTENSIONS,
  FONT_WEIGHT_BY_SUFFIX,
  PATH_NOT_FOUND_CODE,
} from './generate-types.js';

/**
 * Escapes one value for a CSS double-quoted string.
 *
 * @param value - Family or file name as written.
 * @returns The value safe inside the quotes.
 */
function escapeCssString(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}

/**
 * Names the CSS `format()` word for one font file name.
 *
 * @param fileName - Font file name.
 * @returns The format word, such as `truetype` or `woff2`.
 */
function fontFormatOf(fileName: string): string {
  const extension = fileName.slice(fileName.lastIndexOf('.')).toLowerCase();
  switch (extension) {
    case '.woff2': {
      return 'woff2';
    }
    case '.woff': {
      return 'woff';
    }
    case '.otf': {
      return 'opentype';
    }
    default: {
      return 'truetype';
    }
  }
}

/**
 * Builds the `@font-face` CSS lines for the given fonts, in list
 * order, one rule per file so every weight resolves by name.
 *
 * @param fonts - Fonts the page embeds.
 * @returns The CSS text (empty when no fonts), each line ending in a newline.
 */
export function fontFaceCss(fonts: readonly LayerFont[]): string {
  return fonts
    .map(
      (font) =>
        `  @font-face { font-family: "${escapeCssString(font.family)}"; src: url("fonts/${escapeCssString(font.fileName)}") format("${fontFormatOf(font.fileName)}"); font-weight: ${String(font.weight)}; }\n`,
    )
    .join('');
}

/**
 * Derives the family and weight of one font file from its stem:
 * `Vazirmatn-ExtraBold.ttf` is family `Vazirmatn` at weight 800.
 * A stem whose last dash segment is no known weight word keeps the
 * whole stem as its family at weight 400.
 *
 * @param fileName - Font file name.
 * @returns The family and CSS weight.
 */
function fontFamilyAndWeightOf(fileName: string): { family: string; weight: number } {
  const stem = fileName.slice(0, fileName.lastIndexOf('.'));
  const lastDash = stem.lastIndexOf('-');
  if (lastDash > 0) {
    const suffix = stem.slice(lastDash + 1).toLowerCase();
    const weight = FONT_WEIGHT_BY_SUFFIX[suffix];
    if (weight !== undefined) {
      return { family: stem.slice(0, lastDash), weight };
    }
  }
  return { family: stem, weight: 400 };
}

/**
 * Lists the embeddable font files of one fonts folder (`assets/fonts`
 * in a workspace), sorted by file name, with the family and weight
 * each file name declares. Non-font files are ignored.
 *
 * @param fontsDir - Absolute folder holding font files.
 * @returns The fonts, sorted by file name.
 * @throws {CutwrightError} `CR-E8002` when the folder is missing or not a folder.
 */
export function discoverLayerFonts(fontsDir: string): LayerFont[] {
  let stats: ReturnType<typeof statSync>;
  try {
    stats = statSync(fontsDir);
  } catch {
    throw new CutwrightError(
      generatorFinding(
        PATH_NOT_FOUND_CODE,
        `Fonts folder ${fontsDir} was not found.`,
        'Point the generator at the workspace assets/fonts folder (cutwright doctor names the pinned font location), or omit the fonts folder.',
        { path: fontsDir },
      ),
    );
  }
  if (!stats.isDirectory()) {
    throw new CutwrightError(
      generatorFinding(
        PATH_NOT_FOUND_CODE,
        `Fonts path ${fontsDir} is not a folder.`,
        'Point the generator at a folder holding font files, such as the workspace assets/fonts folder.',
        { path: fontsDir },
      ),
    );
  }
  let entries: string[];
  try {
    // Fonts are copied flat by file name, so only the folder's own
    // files count: a font inside a subfolder would be listed by its
    // bare name and then fail to copy from the top of the folder.
    entries = listFolderFiles(fontsDir, { recursive: false }).map((filePath) => basename(filePath));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CutwrightError(
      generatorFinding(
        FILE_IO_CODE,
        `Fonts folder ${fontsDir} could not be read: ${detail}`,
        'Check that the fonts folder exists and is readable, then run the command again.',
        { path: fontsDir },
      ),
      { cause: error },
    );
  }
  return entries
    .filter((entry) => FONT_FILE_EXTENSIONS.has(entry.slice(entry.lastIndexOf('.')).toLowerCase()))
    .sort()
    .map((fileName) => ({ ...fontFamilyAndWeightOf(fileName), fileName }));
}

/**
 * Resolves one block's composition inside its block folder: the
 * manifest path segments, the staged source path from the page
 * root, and the composition id the host mount must carry. The
 * segments are POSIX-style so the staged path is identical on
 * every platform; `..` segments and escapes are refused, mirroring
 * the manifest lint rule. Block cues and component effects share
 * this resolver, so both mount through one containment rule.
 *
 * @param blockName - Block manifest name being mounted.
 * @param cueIndex - Cue position for messages.
 * @param source - Block source from discovery.
 * @returns The composition segments, source path, file, id, and text.
 * @throws {CutwrightError} `CR-E1104` for an unusable block name or an escaping composition; `CR-E8002` when the composition file is missing.
 */
