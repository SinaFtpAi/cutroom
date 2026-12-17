/**
 * Stable name of the `@cutwright/text` package.
 *
 * Exported so workspace wiring and smoke tests can verify this package loaded.
 */
export const packageName = '@cutwright/text' as const;

export { normalizePersianText, ZWNJ } from './normalize.js';
export { convertDigits } from './digits.js';
export type { DigitStyle } from './digits.js';
export { bidiRuns } from './bidi.js';
export type { BidiDirection, BidiRun, HighlightSpan } from './bidi.js';
export { bidiRunsToHtml, captionLineToHtml, captionLinesToHtml } from './dom.js';
export type { CaptionLine, CaptionLineHighlight } from './dom.js';
export {
  CAPTION_OVERRIDE_CODE,
  EM_EN_DASH_CODE,
  LATIN_RUN_SPLIT_CODE,
  THOUSANDS_SEPARATOR_CODE,
  captionFinding,
  lintPersianText,
  persianFinding,
} from './rules.js';
export type { LintPersianTextOptions, PersianFindingCode } from './rules.js';
export { chunkCaptions, chunkSegment, chunkSegments, groupsFromOverrides } from './chunk.js';
export type {
  CaptionGroup,
  CaptionHighlight,
  CaptionOverrideGroup,
  CaptionSegmentInput,
  CaptionWord,
  CaptionsOverrides,
  ChunkCaptionOptions,
  ChunkCaptionsOptions,
} from './chunk.js';
export { timeCaptionGroups } from './caption-times.js';
export type { CaptionTimingSegment, TimedCaptionGroup } from './caption-times.js';
export { buildAssScript, defaultHighlightColours, stripTrailingCaptionPunctuation } from './ass.js';
export type { AssScriptOptions, AssStyleOptions } from './ass.js';
