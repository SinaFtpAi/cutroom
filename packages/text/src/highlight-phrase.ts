import { CutwrightError, finding } from '@cutwright/core';

import type { HighlightSpan } from './bidi.js';

/**
 * Phrase highlight resolution shared by the DOM and ASS caption engines.
 *
 * Both engines receive a highlight as the phrase to colour plus an
 * optional tone, not as string offsets (`CaptionLineHighlight` in
 * `dom.ts`, `CaptionHighlight` in `chunk.ts`): resolution used to live
 * in both modules, with the same empty and absent phrase failures
 * written twice. This module is the one place those phrases become
 * spans, so the engines cannot drift apart on what is an error.
 *
 * Identical phrases consume successive occurrences in order: a second
 * highlight of the same phrase colours the next occurrence after the
 * first, and fails when there is none, instead of both highlights
 * landing on the first occurrence. Different phrases still resolve by
 * first occurrence, so a word highlighted inside a wider phrase keeps
 * resolving inside that phrase. Failures run empty phrase, then the
 * caller's own validation, then absent phrase, which keeps the ASS
 * tone check between the two shared checks.
 */

/**
 * One phrase highlight as the caption engines receive it: the phrase
 * text and, when known, its preset tone name.
 */
export interface HighlightPhrase {
  /** Highlighted phrase, exactly as it appears in the line text. */
  text: string;
  /** Preset highlight tone name, when the caller knows one. */
  tone?: string;
}

/**
 * Caller context for {@link resolveHighlightPhrases}: where the line
 * lives, for the error message, plus structured detail for the finding
 * and an optional per-highlight validation (the ASS engine uses it to
 * reject a tone with no colour while it still knows the group).
 */
export interface HighlightPhraseContext {
  /** Place phrase errors name, such as `the line` or the caption text of a segment. */
  place: string;
  /** Extra finding detail merged into every phrase error. */
  data: Record<string, unknown>;
  /** Optional validation run per highlight after the empty check. */
  validate?: (highlight: HighlightPhrase) => void;
}

/**
 * Builds the CR-E1001 error every phrase problem throws, following the
 * `dom.ts` precedent for caption text problems.
 *
 * @param message - What is wrong, in one sentence.
 * @param hint - The exact fix.
 * @param data - Structured detail for the finding.
 * @returns The error to throw.
 */
function phraseError(message: string, hint: string, data: Record<string, unknown>): CutwrightError {
  return new CutwrightError(finding('CR-E1001', { message, hint, data }));
}

/**
 * Resolves phrase highlights to spans in one line of text.
 *
 * @param text - Line text the highlights belong to, in logical order.
 * @param highlights - Phrase highlights from the caller, in order.
 * @param context - Error place, finding detail and optional validation.
 * @returns One span per highlight, in highlight order.
 * @throws {CutwrightError} CR-E1001 when a phrase is empty or has no
 *   unconsumed occurrence in `text`, or when `context.validate` throws.
 */
export function resolveHighlightPhrases(
  text: string,
  highlights: readonly HighlightPhrase[],
  context: HighlightPhraseContext,
): HighlightSpan[] {
  const spans: HighlightSpan[] = [];
  // Next search offset per exact phrase, so an identical phrase listed
  // twice consumes successive occurrences instead of the first twice.
  const searchFromByPhrase = new Map<string, number>();
  for (const highlight of highlights) {
    if (highlight.text.length === 0) {
      throw phraseError(
        `Caption highlight phrase in ${context.place} is empty.`,
        `Set the highlight to a phrase that appears in ${context.place}, or remove it.`,
        { ...context.data, text },
      );
    }
    context.validate?.(highlight);
    const searchFrom = searchFromByPhrase.get(highlight.text) ?? 0;
    const start = text.indexOf(highlight.text, searchFrom);
    if (start < 0) {
      throw phraseError(
        `Caption highlight "${highlight.text}" does not appear in ${context.place}.`,
        `Set the highlight to a phrase that appears in ${context.place}, or remove it.`,
        { ...context.data, text, phrase: highlight.text },
      );
    }
    searchFromByPhrase.set(highlight.text, start + highlight.text.length);
    spans.push({
      start,
      end: start + highlight.text.length,
      ...(highlight.tone === undefined ? {} : { tone: highlight.tone }),
    });
  }
  return spans;
}
