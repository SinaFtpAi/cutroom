import { readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { CutwrightError, finding } from '@cutwright/core';

import { FONT_FILE_PATTERN, encodeFinalFailure } from './encode-final-args.js';

/**
 * Reads the font families an ASS script requires: the `Fontname` of
 * every Style row (at the column the section's `Format:` line
 * declares) plus any `\fn` override in dialogue text, deduplicated
 * in first-use order. Pure text handling; the script is the
 * captions step's own output, so a malformed script simply yields
 * fewer families and the burn's own parse reports the rest.
 *
 * @param assText - Whole ASS script text.
 * @returns Required font family names in first-use order.
 */
export function assFontFamilies(assText: string): string[] {
  const families: string[] = [];
  const addFamily = (family: string): void => {
    const trimmed = family.trim();
    if (
      trimmed !== '' &&
      !families.some((existing) => existing.toLowerCase() === trimmed.toLowerCase())
    ) {
      families.push(trimmed);
    }
  };
  let fontnameIndex = -1;
  for (const line of assText.split(/\r?\n/)) {
    const trimmedLine = line.trim();
    if (/^format:/i.test(trimmedLine)) {
      const fields = trimmedLine
        .slice(trimmedLine.indexOf(':') + 1)
        .split(',')
        .map((field) => field.trim().toLowerCase());
      const fieldIndex = fields.indexOf('fontname');
      if (fieldIndex >= 0) {
        fontnameIndex = fieldIndex;
      }
    } else if (/^style:/i.test(trimmedLine) && fontnameIndex >= 0) {
      const values = trimmedLine.slice(trimmedLine.indexOf(':') + 1).split(',');
      const fontname = values[fontnameIndex];
      if (fontname !== undefined) {
        addFamily(fontname);
      }
    }
    for (const match of trimmedLine.matchAll(/\\fn([^\\}]+)/g)) {
      addFamily(match[1] ?? '');
    }
  }
  return families;
}

/**
 * Reads the family names (name IDs 1 and 16) from one sfnt font's
 * `name` table: the families libass/fontconfig resolve the face by.
 * Handles TTF/OTF and the first face of a TTC; anything else (or a
 * truncated table) yields no families, and the caller falls back to
 * the file name.
 *
 * @param fontBytes - Whole font file bytes.
 * @returns Family names found in the name table.
 */
export function familiesFromNameTable(fontBytes: Uint8Array): string[] {
  const bytes = Buffer.from(fontBytes.buffer, fontBytes.byteOffset, fontBytes.byteLength);
  if (bytes.length < 12) {
    return [];
  }
  let offset = 0;
  if (bytes.toString('latin1', 0, 4) === 'ttcf') {
    if (bytes.length < 16) {
      return [];
    }
    offset = bytes.readUInt32BE(12);
  }
  if (offset + 12 > bytes.length) {
    return [];
  }
  const version = bytes.readUInt32BE(offset);
  const knownVersions = [0x0001_0000, 0x4f54_544f, 0x7472_7565, 0x7479_7031];
  if (!knownVersions.includes(version)) {
    return [];
  }
  const numTables = bytes.readUInt16BE(offset + 4);
  let nameTableOffset = -1;
  for (let tableIndex = 0; tableIndex < numTables; tableIndex += 1) {
    const recordOffset = offset + 12 + tableIndex * 16;
    if (recordOffset + 16 > bytes.length) {
      return [];
    }
    if (bytes.toString('latin1', recordOffset, recordOffset + 4) === 'name') {
      nameTableOffset = bytes.readUInt32BE(recordOffset + 8);
      break;
    }
  }
  if (nameTableOffset < 0 || nameTableOffset + 6 > bytes.length) {
    return [];
  }
  const recordCount = bytes.readUInt16BE(nameTableOffset + 2);
  const stringStorageOffset = nameTableOffset + bytes.readUInt16BE(nameTableOffset + 4);
  const families: string[] = [];
  for (let recordIndex = 0; recordIndex < recordCount; recordIndex += 1) {
    const recordOffset = nameTableOffset + 6 + recordIndex * 12;
    if (recordOffset + 12 > bytes.length) {
      break;
    }
    const platformId = bytes.readUInt16BE(recordOffset);
    const nameId = bytes.readUInt16BE(recordOffset + 6);
    if (nameId !== 1 && nameId !== 16) {
      continue;
    }
    const length = bytes.readUInt16BE(recordOffset + 8);
    const start = stringStorageOffset + bytes.readUInt16BE(recordOffset + 10);
    const end = start + length;
    if (end > bytes.length) {
      continue;
    }
    let decoded: string;
    if (platformId === 3) {
      // Windows strings are UTF-16BE; swap a copy to LE to decode.
      decoded =
        length % 2 === 0
          ? Buffer.from(bytes.subarray(start, end)).swap16().toString('utf16le')
          : '';
    } else if (platformId === 1) {
      decoded = bytes.toString('latin1', start, end);
    } else {
      continue;
    }
    const family = decoded.trim();
    if (family !== '' && !families.includes(family)) {
      families.push(family);
    }
  }
  return families;
}

/**
 * The family names one font file provides evidence for: its `name`
 * table families when parseable, else the family stem of the shipped
 * file name (`Vazirmatn-ExtraBold.ttf` provides `Vazirmatn`).
 *
 * @param fontBytes - Whole font file bytes (may be empty/unparseable).
 * @param fileName - Font file name the bytes came from.
 * @returns Family names the file can satisfy.
 */
export function fontFileFamilies(fontBytes: Uint8Array, fileName: string): string[] {
  const fromTable = familiesFromNameTable(fontBytes);
  if (fromTable.length > 0) {
    return fromTable;
  }
  const stem = basename(fileName).replace(/\.[^.]*$/, '');
  const dashIndex = stem.indexOf('-');
  const family = (dashIndex > 0 ? stem.slice(0, dashIndex) : stem).trim();
  return family === '' ? [] : [family];
}

/**
 * Normalizes a font family for matching: case, spacing and weight
 * suffixes never change the family a burn resolves (`Vazirmatn Bold`
 * and `Vazirmatn` are one family at two weights).
 *
 * @param family - Family name from an ASS style or a font file.
 * @returns The normalized family key.
 */
export function normalizeFontFamily(family: string): string {
  const squashed = family.toLowerCase().replace(/[^a-z0-9]/g, '');
  const styleSuffixes = [
    'extrabold',
    'semibold',
    'bold',
    'italic',
    'oblique',
    'medium',
    'regular',
    'light',
    'black',
    'book',
  ];
  for (const suffix of styleSuffixes) {
    if (squashed.length > suffix.length + 2 && squashed.endsWith(suffix)) {
      return squashed.slice(0, -suffix.length);
    }
  }
  return squashed;
}

/**
 * Verifies that every font family the ASS script requires exists in
 * the fonts directory (finding 9), returning the resolved font file
 * paths (one per satisfied requirement pass). A missing or empty
 * folder, an unreadable script, or a missing family refuses instead
 * of burning with a substituted system font (C3 determinism, C8
 * Persian glyph coverage). A script declaring no families keeps the
 * older any-font rule.
 *
 * @param assPath - ASS script path from the captionsAss input.
 * @param fontsDir - Folder the burn resolves caption fonts from.
 * @returns Resolved font file paths satisfying the script.
 * @throws {CutwrightError} CR-E3003 for an empty folder or a missing
 *   family; CR-E4303 when the script cannot be read.
 */
export async function resolveAssFontFiles(assPath: string, fontsDir: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(fontsDir);
  } catch {
    entries = [];
  }
  const fontEntries = entries.filter((entry) => FONT_FILE_PATTERN.test(entry)).sort();
  if (fontEntries.length === 0) {
    throw encodeFinalFailure(
      'CR-E3003',
      `Caption burn-in fonts directory holds no font files: ${fontsDir}.`,
      'Run bash setup.sh in the Cutwright checkout to fetch the pinned caption fonts into assets/fonts, or pass a fontsDir holding font files.',
      { field: 'fontsDir', fontsDir, reason: 'fonts-dir-empty' },
    );
  }
  let assText: string;
  try {
    assText = await readFile(assPath, 'utf8');
  } catch (error) {
    throw new CutwrightError(
      finding('CR-E4303', {
        message: `Could not read the ASS caption script: ${assPath}.`,
        hint: 'Check that the captionsAss asset exists and is readable, then run again.',
        location: { file: assPath },
        data: { path: assPath, reason: 'ass-unreadable' },
      }),
      { cause: error },
    );
  }
  const requiredFamilies = assFontFamilies(assText);
  const resolvedPaths = fontEntries.map((entry) => join(fontsDir, entry));
  if (requiredFamilies.length === 0) {
    return resolvedPaths;
  }
  const familiesByPath = new Map<string, string[]>();
  const available = new Set<string>();
  for (const entry of fontEntries) {
    const fontPath = join(fontsDir, entry);
    const fontBytes = await readFile(fontPath).catch(() => new Uint8Array(0));
    const families = fontFileFamilies(fontBytes, entry);
    familiesByPath.set(fontPath, families);
    for (const family of families) {
      available.add(normalizeFontFamily(family));
    }
  }
  const missingFamilies = requiredFamilies.filter(
    (family) => !available.has(normalizeFontFamily(family)),
  );
  if (missingFamilies.length > 0) {
    throw encodeFinalFailure(
      'CR-E3003',
      `Caption burn-in fonts directory ${fontsDir} has no font for required family ${missingFamilies.join(', ')} (required: ${requiredFamilies.join(', ')}).`,
      'Run bash setup.sh in the Cutwright checkout to fetch the pinned caption fonts into assets/fonts, or pass a fontsDir holding the ASS script font family.',
      {
        field: 'fontsDir',
        fontsDir,
        requiredFamilies,
        missingFamilies,
        reason: 'font-family-missing',
      },
    );
  }
  const requiredKeys = new Set(requiredFamilies.map(normalizeFontFamily));
  return resolvedPaths.filter((fontPath) =>
    (familiesByPath.get(fontPath) ?? []).some((family) =>
      requiredKeys.has(normalizeFontFamily(family)),
    ),
  );
}
