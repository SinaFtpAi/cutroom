import type { ScriptMessageKey } from './messages.js';

/**
 * Persian rules checked as you type in the script editor
 * (constitution C8, task P10.05): the same two error rules
 * `lintPersianText` in `@cutwright/text` applies to caption text, run
 * here on every keystroke so a line is never saved with a thousands
 * separator inside a Persian number or an em dash or en dash in it.
 *
 * The app may import only `@cutwright/schema` among Cutwright packages
 * (`plan/architecture.md` section 2), so the rule scans mirror the
 * text package instead of importing it; the finding codes are the
 * registered CR-E5201 and CR-E5202 and the catalogue messages in
 * `./messages.js` carry their hints in English and Persian. The
 * Latin-run highlight warning (CR-W5203) has no editor case: the
 * editor writes plain line text with no highlight spans.
 */

/**
 * Finding code for a thousands separator inside a Persian number
 * (registered in `@cutwright/core`).
 */
export const PERSIAN_THOUSANDS_SEPARATOR_CODE = 'CR-E5201' as const;

/**
 * Finding code for an em dash or en dash in user-visible text
 * (registered in `@cutwright/core`).
 */
export const PERSIAN_DASH_CODE = 'CR-E5202' as const;

/**
 * One live Persian issue in a script line being typed.
 */
export interface ScriptTextIssue {
  /** The registered finding code of the broken rule. */
  code: typeof PERSIAN_THOUSANDS_SEPARATOR_CODE | typeof PERSIAN_DASH_CODE;
  /** Which rule broke, for picking the localised message and hint. */
  kind: 'thousandsSeparator' | 'emEnDash';
  /** UTF-16 offset of the offending character in the line text. */
  start: number;
  /** UTF-16 offset just past the offending character. */
  end: number;
  /** The offending number (thousands rule) or dash character. */
  match: string;
}

/** Persian thousands separator (U+066C). */
const PERSIAN_THOUSANDS_SEPARATOR = '\u066C';
/** Em dash (U+2014), banned from user-visible text by constitution C8. */
const EM_DASH = '\u2014';
/** En dash (U+2013), banned from user-visible text by constitution C8. */
const EN_DASH = '\u2013';

/**
 * Whether a digit belongs to any supported digit system.
 *
 * @param char - One code point.
 * @returns True when the character is a Latin, Persian or Arabic-Indic digit.
 */
function isDigitChar(char: string): boolean {
  const codePoint = char.codePointAt(0) ?? -1;
  return (
    (codePoint >= 0x30 && codePoint <= 0x39) ||
    (codePoint >= 0x660 && codePoint <= 0x669) ||
    (codePoint >= 0x6f0 && codePoint <= 0x6f9)
  );
}

/**
 * Whether a digit belongs to a Persian-side system (Persian digits
 * or Arabic-Indic digits), which is what makes a number Persian.
 *
 * @param char - One code point.
 * @returns True for Persian and Arabic-Indic digits.
 */
function isPersianSideDigit(char: string): boolean {
  const codePoint = char.codePointAt(0) ?? -1;
  return (codePoint >= 0x660 && codePoint <= 0x669) || (codePoint >= 0x6f0 && codePoint <= 0x6f9);
}

/**
 * Finds thousands separators inside Persian numbers: a maximal digit
 * sequence with a Latin comma or U+066C between digits, where at
 * least one digit is Persian-side. Pure Latin numbers such as
 * `1,400` are not Persian numbers and stay unflagged, as do decimals.
 *
 * @param text - The line text being typed.
 * @returns One issue per offending number, at its first separator.
 */
function thousandsSeparatorIssues(text: string): ScriptTextIssue[] {
  const chars = Array.from(text);
  const offsets: number[] = [];
  let offsetTotal = 0;
  for (const char of chars) {
    offsets.push(offsetTotal);
    offsetTotal += char.length;
  }

  const issues: ScriptTextIssue[] = [];
  let index = 0;
  while (index < chars.length) {
    const first = chars[index];
    if (first === undefined || !isDigitChar(first)) {
      index += 1;
      continue;
    }
    const numberStartIndex = index;
    let hasPersianDigit = isPersianSideDigit(first);
    let separatorIndex = -1;
    let numberEnd = (offsets[numberStartIndex] ?? 0) + first.length;
    index += 1;
    while (index < chars.length) {
      const char = chars[index];
      if (char === undefined) {
        break;
      }
      if (isDigitChar(char)) {
        hasPersianDigit = hasPersianDigit || isPersianSideDigit(char);
        numberEnd = (offsets[index] ?? numberEnd) + char.length;
        index += 1;
        continue;
      }
      const following = chars[index + 1];
      const isSeparator = char === ',' || char === PERSIAN_THOUSANDS_SEPARATOR;
      if (isSeparator && following !== undefined && isDigitChar(following)) {
        if (separatorIndex < 0) {
          separatorIndex = index;
        }
        index += 1;
        continue;
      }
      break;
    }
    const numberStart = offsets[numberStartIndex] ?? 0;
    if (separatorIndex >= 0 && hasPersianDigit) {
      const separatorOffset = offsets[separatorIndex] ?? 0;
      issues.push({
        code: PERSIAN_THOUSANDS_SEPARATOR_CODE,
        kind: 'thousandsSeparator',
        start: separatorOffset,
        end: separatorOffset + 1,
        match: text.slice(numberStart, numberEnd),
      });
    }
  }
  return issues;
}

/**
 * Finds every em dash and en dash in the text. Hyphens and minus
 * signs are ordinary punctuation and are not flagged.
 *
 * @param text - The line text being typed.
 * @returns One issue per dash, in text order.
 */
function dashIssues(text: string): ScriptTextIssue[] {
  const issues: ScriptTextIssue[] = [];
  for (let offset = 0; offset < text.length; offset += 1) {
    const char = text[offset];
    if (char !== EM_DASH && char !== EN_DASH) {
      continue;
    }
    issues.push({
      code: PERSIAN_DASH_CODE,
      kind: 'emEnDash',
      start: offset,
      end: offset + 1,
      match: char,
    });
  }
  return issues;
}

/**
 * Checks one script line as it is typed and returns its Persian
 * issues in rule order: thousands separators first, then dashes,
 * each in text order within its rule (the order `lintPersianText`
 * reports them in).
 *
 * @param text - The line text as typed.
 * @param options - Rule switches; `banDashes` mirrors the preset key
 *   `text.ban_dashes` (task P14.08) and defaults to true, so callers
 *   without a resolved preset keep the strict constitution C8 default.
 * @returns The live issues for the line.
 */
export function scriptTextIssues(
  text: string,
  options: { banDashes?: boolean } = {},
): ScriptTextIssue[] {
  return [
    ...thousandsSeparatorIssues(text),
    ...(options.banDashes === false ? [] : dashIssues(text)),
  ];
}

/**
 * The catalogue message and hint keys for one live issue kind.
 *
 * @param issue - The issue to localise.
 * @returns The message and hint keys in the script catalogue.
 */
export function scriptIssueMessageKeys(issue: ScriptTextIssue): {
  message: ScriptMessageKey;
  hint: ScriptMessageKey;
} {
  return issue.kind === 'thousandsSeparator'
    ? { message: 'script.persian.thousands.message', hint: 'script.persian.thousands.hint' }
    : { message: 'script.persian.dash.message', hint: 'script.persian.dash.hint' };
}
