import { CutroomError, finding, frameToSeconds } from '@cutroom/core';

import type { Frame, Rate } from '@cutroom/core';

import type { TimedCaptionGroup } from './caption-times.js';

/**
 * libass (ASS) caption scripts for story captions (task P3.05, F-24).
 *
 * Timed caption groups from `caption-times.ts` become one ASS script in
 * the preset band style: ExtraBold Vazirmatn (preset weight 800, the
 * pinned file in `assets/fonts/`) at the story block's 76 px, white text
 * on the dark band of `blocks/captions/story/style.css` drawn as a
 * libass opaque box (BorderStyle 3, the Siavash story form: box padding
 * 20, shadow 6, margins 90, MarginV 165 from Studio's `captions.ass`
 * and PLAN.md caption decisions).
 *
 * Three Studio lessons are baked in. Encoding is -1 (auto base
 * direction): with Encoding 1 the libass build used for story 01 laid
 * colour-split Persian lines out left to right, because the base
 * direction was forced LTR (Studio commit 3100552, "Persian ASS
 * captions need an RTL base direction"). Trailing neutral punctuation
 * (period, exclamation and question marks) is removed by default,
 * because libass places a trailing neutral run on the wrong side in an
 * RTL line and clean Persian story captions read better without it
 * (story 01 PLAN.md, version 3). Highlighted phrases become inline
 * `{\c}` colour tags inside the same event, never a separate event, so
 * the line keeps one bidi order: an isolated Latin run inside an RTL
 * line stays in logical order under libass shaping.
 *
 * This module only writes the script text. Building the ffmpeg filter
 * stays with the caller through `@cutroom/media` (`subtitles` or `ass`
 * with `fontsdir` pointing at `assets/fonts`), because `media` and
 * `text` share a package tier and may not import each other
 * (architecture section 2). Output is deterministic: fixed field
 * order, no clock, no randomness (constitution C3).
 */

/**
 * Default highlight swatches of the preset band style, as CSS hex
 * colours. These are the tones of `blocks/captions/story/style.css`, so
 * the libass and HyperFrames engines colour the same phrase alike.
 */
export const defaultHighlightColours: Readonly<Record<string, string>> = {
  bad: '#ff7a7a',
  safe: '#71e39b',
  blue: '#7ec8ff',
  brand: '#ffd166',
};

/**
 * Style settings for {@link buildAssScript}. Every field is optional and
 * falls back to the preset band defaults documented on the field;
 * colours are CSS hex (`#RGB`, `#RRGGBB` or `#RRGGBBAA`, alpha last) and
 * are converted to ASS `&HAABBGGRR` form in the script.
 */
export interface AssStyleOptions {
  /** Style name written to the script and each event; default `Default`. */
  name?: string;
  /**
   * ASS font name resolved from the fonts directory, such as
   * `Vazirmatn ExtraBold` for preset weight 800.
   */
  fontName?: string;
  /** Font size in PlayRes pixels; default 76, the story block size. */
  fontSize?: number;
  /** Main text colour; default white `#FFFFFF`. */
  primaryColour?: string;
  /** Karaoke secondary colour, unused without karaoke; defaults to the primary. */
  secondaryColour?: string;
  /**
   * Outline colour, or the box fill when `borderStyle` is 3; default the
   * story band `rgba(9, 12, 17, 0.86)` from the story block stylesheet.
   */
  outlineColour?: string;
  /** Shadow colour; default semi-transparent black, as in story 01. */
  backColour?: string;
  /** Bold flag in the style line; default false (the font file carries the weight). */
  bold?: boolean;
  /** Border style: 1 outline around glyphs, 3 opaque box; default 3 (band). */
  borderStyle?: 1 | 3;
  /** Outline width, or box padding with `borderStyle` 3; default 20. */
  outline?: number;
  /** Shadow offset in PlayRes pixels; default 6. */
  shadow?: number;
  /** Numpad alignment 1 to 9; default 2 (bottom centre). */
  alignment?: number;
  /** Left margin in PlayRes pixels; default 90. */
  marginL?: number;
  /** Right margin in PlayRes pixels; default 90. */
  marginR?: number;
  /** Vertical margin in PlayRes pixels; default 165 (story 01 version 3). */
  marginV?: number;
  /**
   * ASS Encoding field of the style; default -1 (auto), which gives
   * Persian lines an RTL base direction. Encoding 1 forces the LTR base
   * that reversed colour-split Persian lines on story 01.
   */
  encoding?: number;
  /** Highlight tone colours by swatch name; defaults to {@link defaultHighlightColours}. */
  highlightColours?: Readonly<Record<string, string>>;
  /**
   * Remove trailing neutral punctuation (`.`, `!`, `?`, Arabic question
   * mark) from each group before rendering; default true.
   */
  stripTrailingPunctuation?: boolean;
}

/**
 * Script-level options for {@link buildAssScript}.
 */
export interface AssScriptOptions {
  /** Style settings; unset fields take the band defaults. */
  style?: AssStyleOptions;
  /** Script Info title; default `Cutroom captions`. */
  title?: string;
  /** Script width the style geometry is authored in; default 1080. */
  playResX?: number;
  /** Script height the style geometry is authored in; default 1920. */
  playResY?: number;
}

/** Default script width: the preset story format width. */
const DEFAULT_PLAY_RES_X = 1080;
/** Default script height: the preset story format height. */
const DEFAULT_PLAY_RES_Y = 1920;
/** Default script title. */
const DEFAULT_TITLE = 'Cutroom captions';
/** Default style name. */
const DEFAULT_STYLE_NAME = 'Default';
/** Default ASS font name for preset weight 800 from `assets/fonts/`. */
const DEFAULT_FONT_NAME = 'Vazirmatn ExtraBold';
/** Default font size in PlayRes pixels: the story block's 76 px. */
const DEFAULT_FONT_SIZE = 76;
/** Default primary colour: white text on the dark band. */
const DEFAULT_PRIMARY_COLOUR = '#FFFFFF';
/** Default box fill or outline colour: the story band rgba(9, 12, 17, 0.86). */
const DEFAULT_OUTLINE_COLOUR = '#090C11DB';
/** Default shadow colour: semi-transparent black, story 01 `&H70000000`. */
const DEFAULT_BACK_COLOUR = '#0000008C';
/** Default border style: 3, the opaque band box. */
const DEFAULT_BORDER_STYLE: 1 | 3 = 3;
/** Default outline width or box padding: story 01 `Above` style. */
const DEFAULT_OUTLINE = 20;
/** Default shadow offset: story 01 `Above` style. */
const DEFAULT_SHADOW = 6;
/** Default alignment: bottom centre, above the story bottom bar. */
const DEFAULT_ALIGNMENT = 2;
/** Default side margins: story 01 `Above` style. */
const DEFAULT_MARGIN_LR = 90;
/** Default vertical margin: below the signup card on story 01 version 3. */
const DEFAULT_MARGIN_V = 165;
/** Default Encoding: auto base direction, RTL for Persian (commit 3100552). */
const DEFAULT_ENCODING = -1;

/**
 * Trailing neutral punctuation removed from captions: period,
 * exclamation mark, Latin question mark and Arabic question mark
 * (U+061F). These take the wrong side of an RTL line under libass, so
 * story captions drop them and keep internal marks such as commas.
 */
const TRAILING_PUNCTUATION: ReadonlySet<string> = new Set(['.', '!', '?', '\u061F']);

/**
 * A fully resolved style: every default filled and every colour already
 * in ASS `&HAABBGGRR` form, ready to join into the Style line.
 */
interface ResolvedAssStyle {
  name: string;
  fontName: string;
  fontSize: number;
  primaryColour: string;
  secondaryColour: string;
  outlineColour: string;
  backColour: string;
  bold: boolean;
  borderStyle: 1 | 3;
  outline: number;
  shadow: number;
  alignment: number;
  marginL: number;
  marginR: number;
  marginV: number;
  encoding: number;
  highlightColours: Readonly<Record<string, string>>;
  stripTrailingPunctuation: boolean;
}

/**
 * One highlight phrase resolved to offsets in the stripped group text.
 */
interface ResolvedHighlight {
  start: number;
  end: number;
  tone?: string;
}

/**
 * Builds the CR-E1001 error every ASS input problem throws, following
 * the `dom.ts` precedent for caption text problems: a plain sentence
 * naming the offending value and the exact fix.
 *
 * @param message - What is wrong, in one sentence.
 * @param hint - The exact fix.
 * @param data - Structured detail for the finding.
 * @returns The error to throw.
 */
function assError(message: string, hint: string, data: Record<string, unknown>): CutroomError {
  return new CutroomError(finding('CR-E1001', { message, hint, data }));
}

/**
 * Converts a CSS hex colour to ASS `&HAABBGGRR` form (uppercase). A
 * `#RGB` shorthand doubles each nibble; `#RRGGBB` is opaque; in
 * `#RRGGBBAA` the CSS alpha byte (FF opaque) inverts to the ASS alpha
 * byte (00 opaque).
 *
 * @param value - Colour as supplied by the caller.
 * @param fieldName - Style field the colour came from, for the message.
 * @returns The ASS colour, for example `&H0088621B` for `#1B6288`.
 * @throws {CutroomError} CR-E1001 when the value is not CSS hex.
 */
function parseAssColour(value: string, fieldName: string): string {
  const match = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.exec(value);
  if (match === null) {
    throw assError(
      `Colour ${fieldName} must be CSS hex (#RGB, #RRGGBB or #RRGGBBAA); got "${value}".`,
      'Pass a hex colour such as #FFFFFF or #1B6288.',
      { field: fieldName, value },
    );
  }
  const hex = (match[1] ?? '').toUpperCase();
  let red: string;
  let green: string;
  let blue: string;
  let alpha = '00';
  if (hex.length === 3) {
    red = (hex[0] ?? '0') + (hex[0] ?? '0');
    green = (hex[1] ?? '0') + (hex[1] ?? '0');
    blue = (hex[2] ?? '0') + (hex[2] ?? '0');
  } else {
    red = hex.slice(0, 2);
    green = hex.slice(2, 4);
    blue = hex.slice(4, 6);
    if (hex.length === 8) {
      // CSS alpha FF means opaque; ASS alpha 00 means opaque.
      alpha = (255 - Number.parseInt(hex.slice(6, 8), 16))
        .toString(16)
        .toUpperCase()
        .padStart(2, '0');
    }
  }
  return `&H${alpha}${blue}${green}${red}`;
}

/**
 * Builds the inline `{\c&HBBGGRR&}` override tag for an ASS colour.
 * Inline colour tags carry no alpha in ASS, so the alpha byte of the
 * style colour is dropped and opacity stays a style-level choice.
 *
 * @param assColour - Colour in `&HAABBGGRR` form.
 * @returns The override tag, for example `{\c&HFFC87E&}`.
 */
function inlineColourTag(assColour: string): string {
  return `{\\c&H${assColour.slice(4)}&}`;
}

/**
 * Validates a style geometry value that must be a whole number at or
 * above `minimum`, failing with the field named so a preset author can
 * find the key to fix.
 *
 * @param value - Value as supplied.
 * @param fieldName - Style field the value came from.
 * @param minimum - Smallest allowed value (1 for sizes, 0 for offsets).
 * @returns The validated value.
 * @throws {CutroomError} CR-E1001 when the value is not a whole number
 *   at or above the minimum.
 */
function assInteger(value: number, fieldName: string, minimum: number): number {
  if (!Number.isInteger(value) || value < minimum) {
    throw assError(
      `ASS style ${fieldName} must be a whole number of at least ${String(minimum)}; got ${String(value)}.`,
      'Pass a whole number of PlayRes pixels.',
      { field: fieldName, value },
    );
  }
  return value;
}

/**
 * Validates text that lands on one ASS line inside a comma-separated
 * field (style name, font name): commas and line breaks would change
 * the field layout or inject script lines.
 *
 * @param value - Text as supplied.
 * @param fieldName - Field the text came from, for the message.
 * @throws {CutroomError} CR-E1001 when the text is empty or holds a
 *   comma or a line break.
 */
function assertAssFieldText(value: string, fieldName: string): void {
  if (value.length === 0 || value.includes(',') || value.includes('\n') || value.includes('\r')) {
    throw assError(
      `ASS ${fieldName} must be non-empty and hold no comma or line break; got "${value}".`,
      'Remove commas and line breaks from the value.',
      { field: fieldName, value },
    );
  }
}

/**
 * Fills every style default and converts colours, so the script writer
 * works on one complete style. A tone colour map that is supplied
 * replaces the defaults wholesale; every group highlight tone must then
 * exist in the map (checked per group in {@link eventText}).
 *
 * @param options - Style settings as supplied by the caller.
 * @returns The complete style with ASS colours.
 * @throws {CutroomError} CR-E1001 when a value is invalid.
 */
function resolveStyle(options: AssStyleOptions): ResolvedAssStyle {
  const name = options.name ?? DEFAULT_STYLE_NAME;
  assertAssFieldText(name, 'name');
  const fontName = options.fontName ?? DEFAULT_FONT_NAME;
  assertAssFieldText(fontName, 'fontName');
  const primaryColour = parseAssColour(
    options.primaryColour ?? DEFAULT_PRIMARY_COLOUR,
    'primaryColour',
  );
  const highlightInput = options.highlightColours ?? defaultHighlightColours;
  const highlightColours: Record<string, string> = {};
  for (const [tone, colour] of Object.entries(highlightInput)) {
    highlightColours[tone] = parseAssColour(colour, `highlightColours.${tone}`);
  }
  // Widened to number so the runtime check can reject values a typed
  // caller cannot express, such as a preset position value of 2.
  const borderStyleInput: number = options.borderStyle ?? DEFAULT_BORDER_STYLE;
  if (borderStyleInput !== 1 && borderStyleInput !== 3) {
    throw assError(
      `ASS style borderStyle must be 1 (outline) or 3 (box); got ${String(borderStyleInput)}.`,
      'Pass borderStyle 1 for an outline or 3 for the band box.',
      { field: 'borderStyle', value: borderStyleInput },
    );
  }
  const borderStyle: 1 | 3 = borderStyleInput === 1 ? 1 : 3;
  const alignment = options.alignment ?? DEFAULT_ALIGNMENT;
  if (!Number.isInteger(alignment) || alignment < 1 || alignment > 9) {
    throw assError(
      `ASS style alignment must be a whole number from 1 to 9; got ${String(alignment)}.`,
      'Pass a numpad alignment, such as 2 for bottom centre.',
      { field: 'alignment', value: alignment },
    );
  }
  const encoding = options.encoding ?? DEFAULT_ENCODING;
  if (!Number.isInteger(encoding)) {
    throw assError(
      `ASS style encoding must be a whole number; got ${String(encoding)}.`,
      'Pass -1 for auto base direction (RTL for Persian).',
      { field: 'encoding', value: encoding },
    );
  }
  return {
    name,
    fontName,
    fontSize: assInteger(options.fontSize ?? DEFAULT_FONT_SIZE, 'fontSize', 1),
    primaryColour,
    secondaryColour: parseAssColour(
      options.secondaryColour ?? DEFAULT_PRIMARY_COLOUR,
      'secondaryColour',
    ),
    outlineColour: parseAssColour(options.outlineColour ?? DEFAULT_OUTLINE_COLOUR, 'outlineColour'),
    backColour: parseAssColour(options.backColour ?? DEFAULT_BACK_COLOUR, 'backColour'),
    bold: options.bold ?? false,
    borderStyle,
    outline: assInteger(options.outline ?? DEFAULT_OUTLINE, 'outline', 0),
    shadow: assInteger(options.shadow ?? DEFAULT_SHADOW, 'shadow', 0),
    alignment,
    marginL: assInteger(options.marginL ?? DEFAULT_MARGIN_LR, 'marginL', 0),
    marginR: assInteger(options.marginR ?? DEFAULT_MARGIN_LR, 'marginR', 0),
    marginV: assInteger(options.marginV ?? DEFAULT_MARGIN_V, 'marginV', 0),
    encoding,
    highlightColours,
    stripTrailingPunctuation: options.stripTrailingPunctuation ?? true,
  };
}

/**
 * Joins a resolved style into its ASS Style line, in the V4+ field
 * order. Italic, underline, strikeout, scaling, spacing and angle stay
 * at their neutral values: the band style has no karaoke, rotation or
 * slant, and any of those belongs in a dedicated style, not a default.
 *
 * @param style - Complete style from {@link resolveStyle}.
 * @returns The `Style:` line, without a trailing newline.
 */
function styleLine(style: ResolvedAssStyle): string {
  const fields: string[] = [
    style.name,
    style.fontName,
    String(style.fontSize),
    style.primaryColour,
    style.secondaryColour,
    style.outlineColour,
    style.backColour,
    style.bold ? '1' : '0',
    '0',
    '0',
    '0',
    '100',
    '100',
    '0',
    '0',
    String(style.borderStyle),
    String(style.outline),
    String(style.shadow),
    String(style.alignment),
    String(style.marginL),
    String(style.marginR),
    String(style.marginV),
    String(style.encoding),
  ];
  return `Style: ${fields.join(',')}`;
}

/**
 * Formats a centisecond count as an ASS timestamp `H:MM:SS.cc`. ASS
 * times have centisecond precision, so frame times round to the nearest
 * centisecond; at 30 fps that shifts a boundary by at most half a
 * centisecond-step of 5 ms, well under half a frame, which keeps the
 * displayed frame exact.
 *
 * @param centiseconds - Time in whole centiseconds.
 * @returns The timestamp, for example `0:00:01.03`.
 */
function formatAssTime(centiseconds: number): string {
  const hours = Math.floor(centiseconds / 360_000);
  const minutes = Math.floor((centiseconds % 360_000) / 6_000);
  const seconds = Math.floor((centiseconds % 6_000) / 100);
  const hundredths = centiseconds % 100;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  const cc = String(hundredths).padStart(2, '0');
  return `${String(hours)}:${mm}:${ss}.${cc}`;
}

/**
 * Converts a frame to whole centiseconds at the timeline rate.
 *
 * @param frame - Frame to convert.
 * @param rate - Reel frame rate.
 * @returns Centiseconds, rounded to nearest.
 * @throws {CutroomError} CR-E1001 from `frameToSeconds` for an invalid
 *   frame or rate.
 */
function frameCentiseconds(frame: Frame, rate: Rate): number {
  return Math.round(frameToSeconds(frame, rate) * 100);
}

/**
 * Removes the trailing run of neutral punctuation from caption text:
 * periods, exclamation marks, Latin question marks and Arabic question
 * marks at the very end. Internal marks (commas between words, a
 * question mark before more words) stay, matching story 01 version 3.
 *
 * @param text - Caption text as chunked.
 * @returns The text without its trailing neutral punctuation run.
 */
export function stripTrailingCaptionPunctuation(text: string): string {
  let end = text.length;
  while (end > 0) {
    const char = text[end - 1];
    if (char === undefined || !TRAILING_PUNCTUATION.has(char)) {
      break;
    }
    end -= 1;
  }
  return text.slice(0, end);
}

/**
 * Escapes visible caption text for an ASS event: newlines become `\N`
 * hard breaks and braces are backslash-escaped so user text can never
 * open an override block. Other backslashes pass through, because ASS
 * only treats backslash specially before `N`, `{` and `}`.
 *
 * @param text - Visible text segment.
 * @returns The escaped ASS text.
 */
function escapeAssText(text: string): string {
  return text
    .replaceAll('\n', String.raw`\N`)
    .replaceAll('{', String.raw`\{`)
    .replaceAll('}', String.raw`\}`);
}

/**
 * Resolves one group's highlight phrases to spans in the stripped text,
 * failing clearly when a phrase is empty or absent: either would
 * silently colour the wrong words or nothing at all. A toned highlight
 * whose tone has no colour fails here too, while the group id is known.
 *
 * @param group - Timed group being rendered.
 * @param strippedText - Group text after trailing punctuation removal.
 * @param style - Resolved style with its tone colours.
 * @returns Highlight spans in stripped-text offsets, in group order.
 * @throws {CutroomError} CR-E1001 when a phrase is empty or absent, or
 *   a tone has no colour.
 */
function resolveHighlights(
  group: TimedCaptionGroup,
  strippedText: string,
  style: ResolvedAssStyle,
): ResolvedHighlight[] {
  const resolved: ResolvedHighlight[] = [];
  for (const highlight of group.highlights) {
    if (highlight.text.length === 0) {
      throw assError(
        `Caption highlight in segment "${group.segmentId}" is empty.`,
        'Set the highlight to a phrase that appears in the caption text, or remove it.',
        { segmentId: group.segmentId },
      );
    }
    if (highlight.tone !== undefined && style.highlightColours[highlight.tone] === undefined) {
      throw assError(
        `Caption highlight "${highlight.text}" in segment "${group.segmentId}" uses tone "${highlight.tone}", which has no colour in the ASS style.`,
        'Add the tone to the highlight colours, or use a known tone such as blue.',
        { segmentId: group.segmentId, phrase: highlight.text, tone: highlight.tone },
      );
    }
    const start = strippedText.indexOf(highlight.text);
    if (start < 0) {
      throw assError(
        `Caption highlight "${highlight.text}" does not appear in the caption text of segment "${group.segmentId}".`,
        'Set the highlight to a phrase that appears in the (punctuation-stripped) caption text, or remove it.',
        { segmentId: group.segmentId, phrase: highlight.text, text: strippedText },
      );
    }
    resolved.push({
      start,
      end: start + highlight.text.length,
      ...(highlight.tone === undefined ? {} : { tone: highlight.tone }),
    });
  }
  return resolved;
}

/**
 * Picks the inline colour tag for one text segment between highlight
 * boundaries: the narrowest toned highlight covering the whole segment
 * wins (so a word highlighted inside a phrase keeps its own colour),
 * with ties going to the later start, then the tone name. Deterministic
 * for identical inputs; toneless highlights never recolour.
 *
 * @param segmentStart - Segment start offset in the stripped text.
 * @param segmentEnd - Segment end offset, exclusive.
 * @param highlights - Resolved highlight spans of the group.
 * @param style - Resolved style with its tone colours.
 * @returns The `{\c}` tag to open, or null for the primary colour.
 */
function segmentColourTag(
  segmentStart: number,
  segmentEnd: number,
  highlights: readonly ResolvedHighlight[],
  style: ResolvedAssStyle,
): string | null {
  let best: ResolvedHighlight | undefined;
  for (const highlight of highlights) {
    if (highlight.tone === undefined) {
      continue;
    }
    if (highlight.start > segmentStart || highlight.end < segmentEnd) {
      continue;
    }
    if (best === undefined) {
      best = highlight;
      continue;
    }
    const bestTone = best.tone ?? '';
    const tone = highlight.tone ?? '';
    const highlightLength = highlight.end - highlight.start;
    const bestLength = best.end - best.start;
    if (
      highlightLength < bestLength ||
      (highlightLength === bestLength && highlight.start > best.start) ||
      (highlightLength === bestLength && highlight.start === best.start && tone < bestTone)
    ) {
      best = highlight;
    }
  }
  if (best?.tone === undefined) {
    return null;
  }
  const colour = style.highlightColours[best.tone];
  return colour === undefined ? null : inlineColourTag(colour);
}

/**
 * Builds the ASS event text of one group: trailing punctuation stripped
 * when the style asks for it, highlights painted as inline colour tags
 * over segments cut at every highlight boundary, and the primary colour
 * restored after the last coloured segment.
 *
 * @param group - Timed group being rendered.
 * @param style - Resolved style with its tone colours.
 * @returns The escaped event text field.
 * @throws {CutroomError} CR-E1001 when the text is empty after
 *   stripping, or a highlight cannot be resolved.
 */
function eventText(group: TimedCaptionGroup, style: ResolvedAssStyle): string {
  const stripped = style.stripTrailingPunctuation
    ? stripTrailingCaptionPunctuation(group.text)
    : group.text;
  if (stripped.trim().length === 0) {
    throw assError(
      `Caption group in segment "${group.segmentId}" has no visible text to render in ASS.`,
      'Give the caption group words, or remove the group.',
      { segmentId: group.segmentId, text: group.text },
    );
  }
  const highlights = resolveHighlights(group, stripped, style);
  if (highlights.length === 0) {
    return escapeAssText(stripped);
  }
  // Segments between every highlight boundary are wholly inside or
  // outside each highlight, so one tag per segment paints them exactly.
  const boundaries = new Set<number>([0, stripped.length]);
  for (const highlight of highlights) {
    boundaries.add(highlight.start);
    boundaries.add(highlight.end);
  }
  const offsets = [...boundaries].sort((left, right) => left - right);
  const resetTag = inlineColourTag(style.primaryColour);
  let text = '';
  let openTag: string | null = null;
  for (let index = 0; index < offsets.length - 1; index += 1) {
    const start = offsets[index] ?? 0;
    const end = offsets[index + 1] ?? 0;
    if (end <= start) {
      continue;
    }
    const tag = segmentColourTag(start, end, highlights, style);
    if (tag !== openTag) {
      text += tag ?? resetTag;
      openTag = tag;
    }
    text += escapeAssText(stripped.slice(start, end));
  }
  if (openTag !== null) {
    text += resetTag;
  }
  return text;
}

/**
 * Builds a complete ASS script from timed caption groups.
 *
 * Events keep input order (callers pass the segment-ordered output of
 * `timeCaptionGroups`); each event shows from its group range start to
 * its end at `rate`, rounded to centiseconds, with the end nudged one
 * centisecond past the start when rounding would empty the event at
 * very high rates. The script is deterministic for identical inputs.
 *
 * @param groups - Timed caption groups with frame ranges and highlights.
 * @param rate - Reel frame rate the group frames are expressed in.
 * @param options - Style and script-size overrides; see {@link AssStyleOptions}.
 * @returns The ASS script text, ending with a newline.
 * @throws {CutroomError} CR-E1001 when a style value, a colour, a group
 *   range or a highlight is invalid, or the rate is not a valid rate.
 */
export function buildAssScript(
  groups: readonly TimedCaptionGroup[],
  rate: Rate,
  options: AssScriptOptions = {},
): string {
  const style = resolveStyle(options.style ?? {});
  const playResX = assInteger(options.playResX ?? DEFAULT_PLAY_RES_X, 'playResX', 1);
  const playResY = assInteger(options.playResY ?? DEFAULT_PLAY_RES_Y, 'playResY', 1);
  const title = options.title ?? DEFAULT_TITLE;
  if (title.includes('\n') || title.includes('\r')) {
    throw assError(
      'ASS script title must hold no line break.',
      'Remove line breaks from the title.',
      { field: 'title', value: title },
    );
  }

  const lines: string[] = [
    '[Script Info]',
    `Title: ${title}`,
    'ScriptType: v4.00+',
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    `PlayResX: ${String(playResX)}`,
    `PlayResY: ${String(playResY)}`,
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    styleLine(style),
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  for (const group of groups) {
    if (group.range.end <= group.range.start) {
      throw assError(
        `Caption group in segment "${group.segmentId}" has an empty on-screen range (frames ${String(group.range.start)} to ${String(group.range.end)}).`,
        'Time the groups again so every group spans at least one frame.',
        { segmentId: group.segmentId, startFrame: group.range.start, endFrame: group.range.end },
      );
    }
    const startCs = frameCentiseconds(group.range.start, rate);
    let endCs = frameCentiseconds(group.range.end, rate);
    if (endCs <= startCs) {
      endCs = startCs + 1;
    }
    lines.push(
      `Dialogue: 0,${formatAssTime(startCs)},${formatAssTime(endCs)},${style.name},,0,0,0,,${eventText(group, style)}`,
    );
  }

  return `${lines.join('\n')}\n`;
}
