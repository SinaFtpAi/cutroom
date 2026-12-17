import { invalidFilterArgumentError } from './errors.js';

/**
 * Characters that end or split a filtergraph option when they appear
 * unquoted: the option separator, the chain and filter separators, the
 * pad brackets, the key separator and the quoting apostrophe itself.
 */
const FILTERGRAPH_SPECIALS: ReadonlySet<string> = new Set([
  '\\',
  "'",
  ':',
  ';',
  ',',
  '[',
  ']',
  '=',
]);

/**
 * Tests whether a value contains a character ffmpeg filtergraph parsing
 * cannot carry inside an argument at all (C0 and DEL control characters,
 * which include line breaks).
 *
 * @param value - Value to test.
 * @returns True when the value holds a control character.
 */
function hasControlCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Escapes one filter argument value (a path, an expression or text) into
 * the form ffmpeg's filtergraph parser reads back as the original value.
 * The result is meant to sit after `name=` in a filter string that is
 * passed as a single argv element, with no shell in between.
 *
 * Rules, each verified against ffmpeg 8 by rendering ASS captions from
 * hostile paths in the end-to-end tests:
 *
 * - A value with no special characters stays bare (`bt709`, `N/(30*TB)`).
 * - A value with spaces, `: ; , [ ] =` or a backslash is wrapped in
 *   single quotes, with each literal backslash doubled. Quoted sections
 *   protect every other special character.
 * - A value with an apostrophe cannot use quotes, because ffmpeg ends a
 *   quoted section at the next apostrophe whatever precedes it. Those
 *   values use the unquoted backslash form instead, with the apostrophe
 *   itself written as three backslashes plus the apostrophe (the parser
 *   consumes one escaping level). This form cannot represent a colon or
 *   a literal backslash, so values holding an apostrophe together with
 *   either are rejected instead of being silently mangled.
 * - Control characters (including newlines) are always rejected.
 *
 * @param value - Raw argument value.
 * @param label - Argument name for error messages, for example
 *   `subtitle path`.
 * @returns The escaped argument text.
 * @throws {CutwrightError} `CR-E3003` when the value is not a string, holds
 *   a control character, or holds an apostrophe together with a colon or
 *   a backslash.
 */
export function escapeFilterValue(value: string, label = 'filter value'): string {
  if (typeof value !== 'string') {
    throw invalidFilterArgumentError(
      `${label} must be text; got ${String(value)}.`,
      `Pass ${label} as a string.`,
    );
  }
  if (hasControlCharacter(value)) {
    throw invalidFilterArgumentError(
      `${label} must not contain line breaks or control characters.`,
      `Remove line breaks and control characters from ${label}.`,
    );
  }
  if (value === '') {
    return "''";
  }
  if (value.includes("'")) {
    if (value.includes(':') || value.includes('\\')) {
      throw invalidFilterArgumentError(
        `${label} ${JSON.stringify(value)} contains an apostrophe together with a colon or backslash, which ffmpeg filtergraphs cannot represent.`,
        `Move or rename the file so ${label} has no apostrophe, colon or backslash; on Windows use forward slashes in a relative path.`,
      );
    }
    let escaped = '';
    for (const char of value) {
      if (char === "'") {
        escaped += '\\'.repeat(3) + "'";
      } else if (FILTERGRAPH_SPECIALS.has(char) || char === ' ') {
        escaped += '\\' + char;
      } else {
        escaped += char;
      }
    }
    return escaped;
  }
  let needsQuoting = false;
  for (const char of value) {
    if (FILTERGRAPH_SPECIALS.has(char) || char === ' ') {
      needsQuoting = true;
      break;
    }
  }
  if (!needsQuoting) {
    return value;
  }
  return `'${value.replace(/\\/g, '\\\\')}'`;
}

/**
 * Escapes a file system path for use as a filter argument, for example a
 * subtitle file or a LUT file. Paths are one-label values in errors so a
 * caller sees which file ffmpeg would be unable to open.
 *
 * @param path - Raw file system path.
 * @returns The escaped argument text.
 * @throws {CutwrightError} `CR-E3003` for the same unrepresentable values
 *   as {@link escapeFilterValue}.
 */
export function escapeFilterPath(path: string): string {
  return escapeFilterValue(path, 'path');
}
