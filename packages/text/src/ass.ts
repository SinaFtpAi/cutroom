import { CutroomError, finding, frameToSeconds } from '@cutroom/core';

import type { Frame, Rate } from '@cutroom/core';

import type { HighlightSpan } from './bidi.js';
import { bidiRuns } from './bidi.js';
import type { TimedCaptionGroup } from './caption-times.js';
import { resolveHighlightPhrases } from './highlight-phrase.js';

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
 * line stays in logical order under libass shaping. Every Latin run
 * from `bidiRuns` is wrapped in Unicode direction isolates (LRI/PDI),
 * the ASS equivalent of the DOM engine's `<bdi>`: verified through
 * ffmpeg/libass renders, isolation keeps a Persian suffix attached to
 * its own Latin word (`agent plan‌ت` parks the suffix beside `plan`)
 * instead of merging the split runs and parking it beside `agent`.
 *
 * This module only writes the script text. Building the ffmpeg filter
 * stays with the caller through `@cutroom/media` (`subtitles` or `ass`
 * with `fontsdir` pointing at `assets/fonts`), because `media` and
 * `text` share a package tier and may not import each other
 * (architecture section 2). Output is deterministic: fixed field
 * order, no clock, no randomness (constitution C3).
 *
 * This file runs over the usual length guide because style resolution,
 * timestamp formatting, text escaping and highlight painting are one
 * contract: they share the resolved style and highlight span types,
 * and splitting them would scatter one script format across files
 * (the same reason `chunk.ts` gives for its length).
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
   * ASS Encoding field of the style; one of the meaningful values -1
   * (auto), 0 or 1, with -1 the default. Auto gives Persian lines an
   * RTL base direction. Encoding 1 forces the LTR base that reversed
   * colour-split Persian lines on story 01. Other integers are
   * rejected, because libass does not document a fallback for them.
   */
  encoding?: -1 | 0 | 1;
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
/** Default shadow colour: semi-transparent black, story 01 `&H70000000` (CSS alpha 8F). */
const DEFAULT_BACK_COLOUR = '#0000008F';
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
const DEFAULT_ENCODING: -1 | 0 | 1 = -1;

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
  encoding: -1 | 0 | 1;
  highlightColours: Readonly<Record<string, string>>;
  stripTrailingPunctuation: boolean;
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
 * Validates the border style: 1 is an outline around glyphs, 3 is the
 * opaque band box. The input is widened to number so the runtime check
 * can reject values a typed caller cannot express, such as a preset
 * value of 2.
 *
 * @param value - Border style as supplied.
 * @returns The validated border style.
 * @throws {CutroomError} CR-E1001 when the value is not 1 or 3.
 */
function assBorderStyle(value: number): 1 | 3 {
  if (value !== 1 && value !== 3) {
    throw assError(
      `ASS style borderStyle must be 1 (outline) or 3 (box); got ${String(value)}.`,
      'Pass borderStyle 1 for an outline or 3 for the band box.',
      { field: 'borderStyle', value },
    );
  }
  return value === 1 ? 1 : 3;
}

/**
 * Validates the numpad alignment, a whole number from 1 to 9.
 *
 * @param value - Alignment as supplied.
 * @returns The validated alignment.
 * @throws {CutroomError} CR-E1001 when the value is out of range.
 */
function assAlignment(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 9) {
    throw assError(
      `ASS style alignment must be a whole number from 1 to 9; got ${String(value)}.`,
      'Pass a numpad alignment, such as 2 for bottom centre.',
      { field: 'alignment', value },
    );
  }
  return value;
}

/**
 * Validates the Encoding field. Only -1 (auto), 0 and 1 have meaning
 * in ASS; libass documents no fallback for other integers, so they are
 * rejected instead of being passed through silently. The input is
 * widened to number so the check can reject untyped preset values.
 *
 * @param value - Encoding as supplied.
 * @returns The validated encoding.
 * @throws {CutroomError} CR-E1001 when the value is not -1, 0 or 1.
 */
function assEncoding(value: number): -1 | 0 | 1 {
  if (value !== -1 && value !== 0 && value !== 1) {
    throw assError(
      `ASS style encoding must be -1, 0 or 1; got ${String(value)}.`,
      'Pass -1 for auto base direction (RTL for Persian), 0, or 1.',
      { field: 'encoding', value },
    );
  }
  return value;
}

/**
 * Fills every style default and converts colours, so the script writer
 * works on one complete style. A tone colour map that is supplied
 * replaces the defaults wholesale; every group highlight tone must then
 * exist in the map (checked per group in {@link eventText}). This
 * function stays the one place defaults are filled per field; the
 * range checks live in the small validators above so each field reads
 * on one line here.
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
  const borderStyle = assBorderStyle(options.borderStyle ?? DEFAULT_BORDER_STYLE);
  const alignment = assAlignment(options.alignment ?? DEFAULT_ALIGNMENT);
  const encoding = assEncoding(options.encoding ?? DEFAULT_ENCODING);
  return {
    name,
    fontName,
    fontSize: assInteger(options.fontSize ?? DEFAULT_FONT_SIZE, 'fontSize', 1),
    primaryColour,
    // Unset secondary follows the resolved primary, so a custom primary
    // never silently keeps the default white secondary.
    secondaryColour:
      options.secondaryColour === undefined
        ? primaryColour
        : parseAssColour(options.secondaryColour, 'secondaryColour'),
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
 * times have only centisecond precision, so {@link frameCentiseconds}
 * chooses each boundary; this formatter just renders the count.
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
 * Converts a frame boundary to the ASS centisecond timestamp that
 * switches at exactly that frame: the largest whole centisecond at or
 * before the frame's own sample time. That timestamp is after the
 * previous frame's sample whenever one exists in between, so a rendered
 * frame before the boundary still shows the old caption and the
 * boundary frame shows the new one. Rounding to nearest would break
 * this at 30 fps, where frame 2 (66.7 ms) rounds to 70 ms and the old
 * caption persists one frame late. Exact BigInt arithmetic keeps a
 * boundary that lands exactly on a centisecond from flooring a hair
 * below it through float error.
 *
 * @param frame - Boundary frame to convert.
 * @param rate - Reel frame rate.
 * @param segmentId - Segment owning the boundary, for the error message.
 * @returns Centiseconds, at or before the frame's sample time.
 * @throws {CutroomError} CR-E1001 from `frameToSeconds` for an invalid
 *   frame or rate, and when no centisecond timestamp lies after the
 *   previous frame's sample and at or before this frame's sample (any
 *   rate above 100 fps has such frames, for example frame 1 at 240 fps).
 */
function frameCentiseconds(frame: Frame, rate: Rate, segmentId: string): number {
  // Validation only: the exact value below comes from integer arithmetic.
  frameToSeconds(frame, rate);
  const frameBigInt = BigInt(frame);
  const rateNumerator = BigInt(rate.num);
  const rateDenominator = BigInt(rate.den);
  const candidate = (frameBigInt * rateDenominator * 100n) / rateNumerator;
  const previousFrameCentiseconds = (frameBigInt - 1n) * rateDenominator * 100n;
  if (candidate * rateNumerator <= previousFrameCentiseconds) {
    throw assError(
      `Caption group in segment "${segmentId}" has a boundary at frame ${String(frame)} that no ASS centisecond timestamp can represent at rate ${String(rate.num)}/${String(rate.den)}: no whole centisecond lies after frame ${String(frame - 1)} and at or before frame ${String(frame)}.`,
      'Use a frame rate of 100 fps or below for ASS captions, or move the group boundary to a frame a centisecond timestamp can represent.',
      {
        segmentId,
        frame,
        rateNum: rate.num,
        rateDen: rate.den,
        field: 'timestamp',
      },
    );
  }
  return Number(candidate);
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
 * Word joiner (U+2060) written after a literal backslash that must not
 * pair with the following character. libass treats a backslash before
 * `N`, `n` or `h` as a hard break, a soft break or a hard space, and
 * before `{` as an escaped brace, so a trailing backslash would eat
 * the `{` of the colour tag printed after its segment. Doubling the
 * backslash does not help: verified by rendering through ffmpeg
 * `subtitles` with libass, `\\N` still breaks after a literal
 * backslash. A word joiner instead keeps the following character
 * plain and, unlike a zero width space, offers no line break point;
 * it renders at zero width in the pinned Vazirmatn font.
 */
const BACKSLASH_SEPARATOR = '\u2060';

/**
 * Left-to-right isolate (U+2066) and pop direction isolate (U+2069)
 * wrapped around every Latin run from `bidiRuns`, the direction
 * controls libass honours for the DOM engine's `<bdi>` isolation.
 * Verified by rendering through ffmpeg/libass: without them a split
 * Latin sequence merges back into one run under FriBidi and a Persian
 * suffix lands beside the sequence's first word instead of its own.
 */
const LTR_ISOLATE_START = '\u2066';
/** Pop direction isolate (U+2069), closing {@link LTR_ISOLATE_START}. */
const LTR_ISOLATE_END = '\u2069';

/**
 * Escapes visible caption text for an ASS event.
 *
 * Newlines become `\N` hard breaks and braces are backslash-escaped so
 * user text can never open an override block. A literal backslash
 * keeps its glyph, except that libass would reinterpret `\N`, `\n`
 * and `\h` as break or space codes and a segment-final backslash
 * would escape the opening brace of the next colour tag, so those
 * backslashes gain a {@link BACKSLASH_SEPARATOR} word joiner. A
 * backslash before any other character (including an escaped brace,
 * handled by the brace rule) passes through alone, as libass renders
 * it literally. A backslash at the very end of a segment always gains
 * the separator, because the caller may print a tag or more text
 * right after the segment.
 *
 * @param text - Visible text segment.
 * @returns The escaped ASS text.
 */
function escapeAssText(text: string): string {
  // Code points, not UTF-16 units, so surrogate pairs stay together,
  // matching `splitCodePoints` in bidi.ts.
  const chars: string[] = [];
  for (const char of text) {
    chars.push(char);
  }
  let escaped = '';
  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index] ?? '';
    if (char === '\n') {
      escaped += String.raw`\N`;
    } else if (char === '\r') {
      // A raw carriage return would split the Dialogue line itself.
      escaped += String.raw`\N`;
      if (chars[index + 1] === '\n') {
        index += 1;
      }
    } else if (char === '{') {
      escaped += String.raw`\{`;
    } else if (char === '}') {
      escaped += String.raw`\}`;
    } else if (char === '\\') {
      escaped += '\\';
      const next = chars[index + 1];
      if (next === undefined || next === 'N' || next === 'n' || next === 'h') {
        escaped += BACKSLASH_SEPARATOR;
      }
    } else {
      escaped += char;
    }
  }
  return escaped;
}

/**
 * Resolves one group's highlight phrases to spans in the original group
 * text through the shared {@link resolveHighlightPhrases} helper, so
 * this engine and the DOM engine fail and consume repeated phrases the
 * same way. Resolution runs against the original text, not the
 * punctuation-stripped text the event finally shows: a highlight ending
 * in the stripped period (`دنیا.` in `سلام دنیا.`) is authored against
 * what the writer typed, and {@link eventText} clips its span to the
 * retained text afterwards. The tone check stays here, run by the
 * helper between its empty and absent checks, because only this module
 * knows the style colours. A toned highlight whose tone has no colour
 * fails while the group id is known.
 *
 * @param group - Timed group being rendered.
 * @param sourceText - Group text as authored, before stripping.
 * @param style - Resolved style with its tone colours.
 * @returns Highlight spans in authored-text offsets, in group order.
 * @throws {CutroomError} CR-E1001 when a phrase is empty or absent, or
 *   a tone has no colour.
 */
function resolveHighlights(
  group: TimedCaptionGroup,
  sourceText: string,
  style: ResolvedAssStyle,
): HighlightSpan[] {
  return resolveHighlightPhrases(sourceText, group.highlights, {
    place: `the caption text of segment "${group.segmentId}"`,
    data: { segmentId: group.segmentId },
    validate: (highlight) => {
      if (highlight.tone !== undefined && style.highlightColours[highlight.tone] === undefined) {
        throw assError(
          `Caption highlight "${highlight.text}" in segment "${group.segmentId}" uses tone "${highlight.tone}", which has no colour in the ASS style.`,
          'Add the tone to the highlight colours, or use a known tone such as blue.',
          { segmentId: group.segmentId, phrase: highlight.text, tone: highlight.tone },
        );
      }
    },
  });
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
  highlights: readonly HighlightSpan[],
  style: ResolvedAssStyle,
): string | null {
  let best: HighlightSpan | undefined;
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
 * when the style asks for it, highlights resolved against the authored
 * text and clipped to what stripping retained, every Latin bidi run
 * direction-isolated, and the primary colour restored after the last
 * coloured segment.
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
  // Clip authored spans to the retained text: a highlight ending in the
  // stripped punctuation keeps its retained part, and one lying wholly
  // in the stripped run has nothing left to colour and drops out.
  const highlights: HighlightSpan[] = [];
  for (const span of resolveHighlights(group, group.text, style)) {
    const clippedEnd = Math.min(span.end, stripped.length);
    if (clippedEnd > span.start) {
      highlights.push({
        start: span.start,
        end: clippedEnd,
        ...(span.tone === undefined ? {} : { tone: span.tone }),
      });
    }
  }
  // Segments between every highlight and Latin-run boundary are wholly
  // inside or outside each highlight and each run, so one colour tag
  // and one pair of direction isolates paint them exactly.
  const boundaries = new Set<number>([0, stripped.length]);
  for (const highlight of highlights) {
    boundaries.add(highlight.start);
    boundaries.add(highlight.end);
  }
  const ltrRunStarts = new Set<number>();
  const ltrRunEnds = new Set<number>();
  for (const run of bidiRuns(stripped, highlights)) {
    if (run.dir === 'ltr') {
      boundaries.add(run.start);
      boundaries.add(run.end);
      ltrRunStarts.add(run.start);
      ltrRunEnds.add(run.end);
    }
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
    // Direction isolates sit inside the colour tag (override blocks are
    // not text to the bidi algorithm) and around the run's own text.
    if (ltrRunStarts.has(start)) {
      text += LTR_ISOLATE_START;
    }
    text += escapeAssText(stripped.slice(start, end));
    if (ltrRunEnds.has(end)) {
      text += LTR_ISOLATE_END;
    }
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
 * its end at `rate`, with both boundaries placed by
 * {@link frameCentiseconds} so the switch lands on the exact frame. A
 * boundary no centisecond timestamp can represent fails the build
 * instead of silently showing a frame late. The script is
 * deterministic for identical inputs.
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
    const startCs = frameCentiseconds(group.range.start, rate, group.segmentId);
    const endCs = frameCentiseconds(group.range.end, rate, group.segmentId);
    lines.push(
      `Dialogue: 0,${formatAssTime(startCs)},${formatAssTime(endCs)},${style.name},,0,0,0,,${eventText(group, style)}`,
    );
  }

  return `${lines.join('\n')}\n`;
}
