import { CutwrightError } from '@cutwright/core';

import type { CaptionOverrideGroup, CaptionsOverrides } from '@cutwright/schema';

import { CAPTION_OVERRIDE_CODE, captionFinding } from './rules.js';
import { normalizePersianText } from './normalize.js';

export type { CaptionOverrideGroup, CaptionsOverrides } from '@cutwright/schema';

/**
 * Caption grouping by a small dynamic program (task P3.04, feature F-40).
 *
 * Words of one segment are split into on-screen groups. The program
 * minimises, per segment: a cost per group (so it prefers fewer, fuller
 * groups), a length cost that is zero near the middle of the preset
 * `[minWords, maxWords]` range and steep outside it, a split cost for
 * every multi-word term cut in two, and a higher split cost for every
 * highlighted phrase cut in two. The playbook lesson behind this is
 * 2026-10-21: greedy chunking left one-word groups, so each clip is
 * chunked with a dynamic program instead. Every word belongs to exactly
 * one group and groups never cross a segment (cut) boundary, because
 * chunking runs per segment.
 *
 * Terms and highlighted phrases are word sequences matched against the
 * segment words after Persian normalisation and Latin case folding, so
 * a preset term such as `dead code` is found whether the transcript
 * wrote the Latin word in either case. A hand-written override from
 * `edit.yaml` replaces the automatic groups for its segment; its word
 * counts must add up to the segment word count (CR-E5301 otherwise).
 * This file runs a little over the usual length guide because the
 * group and word types, the DP, and override replacement are one
 * contract: splitting them would scatter the shape every caller sees.
 */

/**
 * One spoken word of a segment, on the reel timeline in seconds.
 * Seconds live only at this edge; `caption-times.ts` converts them to
 * frames once (constitution C3).
 */
export interface CaptionWord {
  /** Word as transcribed or aligned, in spoken order. */
  text: string;
  /** Reel-timeline start time in seconds. */
  startSeconds: number;
  /** Reel-timeline end time in seconds. */
  endSeconds: number;
}

/**
 * One cut segment to caption: its id and its words in spoken order.
 * Word membership comes from the shrunk speech times the cut used, not
 * from original midpoints (playbook 2026-10-21, word membership).
 */
export interface CaptionSegmentInput {
  /** Segment id, such as `L04`; caption groups carry it back. */
  id: string;
  /** Words spoken inside this segment, in order. */
  words: readonly CaptionWord[];
}

/**
 * One highlighted phrase inside a caption group: the display substring
 * to colour and, when known, its preset swatch name (bad, safe, blue or
 * brand). Highlight positions in the rendered line are found from the
 * substring, like legacy caption override pairs.
 */
export interface CaptionHighlight {
  /** Highlighted display text, a substring of the group text. */
  text: string;
  /** Preset highlight swatch name, when the caller knows one. */
  tone?: string;
}

/**
 * One caption group: a run of consecutive words of one segment with its
 * display text. Automatic groups join the word texts with single spaces;
 * override groups carry their replacement text verbatim.
 */
export interface CaptionGroup {
  /** Segment this group belongs to; a group never spans two segments. */
  segmentId: string;
  /** Index of the group's first word inside its segment, from 0. */
  startWordIndex: number;
  /** Number of segment words in this group; always at least 1. */
  wordCount: number;
  /** Display text shown on screen for this group. */
  text: string;
  /** Highlighted phrases inside {@link CaptionGroup.text}. */
  highlights: readonly CaptionHighlight[];
}

/**
 * Options for automatic chunking. `minWords` and `maxWords` are the
 * preset `captions.words` range (3 to 5 for the base reel preset).
 * Callers supply `terms` (multi-word terms from the preset and the
 * edit, each as its word sequence) and `highlightPhrases` (phrases the
 * edit highlights, in the same form); splitting either costs extra.
 */
export interface ChunkCaptionOptions {
  /** Preferred minimum words per group; at least 1 and at most `maxWords`. */
  minWords: number;
  /** Preferred maximum words per group. */
  maxWords: number;
  /** Multi-word terms to keep together, each as its word sequence. */
  terms?: readonly (readonly string[])[];
  /** Highlighted phrases to keep together, each as its word sequence. */
  highlightPhrases?: readonly (readonly string[])[];
}

/**
 * Options for {@link chunkCaptions}: automatic chunking plus the
 * per-segment overrides of an edit (`captions.overrides`).
 */
export interface ChunkCaptionsOptions extends ChunkCaptionOptions {
  /** Per-segment caption overrides, keyed by segment id. */
  overrides?: CaptionsOverrides;
}

/** Cost added per group, so longer in-range groups beat many short ones. */
const GROUP_COST = 10;
/** Base cost of a group outside the word range, before its distance. */
const OUT_OF_RANGE_BASE_COST = 100;
/** Extra cost per word of distance outside the word range. */
const OUT_OF_RANGE_PER_WORD_COST = 20;
/** Cost of cutting one multi-word term in two. */
const TERM_SPLIT_COST = 50;
/** Cost of cutting one highlighted phrase in two; dearer than a term. */
const HIGHLIGHT_SPLIT_COST = 80;

/**
 * Normalises one word for term and phrase matching: Persian letter
 * folding (the display form the preset terms are written in) and Latin
 * case folding, because transcripts vary in the case of Latin terms.
 *
 * @param text - One word as transcribed, or one term word as supplied.
 * @returns The comparison form of the word.
 */
function matchForm(text: string): string {
  return normalizePersianText(text).toLowerCase();
}

/**
 * Cost of one group of `wordCount` words: the per-group cost plus a
 * length cost. Inside the range the length cost is the squared distance
 * from the range middle (scaled by four to stay integral), so centred
 * groups win ties; outside the range a steep base plus a per-word step
 * keeps out-of-range groups for segments that cannot fit the range.
 *
 * @param wordCount - Words in the proposed group.
 * @param minWords - Preferred minimum words per group.
 * @param maxWords - Preferred maximum words per group.
 * @returns The group cost.
 */
function groupCost(wordCount: number, minWords: number, maxWords: number): number {
  if (wordCount < minWords) {
    return (
      GROUP_COST + OUT_OF_RANGE_BASE_COST + (minWords - wordCount) * OUT_OF_RANGE_PER_WORD_COST
    );
  }
  if (wordCount > maxWords) {
    return (
      GROUP_COST + OUT_OF_RANGE_BASE_COST + (wordCount - maxWords) * OUT_OF_RANGE_PER_WORD_COST
    );
  }
  const doubledDistance = 2 * wordCount - minWords - maxWords;
  return GROUP_COST + doubledDistance * doubledDistance;
}

/**
 * Split cost for every word boundary of a segment: boundary `i` sits
 * between words `i` and `i + 1`. Each occurrence of a term or a
 * highlighted phrase adds its cost to every boundary inside it, so a
 * split there is charged once per phrase it cuts. Single-word entries
 * have no inside boundary and cost nothing.
 *
 * @param words - Segment words in spoken order.
 * @param phrases - Terms and highlighted phrases, each a word sequence.
 * @param costPerSplit - Cost added per phrase occurrence cut.
 * @returns One split cost per boundary, in word order.
 */
function splitCosts(
  words: readonly CaptionWord[],
  phrases: readonly (readonly string[])[],
  costPerSplit: number,
): number[] {
  const costs = new Array<number>(Math.max(words.length - 1, 0)).fill(0);
  const forms = words.map((word) => matchForm(word.text));
  for (const phrase of phrases) {
    if (phrase.length < 2) {
      continue;
    }
    const phraseForms = phrase.map((phraseWord) => matchForm(phraseWord));
    for (let start = 0; start + phraseForms.length <= forms.length; start += 1) {
      let matches = true;
      for (let offset = 0; offset < phraseForms.length; offset += 1) {
        if (forms[start + offset] !== phraseForms[offset]) {
          matches = false;
          break;
        }
      }
      if (!matches) {
        continue;
      }
      for (let boundary = start; boundary < start + phraseForms.length - 1; boundary += 1) {
        costs[boundary] = (costs[boundary] ?? 0) + costPerSplit;
      }
    }
  }
  return costs;
}

/**
 * Builds one automatic group from consecutive segment words.
 *
 * @param segment - Segment the words belong to.
 * @param startWordIndex - Index of the first word in the group.
 * @param wordCount - Number of words in the group.
 * @returns The group, with its word texts joined by single spaces.
 */
function automaticGroup(
  segment: CaptionSegmentInput,
  startWordIndex: number,
  wordCount: number,
): CaptionGroup {
  const text = segment.words
    .slice(startWordIndex, startWordIndex + wordCount)
    .map((word) => word.text)
    .join(' ');
  return { segmentId: segment.id, startWordIndex, wordCount, text, highlights: [] };
}

/**
 * Chunks one segment automatically with the dynamic program described
 * in the module comment. Ties go to the longer next group (the search
 * tries longer groups first and keeps the first minimum), so the
 * result is deterministic for identical inputs.
 *
 * @param segment - Segment to chunk; its words stay in spoken order.
 * @param options - Word range plus terms and highlighted phrases.
 * @returns Groups tiling the segment words exactly once, in order.
 */
export function chunkSegment(
  segment: CaptionSegmentInput,
  options: ChunkCaptionOptions,
): CaptionGroup[] {
  const wordCount = segment.words.length;
  if (wordCount === 0) {
    return [];
  }
  const termCosts = splitCosts(segment.words, options.terms ?? [], TERM_SPLIT_COST);
  const highlightCosts = splitCosts(
    segment.words,
    options.highlightPhrases ?? [],
    HIGHLIGHT_SPLIT_COST,
  );
  const boundaryCosts = termCosts.map((cost, index) => cost + (highlightCosts[index] ?? 0));

  // Suffix dynamic program: bestCost[i] is the cheapest chunking of
  // words i..end, and nextGroupEnd[i] is where its first group ends.
  const bestCost = new Array<number>(wordCount + 1).fill(0);
  const nextGroupEnd = new Array<number>(wordCount + 1).fill(wordCount);
  for (let start = wordCount - 1; start >= 0; start -= 1) {
    let best = Number.POSITIVE_INFINITY;
    let bestEnd = start + 1;
    for (let end = wordCount; end > start; end -= 1) {
      const splitCost = end < wordCount ? (boundaryCosts[end - 1] ?? 0) : 0;
      const total =
        groupCost(end - start, options.minWords, options.maxWords) +
        splitCost +
        (bestCost[end] ?? 0);
      if (total < best) {
        best = total;
        bestEnd = end;
      }
    }
    bestCost[start] = best;
    nextGroupEnd[start] = bestEnd;
  }

  const groups: CaptionGroup[] = [];
  let start = 0;
  while (start < wordCount) {
    const end = nextGroupEnd[start] ?? wordCount;
    groups.push(automaticGroup(segment, start, end - start));
    start = end;
  }
  return groups;
}

/**
 * Chunks every segment automatically. Each segment is chunked alone, so
 * no group ever spans a cut boundary.
 *
 * @param segments - Segments in timeline order.
 * @param options - Word range plus terms and highlighted phrases.
 * @returns All groups, segment by segment in input order.
 */
export function chunkSegments(
  segments: readonly CaptionSegmentInput[],
  options: ChunkCaptionOptions,
): CaptionGroup[] {
  return segments.flatMap((segment) => chunkSegment(segment, options));
}

/**
 * Builds the CR-E5301 error for a caption override problem: a plain
 * sentence naming the segment, where to fix it, and the counts involved.
 *
 * @param segmentId - Segment whose overrides are wrong.
 * @param message - What is wrong, in one sentence.
 * @param data - Structured counts for the finding.
 * @returns The error to throw.
 */
function overrideError(
  segmentId: string,
  message: string,
  data: Record<string, unknown>,
): CutwrightError {
  return new CutwrightError(
    captionFinding(CAPTION_OVERRIDE_CODE, {
      message,
      location: { keyPath: `captions.overrides.${segmentId}` },
      data: { segmentId, ...data },
    }),
  );
}

/**
 * Replaces one segment's automatic groups with hand-written overrides
 * from `edit.yaml`: each override is `[word_count, text]` or
 * `[word_count, text, { highlight: { phrase: swatch } }]`, and the
 * counts must add up to the segment word count. The display text is
 * kept verbatim, because it may differ from the transcript words
 * (Latin terms, Persian digits); highlight keys must appear inside it.
 *
 * @param segment - Segment the overrides replace groups for.
 * @param overrides - Replacement groups in spoken order.
 * @returns Groups tiling the segment words exactly once, in order.
 * @throws {CutwrightError} CR-E5301 when a count is not positive, when the
 *   counts do not add up to the segment word count, or when a
 *   highlighted phrase is not inside its group text.
 */
export function groupsFromOverrides(
  segment: CaptionSegmentInput,
  overrides: readonly CaptionOverrideGroup[],
): CaptionGroup[] {
  let overrideWordCount = 0;
  for (const [index, override] of overrides.entries()) {
    const groupWordCount = override[0];
    if (groupWordCount < 1) {
      throw overrideError(
        segment.id,
        `Caption override group ${String(index + 1)} of segment "${segment.id}" uses ${String(groupWordCount)} words; every group needs at least one word.`,
        { groupIndex: index, groupWordCount },
      );
    }
    overrideWordCount += groupWordCount;
  }
  if (overrideWordCount !== segment.words.length) {
    throw overrideError(
      segment.id,
      `Caption overrides for segment "${segment.id}" use ${String(overrideWordCount)} words but the segment has ${String(segment.words.length)} words.`,
      { overrideWordCount, segmentWordCount: segment.words.length },
    );
  }

  const groups: CaptionGroup[] = [];
  let startWordIndex = 0;
  for (const [index, override] of overrides.entries()) {
    const [wordCount, text, groupOptions] = override;
    const highlightMap = groupOptions?.highlight ?? {};
    const highlights: CaptionHighlight[] = [];
    for (const [phrase, tone] of Object.entries(highlightMap)) {
      if (!text.includes(phrase)) {
        throw overrideError(
          segment.id,
          `Highlighted phrase "${phrase}" is not in the caption text of segment "${segment.id}".`,
          { groupIndex: index, highlight: phrase },
        );
      }
      highlights.push({ text: phrase, tone });
    }
    groups.push({ segmentId: segment.id, startWordIndex, wordCount, text, highlights });
    startWordIndex += wordCount;
  }
  return groups;
}

/**
 * Chunks a whole edit: segments with overrides use them verbatim, every
 * other segment is chunked automatically. Override keys naming segments
 * outside `segments` are ignored, so one stored override set can serve
 * several cut variants.
 *
 * @param segments - Segments in timeline order.
 * @param options - Word range, terms, phrases and per-segment overrides.
 * @returns All groups, segment by segment in input order.
 * @throws {CutwrightError} CR-E5301 when an override fails validation.
 */
export function chunkCaptions(
  segments: readonly CaptionSegmentInput[],
  options: ChunkCaptionsOptions,
): CaptionGroup[] {
  return segments.flatMap((segment) => {
    // Own-property lookup only: a plain record inherits names such as
    // `constructor` from Object.prototype, and a segment with such an id
    // must fall back to automatic grouping, not read the inherited value.
    const overrides =
      options.overrides !== undefined &&
      Object.prototype.hasOwnProperty.call(options.overrides, segment.id)
        ? options.overrides[segment.id]
        : undefined;
    return overrides === undefined
      ? chunkSegment(segment, options)
      : groupsFromOverrides(segment, overrides);
  });
}
