import { CutroomError, finding } from '@cutroom/core';

import type { BidiRun, HighlightSpan } from './bidi.js';
import { bidiRuns } from './bidi.js';

/**
 * Runs-to-DOM conversion for HyperFrames caption blocks (task P3.06).
 *
 * The block cannot rely on the browser's bidi algorithm alone for mixed
 * text: a Latin sequence inside a right-to-left line must be one isolated
 * LTR element, or the RTL paragraph reorders it (constitution C8). These
 * helpers turn {@link BidiRun}s from `bidiRuns` into escaped HTML with one
 * `<bdi dir="ltr">` per Latin run, `dir="rtl"` on every line, and highlights
 * as spans inside their run. Highlight spans never introduce a new run
 * boundary, so an isolated Latin sequence keeps its visual order.
 */

/**
 * One API-visible highlight on a caption line, named by the phrase it
 * covers. Overrides in an edit spec are written this way, so the block
 * receives phrases rather than string offsets.
 */
export interface CaptionLineHighlight {
  /** Highlighted phrase, exactly as it appears in the line text. */
  text: string;
  /** Preset highlight tone name (bad, safe, blue, brand, or a creator tone). */
  tone?: string;
}

/**
 * One caption line as the story block receives it.
 */
export interface CaptionLine {
  /** Line text in logical order, after Persian normalisation. */
  text: string;
  /** Highlighted phrases inside the line; every phrase must occur in `text`. */
  highlights?: readonly CaptionLineHighlight[];
}

/** Opening tag of one caption line container. */
const LINE_OPEN = '<span class="caption-line" dir="rtl">';
/** Closing tag of a line, highlight or Latin-run element. */
const CLOSE = '</span>';
/** Opening tag of a line that holds a Latin run. */
const BDI_OPEN = '<bdi dir="ltr">';
/** Closing tag of a Latin run. */
const BDI_CLOSE = '</bdi>';
/** Opening tag of one highlighted span, without its optional tone. */
const HIGHLIGHT_OPEN = '<span class="caption-highlight"';

/**
 * Escapes HTML text and attribute values so caption text renders as text.
 *
 * A single left-to-right pass is enough because each `&` becomes `&amp;`
 * before any other entity exists; decoding the result once returns the
 * input, which the DOM order tests rely on.
 *
 * @param text - Raw text or attribute value.
 * @returns The escaped string.
 */
function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Builds the opening tag of a highlighted span, with its tone when known.
 *
 * @param highlight - Highlight piece covering the text that follows.
 * @returns The escaped opening tag.
 */
function highlightOpenTag(highlight: HighlightSpan): string {
  if (highlight.tone === undefined) {
    return `${HIGHLIGHT_OPEN}>`;
  }
  return `${HIGHLIGHT_OPEN} data-tone="${escapeHtml(highlight.tone)}">`;
}

/**
 * Orders highlights covering one segment for nesting: wider spans open
 * first, so a narrower or later span closes before the span that contains
 * it and the generated markup stays well formed.
 *
 * @param left - First highlight in the same segment.
 * @param right - Second highlight in the same segment.
 * @returns Comparison result for `Array.prototype.sort`.
 */
function compareNesting(left: HighlightSpan, right: HighlightSpan): number {
  const leftTone = left.tone ?? '';
  const rightTone = right.tone ?? '';
  // Plain code-unit comparison, not localeCompare: the render must not depend
  // on the browser process locale (constitution C3).
  const toneOrder = leftTone < rightTone ? -1 : leftTone > rightTone ? 1 : 0;
  return left.start - right.start || right.end - left.end || toneOrder;
}

/**
 * Renders one segment of a run, nested in every highlight covering it.
 * Boundaries come from the run and all its highlight edges, so a segment
 * is either fully inside or fully outside each highlight.
 *
 * @param run - The run being rendered.
 * @returns Escaped HTML for the run content, without the `bdi` wrapper.
 */
function renderRunContent(run: BidiRun): string {
  const boundaries = new Set<number>([run.start, run.end]);
  for (const highlight of run.highlights) {
    boundaries.add(Math.max(highlight.start, run.start));
    boundaries.add(Math.min(highlight.end, run.end));
  }
  const offsets = [...boundaries].sort((left, right) => left - right);
  let html = '';
  for (let index = 0; index < offsets.length - 1; index += 1) {
    const start = offsets[index];
    const end = offsets[index + 1];
    if (start === undefined || end === undefined || end <= start) {
      continue;
    }
    const text = escapeHtml(run.text.slice(start - run.start, end - run.start));
    const active = run.highlights
      .filter((highlight) => highlight.start <= start && highlight.end >= end)
      .sort(compareNesting);
    let open = '';
    let close = '';
    for (const highlight of active) {
      open += highlightOpenTag(highlight);
      close = `${CLOSE}${close}`;
    }
    html += `${open}${text}${close}`;
  }
  return html;
}

/**
 * Renders one bidi run: Latin runs in an isolated `<bdi dir="ltr">`, all
 * other runs as inline content of the surrounding RTL line.
 *
 * @param run - Run produced by `bidiRuns`.
 * @returns Escaped HTML for this run.
 */
function renderRun(run: BidiRun): string {
  const content = renderRunContent(run);
  return run.dir === 'ltr' ? `${BDI_OPEN}${content}${BDI_CLOSE}` : content;
}

/**
 * Converts bidi runs to the inner HTML of one RTL caption line. The
 * caller wraps the result in its line element; concatenating the visible
 * text of the result returns the text the runs were built from.
 *
 * @param runs - Runs in logical order, as returned by `bidiRuns`.
 * @returns Escaped HTML fragments in the same order, with one `bdi` per LTR run.
 */
export function bidiRunsToHtml(runs: readonly BidiRun[]): string {
  return runs.map((run) => renderRun(run)).join('');
}

/**
 * Converts one caption line to a complete HTML line element with
 * `dir="rtl"` and one `<bdi dir="ltr">` per Latin run.
 *
 * @param text - Line text in logical order.
 * @param highlights - Highlight spans in `text`, with offsets in UTF-16 units.
 * @returns The line as an HTML element.
 */
export function captionLineToHtml(text: string, highlights: readonly HighlightSpan[] = []): string {
  return `${LINE_OPEN}${bidiRunsToHtml(bidiRuns(text, highlights))}${CLOSE}`;
}

/**
 * Resolves one phrase highlight to a span, failing clearly when the phrase
 * is empty or absent: either would silently highlight the wrong text or
 * nothing at all in a rendered caption.
 *
 * @param text - Line text the highlight belongs to.
 * @param highlight - Phrase highlight from the caller.
 * @returns The phrase's span in `text`.
 * @throws {CutroomError} CR-E1001 when the phrase is empty or not in the line.
 */
function phraseSpan(text: string, highlight: CaptionLineHighlight): HighlightSpan {
  if (highlight.text.length === 0) {
    throw new CutroomError(
      finding('CR-E1001', {
        message: 'Caption highlight phrase is empty.',
        hint: 'Set the highlight text to a phrase that appears in the caption line.',
        data: { text },
      }),
    );
  }
  const start = text.indexOf(highlight.text);
  if (start < 0) {
    throw new CutroomError(
      finding('CR-E1001', {
        message: `Caption highlight "${highlight.text}" does not appear in the line.`,
        hint: 'Set the highlight to a phrase that appears in the line, or remove it.',
        data: { text, phrase: highlight.text },
      }),
    );
  }
  return {
    start,
    end: start + highlight.text.length,
    ...(highlight.tone === undefined ? {} : { tone: highlight.tone }),
  };
}

/**
 * Converts caption lines to one RTL container with a complete line element
 * per line, the shape the story caption block mounts as `lines_html`.
 *
 * @param lines - Caption lines with their phrase highlights.
 * @returns The lines as an HTML container element.
 * @throws {CutroomError} CR-E1001 when a highlight phrase is empty or absent.
 */
export function captionLinesToHtml(lines: readonly CaptionLine[]): string {
  const rendered = lines.map((line) => {
    const spans = (line.highlights ?? []).map((highlight) => phraseSpan(line.text, highlight));
    return captionLineToHtml(line.text, spans);
  });
  return `<span class="caption-lines" dir="rtl">${rendered.join('')}</span>`;
}
