/**
 * Stable name of the `@cutroom/text` package.
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutroom/text' as const;

export { normalizePersianText, ZWNJ } from './normalize.js';
export { convertDigits } from './digits.js';
export type { DigitStyle } from './digits.js';
export { bidiRuns } from './bidi.js';
export type { BidiDirection, BidiRun, HighlightSpan } from './bidi.js';
export {
  EM_EN_DASH_CODE,
  LATIN_RUN_SPLIT_CODE,
  THOUSANDS_SEPARATOR_CODE,
  lintPersianText,
  persianFinding,
} from './rules.js';
export type { LintPersianTextOptions, PersianFindingCode } from './rules.js';
