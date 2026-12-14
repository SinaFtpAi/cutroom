import { FINDINGS, finding } from '@cutroom/core';

import type { Finding, Location } from '@cutroom/core';

import type { HighlightSpan } from './bidi.js';
import { bidiRuns, clampHighlightSpans } from './bidi.js';

/**
 * Persian lint rules for user-visible text (constitution C4 and C8).
 *
 * `lintPersianText` reports three problems, in this order: a thousands
 * separator inside a Persian number (`CR-E5201`), an em dash or en dash
 * anywhere in the text (`CR-E5202`), and a highlight that covers only
 * part of a Latin run (`CR-W5203`). The third rule warns instead of
 * failing because `bidiRuns` handles such highlights correctly as spans
 * inside one run; the warning tells caption block authors not to emit a
 * separate element per highlight, which is the split that reorders text.
 *
 * Finding codes CR-E5201, CR-E5202 and CR-W5203 are registered in the
 * core registry at the P3 gate. Until then {@link persianFinding} falls
 * back to the local defaults below, which carry the proposed registry
 * titles and hints verbatim.
 */

/**
 * Finding code for a thousands separator inside a Persian number.
 */
export const THOUSANDS_SEPARATOR_CODE = 'CR-E5201' as const;
/**
 * Finding code for an em dash or en dash in user-visible text.
 */
export const EM_EN_DASH_CODE = 'CR-E5202' as const;
/**
 * Finding code for a highlight that would split a Latin run.
 */
export const LATIN_RUN_SPLIT_CODE = 'CR-W5203' as const;
/**
 * Finding code for a caption override whose word counts do not add up to
 * its segment word count (task P3.04). Registered by Root at the P3 gate;
 * until then {@link captionFinding} falls back to the local default below.
 */
export const CAPTION_OVERRIDE_CODE = 'CR-E5301' as const;

/**
 * A finding code this package raises. Restricting the helper to these
 * codes keeps the fallback table exhaustive.
 */
export type PersianFindingCode =
  typeof THOUSANDS_SEPARATOR_CODE | typeof EM_EN_DASH_CODE | typeof LATIN_RUN_SPLIT_CODE;

/** Local registry defaults used while a code is not yet in the core registry. */
const FALLBACK_ENTRIES: Record<
  PersianFindingCode,
  { severity: Finding['severity']; title: string; hint: string }
> = {
  [THOUSANDS_SEPARATOR_CODE]: {
    severity: 'error',
    title: 'Thousands separator in a Persian number',
    hint: 'Remove the thousands separator from the number; Persian numbers are written without one, for example ۱۴۰۰.',
  },
  [EM_EN_DASH_CODE]: {
    severity: 'error',
    title: 'Em dash or en dash in text',
    hint: 'Replace the em dash or en dash with a hyphen or reword the sentence.',
  },
  [LATIN_RUN_SPLIT_CODE]: {
    severity: 'warning',
    title: 'Highlight splits a Latin run',
    hint: 'Keep the whole Latin run together and put the highlight on a span inside it.',
  },
};

/** Local registry default for CR-E5301 while it waits for the P3 gate. */
const CAPTION_OVERRIDE_FALLBACK: {
  severity: Finding['severity'];
  title: string;
  hint: string;
} = {
  severity: 'error',
  title: 'Caption override word count mismatch',
  hint: 'Make the override word counts add up to the segment word count, and keep every highlighted phrase inside its group text.',
};

/**
 * Builds a finding from a local fallback entry, or from the core
 * registry once the code is registered there. This is the one place the
 * fallback pattern lives, so Persian and caption codes behave alike:
 * the registry (or the fallback) supplies defaults and per-occurrence
 * overrides win over both.
 *
 * @param code - Finding code to build.
 * @param fallback - Local defaults used while the code is unregistered.
 * @param overrides - Per-occurrence severity, message, hint, location,
 *   docs link and data.
 * @returns The finding for this occurrence.
 */
function findingWithFallback(
  code: string,
  fallback: { severity: Finding['severity']; title: string; hint: string },
  overrides: Partial<Omit<Finding, 'code'>>,
): Finding {
  if (FINDINGS[code] !== undefined) {
    return finding(code, overrides);
  }
  return {
    code,
    severity: overrides.severity ?? fallback.severity,
    message: overrides.message ?? fallback.title,
    hint: overrides.hint ?? fallback.hint,
    ...(overrides.location !== undefined ? { location: overrides.location } : {}),
    docs: overrides.docs ?? `docs/findings/${code}.md`,
    ...(overrides.data !== undefined ? { data: overrides.data } : {}),
  };
}

/**
 * Builds a finding for a Persian text code. When the code is registered
 * in `@cutroom/core` the registry entry supplies the defaults, exactly
 * like `finding()`; until Root registers these codes at the P3 gate the
 * local fallback entry supplies them instead, with the same docs page
 * convention. Per-occurrence overrides (message, location, data) win
 * over both.
 *
 * @param code - One of the P3.03 Persian finding codes.
 * @param overrides - Per-occurrence severity, message, hint, location,
 *   docs link and data.
 * @returns The finding for this occurrence.
 */
export function persianFinding(
  code: PersianFindingCode,
  overrides: Partial<Omit<Finding, 'code'>> = {},
): Finding {
  return findingWithFallback(code, FALLBACK_ENTRIES[code], overrides);
}

/**
 * Builds a finding for the caption override code CR-E5301, with the same
 * registry-then-fallback behaviour as {@link persianFinding}. Root
 * registers CR-E5301 at the P3 gate, after which the registry entry
 * supplies the defaults here too.
 *
 * @param code - The caption override finding code.
 * @param overrides - Per-occurrence severity, message, hint, location,
 *   docs link and data.
 * @returns The finding for this occurrence.
 */
export function captionFinding(
  code: typeof CAPTION_OVERRIDE_CODE,
  overrides: Partial<Omit<Finding, 'code'>> = {},
): Finding {
  return findingWithFallback(code, CAPTION_OVERRIDE_FALLBACK, overrides);
}

/**
 * Options for {@link lintPersianText}.
 */
export interface LintPersianTextOptions {
  /** Highlight spans in the text, for the Latin run split rule. */
  highlights?: readonly HighlightSpan[];
  /**
   * Whether em and en dashes are findings (constitution C8). Defaults to
   * true so every existing caller keeps the rule; a caller passes the
   * resolved preset's `textBanDashes`, which is off when the preset
   * disables the ban or is not Persian (task P14.08).
   */
  banDashes?: boolean;
  /**
   * Location of the text in its file. Its `line`, when set, is the line
   * the text starts on; findings advance it across newlines in the text
   * and always carry a 1-based column within their line, counted in
   * UTF-16 code units like every other offset in this package.
   */
  location?: Location;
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
 * Whether a digit belongs to the Persian side systems (Persian digits or
 * Arabic-Indic digits), which is what makes a number a Persian number.
 *
 * @param char - One code point.
 * @returns True for Persian and Arabic-Indic digits.
 */
function isPersianSideDigit(char: string): boolean {
  const codePoint = char.codePointAt(0) ?? -1;
  return (codePoint >= 0x660 && codePoint <= 0x669) || (codePoint >= 0x6f0 && codePoint <= 0x6f9);
}

/**
 * Computes the finding location for an offset in the linted text.
 *
 * @param base - Caller location of the text, when given.
 * @param text - The linted text.
 * @param offset - String offset of the problem in the text.
 * @returns The base location advanced to the offset, or undefined without a base.
 */
function locationAt(
  base: Location | undefined,
  text: string,
  offset: number,
): Location | undefined {
  if (base === undefined) {
    return undefined;
  }
  const before = text.slice(0, offset);
  const completedLines = before.split('\n').length - 1;
  const lineStart = before.lastIndexOf('\n');
  const column = offset - lineStart;
  return {
    ...base,
    ...(base.line === undefined ? {} : { line: base.line + completedLines }),
    column,
  };
}

/**
 * Builds one finding with its location and match data attached.
 *
 * @param code - Persian finding code.
 * @param message - Per-occurrence message naming the problem.
 * @param baseLocation - Caller location of the whole text.
 * @param text - The linted text.
 * @param offset - String offset of the problem.
 * @param match - The offending text.
 * @param data - Extra structured data for the finding.
 * @returns The finished finding.
 */
function occurrenceFinding(
  code: PersianFindingCode,
  message: string,
  baseLocation: Location | undefined,
  text: string,
  offset: number,
  match: string,
  data: Record<string, unknown>,
): Finding {
  const location = locationAt(baseLocation, text, offset);
  return persianFinding(code, {
    message,
    ...(location === undefined ? {} : { location }),
    data: { match, start: offset, end: offset + match.length, ...data },
  });
}

/**
 * Finds thousands separators inside Persian numbers: a maximal digit
 * sequence with a Latin comma or U+066C between digits, where at least
 * one digit is Persian or Arabic-Indic. Pure Latin numbers such as
 * `1,400` are not Persian numbers and stay unflagged, as do decimals.
 *
 * @param text - The linted text.
 * @param baseLocation - Caller location of the text.
 * @returns One finding per offending number.
 */
function thousandsSeparatorFindings(text: string, baseLocation: Location | undefined): Finding[] {
  const chars = Array.from(text);
  const offsets: number[] = [];
  let offsetTotal = 0;
  for (const char of chars) {
    offsets.push(offsetTotal);
    offsetTotal += char.length;
  }

  const findings: Finding[] = [];
  let index = 0;
  while (index < chars.length) {
    const first = chars[index];
    if (first === undefined || !isDigitChar(first)) {
      index += 1;
      continue;
    }
    const numberStartIndex = index;
    let hasPersianDigit = isPersianSideDigit(first);
    let separatorOffset = -1;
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
        if (separatorOffset < 0) {
          separatorOffset = offsets[index] ?? 0;
        }
        index += 1;
        continue;
      }
      break;
    }
    const numberStart = offsets[numberStartIndex] ?? 0;
    if (separatorOffset >= 0 && hasPersianDigit) {
      const match = text.slice(numberStart, numberEnd);
      findings.push(
        occurrenceFinding(
          THOUSANDS_SEPARATOR_CODE,
          `Thousands separator in the Persian number "${match}".`,
          baseLocation,
          text,
          separatorOffset,
          match,
          { numberStart, numberEnd },
        ),
      );
    }
  }
  return findings;
}

/**
 * Finds every em dash and en dash in the text. Hyphens and minus signs
 * are ordinary punctuation and are not flagged.
 *
 * @param text - The linted text.
 * @param baseLocation - Caller location of the text.
 * @returns One finding per dash, in text order.
 */
function dashFindings(text: string, baseLocation: Location | undefined): Finding[] {
  const findings: Finding[] = [];
  for (let offset = 0; offset < text.length; offset += 1) {
    const char = text[offset];
    if (char !== EM_DASH && char !== EN_DASH) {
      continue;
    }
    const name = char === EM_DASH ? 'Em dash' : 'En dash';
    findings.push(
      occurrenceFinding(
        EM_EN_DASH_CODE,
        `${name} in user-visible text.`,
        baseLocation,
        text,
        offset,
        char,
        {},
      ),
    );
  }
  return findings;
}

/**
 * Warns about highlights that cover only part of a Latin run, which is
 * the shape that split runs into separate elements in Studio and let an
 * RTL line reorder them. A highlight covering a whole run, including one
 * extending past it, is fine and stays silent.
 *
 * @param text - The linted text.
 * @param highlights - Highlight spans as supplied by the caller.
 * @param baseLocation - Caller location of the text.
 * @returns One warning per partial highlight and run.
 */
function latinRunSplitFindings(
  text: string,
  highlights: readonly HighlightSpan[],
  baseLocation: Location | undefined,
): Finding[] {
  const clamped = clampHighlightSpans(text.length, highlights);
  if (clamped.length === 0) {
    return [];
  }
  const runs = bidiRuns(text, clamped).filter((run) => run.dir === 'ltr');
  const findings: Finding[] = [];
  for (const highlight of clamped) {
    for (const run of runs) {
      const overlaps = highlight.start < run.end && highlight.end > run.start;
      const coversWholeRun = highlight.start <= run.start && highlight.end >= run.end;
      if (!overlaps || coversWholeRun) {
        continue;
      }
      const pieceStart = Math.max(highlight.start, run.start);
      findings.push(
        occurrenceFinding(
          LATIN_RUN_SPLIT_CODE,
          `Highlight splits the Latin run "${run.text}".`,
          baseLocation,
          text,
          pieceStart,
          run.text,
          {
            runStart: run.start,
            runEnd: run.end,
            ...(highlight.tone === undefined ? {} : { tone: highlight.tone }),
          },
        ),
      );
    }
  }
  return findings;
}

/**
 * Lints user-visible Persian text with the three P3.03 rules, in order:
 * thousands separators in Persian numbers, em and en dashes, and
 * highlights splitting a Latin run.
 *
 * @param text - User-visible text to check, such as a caption line.
 * @param options - Highlight spans in the text and its file location.
 * @returns Findings in rule order, each in text order within its rule.
 */
export function lintPersianText(text: string, options: LintPersianTextOptions = {}): Finding[] {
  const location = options.location;
  return [
    ...thousandsSeparatorFindings(text, location),
    ...(options.banDashes === false ? [] : dashFindings(text, location)),
    ...latinRunSplitFindings(text, options.highlights ?? [], location),
  ];
}
