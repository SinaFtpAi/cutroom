import type { AppLanguage } from '../../i18n/messages.js';
import type { CaptionBidiRun, CaptionHighlightSpan } from './bidi.js';
import { captionBidiRuns, resolveCaptionHighlightSpans } from './bidi.js';
import { translateCaptions } from './messages.js';
import type {
  CaptionChunkView,
  CaptionDirectChange,
  CaptionHighlightView,
  StationFrameRange,
} from './types.js';

/**
 * The pure captions station rules (task P10.07, F-114): chunk
 * normalisation for display, the Persian checks shown as you type,
 * the direct-change operations (text fix, highlight fix, split,
 * merge, style) with the frame range each one re-renders, and the
 * player-facing lookup. The React list (`./CaptionsStation.tsx`)
 * renders this state; the boundary calls live in `./api.js`.
 *
 * A one-word fix re-renders only its chunk: every operation here
 * returns `changedRanges` holding exactly the touched chunk's
 * frames (the union for a merge, the old span for a split), so the
 * job log and the station frame can show that range and nothing
 * else.
 */

export { captionBidiRuns, resolveCaptionHighlightSpans };
export type { CaptionBidiRun, CaptionHighlightSpan };

/** Arabic yeh (U+064A), folded to Persian yeh for display. */
const ARABIC_YEH = '\u064A';
/** Arabic kaf (U+0643), folded to Persian kaf for display. */
const ARABIC_KAF = '\u0643';
/** Persian yeh (U+06CC), the glyph Persian text is written with. */
const PERSIAN_YEH = '\u06CC';
/** Persian kaf (U+06A9), the glyph Persian text is written with. */
const PERSIAN_KAF = '\u06A9';
/** Persian thousands separator (U+066C), banned inside Persian numbers. */
const PERSIAN_THOUSANDS_SEPARATOR = '\u066C';
/** Em dash (U+2014), banned from user-visible text by constitution C8. */
const EM_DASH = '\u2014';
/** En dash (U+2013), banned from user-visible text by constitution C8. */
const EN_DASH = '\u2013';

/**
 * Normalises caption text for display: NFC composition, then
 * Arabic yeh and kaf folded to their Persian forms. Everything
 * else stays exact, ZWNJ and tatweel included, mirroring
 * `normalizePersianText` of `@cutwright/text` (which the app may not
 * import: `plan/architecture.md` section 2).
 *
 * @param text - Raw caption text.
 * @returns The display form of the text.
 */
export function normalizeCaptionText(text: string): string {
  return text
    .normalize('NFC')
    .replaceAll(ARABIC_YEH, PERSIAN_YEH)
    .replaceAll(ARABIC_KAF, PERSIAN_KAF);
}

/**
 * Resolves highlighted phrases to spans, or undefined when one is
 * empty or absent. The successive-occurrence rule lives in
 * `./bidi.js`; this wrapper keeps the name the station calls use.
 *
 * @param text - Caption text the highlights belong to.
 * @param highlights - Highlight phrases in order.
 * @returns One span per highlight, or undefined when any is absent.
 */
export function captionHighlightSpans(
  text: string,
  highlights: readonly CaptionHighlightView[],
): CaptionHighlightSpan[] | undefined {
  return resolveCaptionHighlightSpans(text, highlights);
}

/**
 * Normalises chunks for the list: text folded for display, frames
 * truncated to integers, sorted by start frame, clamped to the
 * timeline length when one is given, and empty spans dropped.
 *
 * @param chunks - Chunks as loaded or returned by the server.
 * @param totalFrames - Timeline length in frames, or undefined.
 * @returns Sorted, clamped chunks in display order.
 */
export function normalizeCaptionChunks(
  chunks: readonly CaptionChunkView[],
  totalFrames?: number,
): CaptionChunkView[] {
  if (totalFrames !== undefined && totalFrames <= 0) {
    return [];
  }
  const normalized: CaptionChunkView[] = [];
  for (const chunk of chunks) {
    if (!Number.isFinite(chunk.startFrame) || !Number.isFinite(chunk.endFrame)) {
      continue;
    }
    const startFrame = Math.max(0, Math.trunc(chunk.startFrame));
    let endFrame = Math.trunc(chunk.endFrame);
    if (totalFrames !== undefined) {
      endFrame = Math.min(endFrame, Math.trunc(totalFrames));
    }
    if (endFrame <= startFrame) {
      continue;
    }
    normalized.push({
      ...chunk,
      startFrame,
      endFrame,
      text: normalizeCaptionText(chunk.text),
      highlights: chunk.highlights.map((highlight) => ({
        text: normalizeCaptionText(highlight.text),
        ...(highlight.tone === undefined ? {} : { tone: highlight.tone }),
      })),
    });
  }
  normalized.sort(
    (first, second) => first.startFrame - second.startFrame || first.endFrame - second.endFrame,
  );
  return normalized;
}

/**
 * One Persian-rule finding on caption text being typed, localised
 * for the editor. Codes are the registered `CR-E52xx`/`CR-W52xx`
 * Persian codes and `CR-E5301` for a highlight outside its text.
 */
export interface CaptionTextFinding {
  /** Registered finding code. */
  code: string;
  /** `error` blocks saving; `warning` only advises. */
  severity: 'error' | 'warning';
  /** What is wrong, in plain words in the interface language. */
  message: string;
  /** The exact fix. */
  hint: string;
  /** Start offset of the offending text, when known. */
  start?: number;
  /** End offset of the offending text, when known. */
  end?: number;
}

/**
 * Whether a digit belongs to any supported digit system.
 *
 * @param char - One code point.
 * @returns True for Latin, Persian or Arabic-Indic digits.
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
 * Whether a digit belongs to a Persian-side digit system, which is
 * what makes a number a Persian number.
 *
 * @param char - One code point.
 * @returns True for Persian or Arabic-Indic digits.
 */
function isPersianSideDigit(char: string): boolean {
  const codePoint = char.codePointAt(0) ?? -1;
  return (codePoint >= 0x660 && codePoint <= 0x669) || (codePoint >= 0x6f0 && codePoint <= 0x6f9);
}

/**
 * Checks caption text as it is typed, in the `@cutwright/text` rule
 * order: thousands separators in Persian numbers, em and en
 * dashes, highlight phrases missing from the text, and highlights
 * that would split a Latin run. Messages and hints come from the
 * captions catalogue in the interface language.
 *
 * @param text - The caption text being edited.
 * @param highlights - The highlights being edited with it.
 * @param language - The interface language.
 * @param options - Rule switches; `banDashes` mirrors the preset key
 *   `text.ban_dashes` (task P14.08) and defaults to true, so callers
 *   without a resolved preset keep the strict constitution C8 default.
 * @returns Findings in rule order, each in text order within its rule.
 */
export function lintCaptionText(
  text: string,
  highlights: readonly CaptionHighlightView[],
  language: AppLanguage,
  options: { banDashes?: boolean } = {},
): CaptionTextFinding[] {
  const findings: CaptionTextFinding[] = [];

  // Thousands separators: scan maximal digit sequences; a comma or
  // U+066C between digits in a number carrying a Persian digit is
  // the banned shape (pure Latin numbers stay unflagged).
  const chars = Array.from(text);
  const offsets: number[] = [];
  let offsetTotal = 0;
  for (const char of chars) {
    offsets.push(offsetTotal);
    offsetTotal += char.length;
  }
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
    if (separatorOffset >= 0 && hasPersianDigit) {
      const numberStart = offsets[numberStartIndex] ?? 0;
      const match = text.slice(numberStart, numberEnd);
      findings.push({
        code: 'CR-E5201',
        severity: 'error',
        message: translateCaptions(language, 'captions.finding.thousands', { match }),
        hint: translateCaptions(language, 'captions.finding.thousandsHint'),
        start: numberStart,
        end: numberEnd,
      });
    }
  }

  // Dashes: one finding per em or en dash, in text order, unless the
  // resolved preset allows dashes (`text.ban_dashes: false`, P14.08).
  for (
    let dashOffset = options.banDashes === false ? text.length : 0;
    dashOffset < text.length;
    dashOffset += 1
  ) {
    const char = text[dashOffset];
    if (char !== EM_DASH && char !== EN_DASH) {
      continue;
    }
    const nameKey =
      char === EM_DASH ? 'captions.finding.dashName.em' : 'captions.finding.dashName.en';
    findings.push({
      code: 'CR-E5202',
      severity: 'error',
      message: translateCaptions(language, 'captions.finding.dash', {
        name: translateCaptions(language, nameKey),
      }),
      hint: translateCaptions(language, 'captions.finding.dashHint'),
      start: dashOffset,
      end: dashOffset + 1,
    });
  }

  // Highlights: a phrase that does not occur refuses saving; one
  // covering only part of a Latin run warns, exactly as the text
  // package's CR-W5203 does for caption blocks.
  const spans = resolveCaptionHighlightSpans(text, highlights);
  if (spans === undefined) {
    for (const highlight of highlights) {
      if (highlight.text.length === 0 || !text.includes(highlight.text)) {
        findings.push({
          code: 'CR-E5301',
          severity: 'error',
          message: translateCaptions(language, 'captions.finding.highlightMissing', {
            match: highlight.text,
          }),
          hint: translateCaptions(language, 'captions.finding.highlightMissingHint'),
        });
      }
    }
  } else {
    const latinRuns = captionBidiRuns(text, highlights).filter((run) => run.dir === 'ltr');
    for (const span of spans) {
      for (const run of latinRuns) {
        const overlaps = span.start < run.end && span.end > run.start;
        const coversWholeRun = span.start <= run.start && span.end >= run.end;
        if (!overlaps || coversWholeRun) {
          continue;
        }
        findings.push({
          code: 'CR-W5203',
          severity: 'warning',
          message: translateCaptions(language, 'captions.finding.latinRunSplit', {
            match: run.text,
          }),
          hint: translateCaptions(language, 'captions.finding.latinRunSplitHint'),
          start: Math.max(span.start, run.start),
          end: Math.min(span.end, run.end),
        });
      }
    }
  }
  return findings;
}

/**
 * The outcome of one direct-change operation: the new chunk list,
 * the change to send, and the exact ranges that re-render.
 */
export interface CaptionEditOutcome {
  /** Chunk list after the change, normalised for display. */
  chunks: CaptionChunkView[];
  /** The direct change describing it, for the API call. */
  change: CaptionDirectChange;
  /** Frame ranges that re-render: only the touched chunk for a fix. */
  changedRanges: StationFrameRange[];
}

/**
 * Finds one chunk by id in a list.
 *
 * @param chunks - The chunk list.
 * @param captionId - The chunk id.
 * @returns The chunk, or undefined.
 */
function findChunk(
  chunks: readonly CaptionChunkView[],
  captionId: string,
): CaptionChunkView | undefined {
  return chunks.find((chunk) => chunk.id === captionId);
}

/**
 * Keeps only the highlights whose phrases still occur in `text`,
 * resolving successive occurrences so duplicates survive only as
 * long as the text carries them. A fix that rewrites a highlighted
 * word drops its stale highlight instead of stranding it.
 *
 * @param text - The text after the fix.
 * @param highlights - Highlights proposed for it, in order.
 * @returns The highlights still present, in order.
 */
function survivingHighlights(
  text: string,
  highlights: readonly CaptionHighlightView[],
): CaptionHighlightView[] {
  const kept: CaptionHighlightView[] = [];
  // Next search offset per exact phrase, exactly as
  // `resolveCaptionHighlightSpans` resolves them: different phrases
  // still resolve by first occurrence, so a highlight listed after a
  // later phrase, or nested inside a wider phrase, survives too,
  // while identical phrases consume successive occurrences.
  const searchFromByPhrase = new Map<string, number>();
  for (const highlight of highlights) {
    if (highlight.text.length === 0) {
      continue;
    }
    const searchFrom = searchFromByPhrase.get(highlight.text) ?? 0;
    const foundAt = text.indexOf(highlight.text, searchFrom);
    if (foundAt < 0) {
      continue;
    }
    kept.push(highlight);
    searchFromByPhrase.set(highlight.text, foundAt + highlight.text.length);
  }
  return kept;
}

/**
 * Applies an inline text fix (with its highlights) to one chunk.
 * Only that chunk changes, and only its frame range re-renders.
 *
 * @param chunks - The current chunk list.
 * @param captionId - The chunk being fixed.
 * @param text - The replacement text as typed.
 * @param highlights - Highlights to carry, defaulting to the chunk's.
 * @returns The outcome, or undefined for an unknown chunk or blank text.
 */
export function editCaptionText(
  chunks: readonly CaptionChunkView[],
  captionId: string,
  text: string,
  highlights?: readonly CaptionHighlightView[],
): CaptionEditOutcome | undefined {
  const chunk = findChunk(chunks, captionId);
  if (chunk === undefined) {
    return undefined;
  }
  const nextText = normalizeCaptionText(text).trim();
  if (nextText === '') {
    return undefined;
  }
  const nextHighlights = survivingHighlights(nextText, highlights ?? chunk.highlights);
  const nextChunks = chunks.map((candidate) =>
    candidate.id === captionId
      ? { ...candidate, text: nextText, highlights: nextHighlights }
      : candidate,
  );
  return {
    chunks: normalizeCaptionChunks(nextChunks),
    change: { kind: 'caption-text', captionId, text: nextText, highlights: nextHighlights },
    changedRanges: [{ start: chunk.startFrame, end: chunk.endFrame }],
  };
}

/**
 * Sets the highlights of one chunk without touching its text. Every
 * phrase must occur in the chunk text (successive occurrences for
 * duplicates), so a highlight never points outside its caption.
 *
 * @param chunks - The current chunk list.
 * @param captionId - The chunk being highlighted.
 * @param highlights - The new highlights, in order.
 * @returns The outcome, or undefined when a phrase is absent.
 */
export function setCaptionHighlights(
  chunks: readonly CaptionChunkView[],
  captionId: string,
  highlights: readonly CaptionHighlightView[],
): CaptionEditOutcome | undefined {
  const chunk = findChunk(chunks, captionId);
  if (chunk === undefined) {
    return undefined;
  }
  if (resolveCaptionHighlightSpans(chunk.text, highlights) === undefined) {
    return undefined;
  }
  const nextHighlights = highlights.map((highlight) => ({ ...highlight }));
  const nextChunks = chunks.map((candidate) =>
    candidate.id === captionId ? { ...candidate, highlights: nextHighlights } : candidate,
  );
  return {
    chunks: normalizeCaptionChunks(nextChunks),
    change: { kind: 'caption-highlight', captionId, highlights: nextHighlights },
    changedRanges: [{ start: chunk.startFrame, end: chunk.endFrame }],
  };
}

/**
 * Splits one chunk after `atWordIndex` words (1-based count of words
 * in the left half). Words, frames and highlights divide with it:
 * frames split proportionally to the word counts, and a highlight
 * wholly inside one half travels with that half (one crossing the
 * split does not survive). The old span is the re-render range.
 *
 * @param chunks - The current chunk list.
 * @param captionId - The chunk to split.
 * @param atWordIndex - Words in the left half; at least 1 and less than the word count.
 * @returns The outcome, or undefined when the split cannot be made.
 */
export function splitCaptionChunk(
  chunks: readonly CaptionChunkView[],
  captionId: string,
  atWordIndex: number,
): CaptionEditOutcome | undefined {
  const chunk = findChunk(chunks, captionId);
  if (chunk === undefined) {
    return undefined;
  }
  const words = chunk.text
    .trim()
    .split(/\s+/u)
    .filter((word) => word !== '');
  if (atWordIndex < 1 || atWordIndex >= words.length) {
    return undefined;
  }
  if (chunk.endFrame - chunk.startFrame < 2) {
    return undefined;
  }
  const leftText = words.slice(0, atWordIndex).join(' ');
  const rightText = words.slice(atWordIndex).join(' ');
  const splitFrame = Math.min(
    Math.max(
      chunk.startFrame + 1,
      chunk.startFrame +
        Math.round(((chunk.endFrame - chunk.startFrame) * atWordIndex) / words.length),
    ),
    chunk.endFrame - 1,
  );
  // A fresh id for the right half, bumped until it is unique, so a
  // later direct change can name either half unambiguously.
  let rightId = `${captionId}-2`;
  let suffix = 2;
  while (chunks.some((candidate) => candidate.id === rightId)) {
    suffix += 1;
    rightId = `${captionId}-${String(suffix)}`;
  }
  const left: CaptionChunkView = {
    ...chunk,
    text: leftText,
    endFrame: splitFrame,
    highlights: survivingHighlights(leftText, chunk.highlights),
  };
  const right: CaptionChunkView = {
    ...chunk,
    id: rightId,
    text: rightText,
    startFrame: splitFrame,
    highlights: survivingHighlights(rightText, chunk.highlights),
  };
  const nextChunks = chunks.flatMap((candidate) =>
    candidate.id === captionId ? [left, right] : [candidate],
  );
  return {
    chunks: normalizeCaptionChunks(nextChunks),
    change: { kind: 'caption-split', captionId, atWordIndex },
    changedRanges: [{ start: chunk.startFrame, end: chunk.endFrame }],
  };
}

/**
 * Merges two neighbouring chunks of one segment into one: texts
 * join with a space, frames union, highlights combine. The union
 * is the re-render range.
 *
 * @param chunks - The current chunk list.
 * @param firstCaptionId - The earlier chunk.
 * @param secondCaptionId - The chunk right after it.
 * @returns The outcome, or undefined when they cannot merge.
 */
export function mergeCaptionChunks(
  chunks: readonly CaptionChunkView[],
  firstCaptionId: string,
  secondCaptionId: string,
): CaptionEditOutcome | undefined {
  const ordered = normalizeCaptionChunks(chunks);
  const firstIndex = ordered.findIndex((chunk) => chunk.id === firstCaptionId);
  const second = ordered[firstIndex + 1];
  const first = ordered[firstIndex];
  if (first === undefined || second?.id !== secondCaptionId) {
    return undefined;
  }
  if (first.segmentId !== second.segmentId) {
    return undefined;
  }
  const merged: CaptionChunkView = {
    ...first,
    endFrame: second.endFrame,
    text: `${first.text} ${second.text}`,
    highlights: [...first.highlights, ...second.highlights],
    ...(first.style === undefined && second.style !== undefined ? { style: second.style } : {}),
  };
  const nextChunks = ordered.flatMap((candidate) => {
    if (candidate.id === firstCaptionId) {
      return [merged];
    }
    return candidate.id === secondCaptionId ? [] : [candidate];
  });
  return {
    chunks: normalizeCaptionChunks(nextChunks),
    change: { kind: 'caption-merge', captionIds: [firstCaptionId, secondCaptionId] },
    changedRanges: [{ start: first.startFrame, end: second.endFrame }],
  };
}

/**
 * Changes one chunk's style, but only to a style the preset offers:
 * the picker in the station feeds `allowedStyles` from the preset,
 * and a style outside that list refuses here as it should on the
 * server.
 *
 * @param chunks - The current chunk list.
 * @param captionId - The chunk to restyle.
 * @param style - The style name picked.
 * @param allowedStyles - Style names the preset offers.
 * @returns The outcome, or undefined when the style is not allowed.
 */
export function setCaptionStyle(
  chunks: readonly CaptionChunkView[],
  captionId: string,
  style: string,
  allowedStyles: readonly string[],
): CaptionEditOutcome | undefined {
  const chunk = findChunk(chunks, captionId);
  if (chunk === undefined || !allowedStyles.includes(style)) {
    return undefined;
  }
  const nextChunks = chunks.map((candidate) =>
    candidate.id === captionId ? { ...candidate, style } : candidate,
  );
  return {
    chunks: normalizeCaptionChunks(nextChunks),
    change: { kind: 'caption-style', captionId, style },
    changedRanges: [{ start: chunk.startFrame, end: chunk.endFrame }],
  };
}

/**
 * The chunk on screen at a frame: the one whose end-exclusive span
 * holds it, or undefined before the first and after the last.
 *
 * @param chunks - The chunk list.
 * @param frame - The frame to look up.
 * @returns The holding chunk, if any.
 */
export function captionAtFrame(
  chunks: readonly CaptionChunkView[],
  frame: number,
): CaptionChunkView | undefined {
  return chunks.find((chunk) => frame >= chunk.startFrame && frame < chunk.endFrame);
}
