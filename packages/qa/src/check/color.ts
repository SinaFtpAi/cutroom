/**
 * Small sRGB colour helpers for the contrast audit (task P7.01). The
 * browser reports computed colours as `rgb(...)` or `rgba(...)`
 * strings; contrast follows the WCAG 2 relative luminance formula, and
 * the body/large threshold matches WCAG AA.
 */

/** One parsed sRGB colour with channels in 0 to 255 and alpha in 0 to 1. */
export interface Rgba {
  /** Red channel 0 to 255. */
  r: number;
  /** Green channel 0 to 255. */
  g: number;
  /** Blue channel 0 to 255. */
  b: number;
  /** Alpha 0 (transparent) to 1 (opaque). */
  a: number;
}

/** CSS rgb/rgba colour string produced by `getComputedStyle`. */
const RGB_PATTERN =
  /^rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*,\s*(\d+(?:\.\d+)?))?\s*\)$/i;

/**
 * Parses one computed CSS `rgb()` or `rgba()` colour string. Unknown
 * or malformed strings return a fully transparent black so callers
 * never throw on a browser value outside the expected form.
 *
 * @param value - CSS colour string from computed style.
 * @returns The parsed colour.
 */
export function parseCssColor(value: string): Rgba {
  const match = RGB_PATTERN.exec(value.trim());
  if (match === null) {
    return { r: 0, g: 0, b: 0, a: 0 };
  }
  const clampChannel = (raw: string | undefined): number =>
    Math.min(255, Math.max(0, Number(raw ?? 0)));
  const alpha = match[4] === undefined ? 1 : Number(match[4]);
  return {
    r: clampChannel(match[1]),
    g: clampChannel(match[2]),
    b: clampChannel(match[3]),
    a: Number.isFinite(alpha) ? Math.min(1, Math.max(0, alpha)) : 1,
  };
}

/**
 * Composites a possibly translucent foreground colour over an opaque
 * background colour using the standard source-over rule.
 *
 * @param foreground - Top colour.
 * @param background - Opaque bottom colour.
 * @returns The opaque composited colour.
 */
export function compositeOver(foreground: Rgba, background: Rgba): Rgba {
  const alpha = foreground.a;
  return {
    r: foreground.r * alpha + background.r * (1 - alpha),
    g: foreground.g * alpha + background.g * (1 - alpha),
    b: foreground.b * alpha + background.b * (1 - alpha),
    a: 1,
  };
}

/**
 * Computes the WCAG relative luminance of one opaque sRGB colour.
 *
 * @param color - Opaque colour.
 * @returns Relative luminance 0 (black) to 1 (white).
 */
export function relativeLuminance(color: Rgba): number {
  const linearize = (channel: number): number => {
    const normalized = channel / 255;
    return normalized <= 0.03928 ? normalized / 12.92 : Math.pow((normalized + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * linearize(color.r) + 0.7152 * linearize(color.g) + 0.0722 * linearize(color.b);
}

/**
 * Computes the WCAG contrast ratio between two opaque colours.
 *
 * @param first - First opaque colour.
 * @param second - Second opaque colour.
 * @returns Contrast ratio from 1 (same colour) to 21 (black on white).
 */
export function contrastRatio(first: Rgba, second: Rgba): number {
  const firstLuminance = relativeLuminance(first);
  const secondLuminance = relativeLuminance(second);
  const lighter = Math.max(firstLuminance, secondLuminance);
  const darker = Math.min(firstLuminance, secondLuminance);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Returns the WCAG AA minimum contrast ratio for one text style: 4.5
 * for body sizes, 3.0 for large text (24 px or more, or 18.66 px or
 * more at bold weight 700+). A body-size caption therefore always
 * needs 4.5.
 *
 * @param fontSizePx - Computed font size in CSS pixels.
 * @param fontWeight - Computed font weight.
 * @returns The minimum contrast ratio required.
 */
export function minimumContrastRatio(fontSizePx: number, fontWeight: number): number {
  const isLarge = fontSizePx >= 24 || (fontSizePx >= 18.66 && fontWeight >= 700);
  return isLarge ? 3 : 4.5;
}
