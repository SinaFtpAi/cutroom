import { finding } from '../findings.js';
import type { Finding } from '../findings.js';

/**
 * The `theme` extension point (`plan/architecture.md` section 19, D-42):
 * the app's look for one instance. Built in: default light and dark.
 * Contract test: contrast and right-to-left checks.
 */

/** Finding code for a theme that fails {@link validateTheme}. */
export const THEME_INVALID_CODE = 'CR-E9904';

/**
 * Design tokens every theme must ship (P14.09c): the surfaces the app
 * paints body text and interactive accents on. A theme extension may
 * add more tokens; these three are the contract the app relies on.
 */
export const REQUIRED_THEME_TOKENS = ['color.surface', 'color.text', 'color.accent'] as const;

/**
 * Languages written right to left whose themes must declare
 * `layout.direction: rtl`, so Persian and Arabic instances do not ship
 * a mirrored layout by accident (D-42). Base subtags only: `fa-IR`
 * counts through its `fa`.
 */
export const RTL_THEME_LANGUAGES = [
  'ar',
  'ckb',
  'dv',
  'fa',
  'he',
  'ps',
  'sd',
  'ug',
  'ur',
  'yi',
] as const;

/**
 * Parses one `#rrggbb` hex color into its channels.
 *
 * @param value - The token value.
 * @returns Red, green and blue in 0 to 1, or undefined when not hex.
 */
function parseHexColor(value: string): { red: number; green: number; blue: number } | undefined {
  const match = /^#([0-9a-f]{6})$/i.exec(value.trim());
  if (match === null) {
    return undefined;
  }
  const digits = match[1] ?? '';
  return {
    red: Number.parseInt(digits.slice(0, 2), 16) / 255,
    green: Number.parseInt(digits.slice(2, 4), 16) / 255,
    blue: Number.parseInt(digits.slice(4, 6), 16) / 255,
  };
}

/**
 * Linearizes one sRGB channel for the WCAG luminance formula.
 *
 * @param channel - Channel value in 0 to 1.
 * @returns The linearized channel.
 */
function linearized(channel: number): number {
  return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

/**
 * Computes the WCAG 2.x contrast ratio between two `#rrggbb` colors:
 * 1 for identical colors, 21 for black on white. Body text needs at
 * least 4.5 and large interactive accents at least 3 (WCAG AA).
 *
 * @param foreground - The foreground hex color.
 * @param background - The background hex color.
 * @returns The contrast ratio, or undefined when either is not hex.
 */
export function contrastRatio(foreground: string, background: string): number | undefined {
  const first = parseHexColor(foreground);
  const second = parseHexColor(background);
  if (first === undefined || second === undefined) {
    return undefined;
  }
  const luminance = (color: { red: number; green: number; blue: number }): number =>
    0.2126 * linearized(color.red) +
    0.7152 * linearized(color.green) +
    0.0722 * linearized(color.blue);
  const lighter = Math.max(luminance(first), luminance(second));
  const darker = Math.min(luminance(first), luminance(second));
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * One font family the theme ships, with its licence (OFL fonts only for
 * built-ins, constitution C6).
 */
export interface ThemeFont {
  family: string;
  /** Font files, relative to the extension package. */
  files: string[];
  licence: string;
}

/**
 * An app theme.
 */
export interface Theme {
  readonly name: string;
  mode: 'light' | 'dark';
  /** Design tokens by name, for example `color.surface` to `#ffffff`. */
  tokens: Readonly<Record<string, string>>;
  fonts: ThemeFont[];
  /** Logo file relative to the extension package, when the theme has one. */
  logo?: string;
  /** BCP 47 tag of the instance's default language, for example `fa` or `en`. */
  defaultLanguage: string;
}

/**
 * Validates one theme against the section 19 contract: the required
 * color tokens exist and parse as hex, body text reaches 4.5 contrast
 * on the surface and the accent reaches 3, every font names a licence
 * and at least one file, the default language is a valid BCP 47 tag,
 * and a right-to-left language declares `layout.direction: rtl`.
 * Returns findings instead of throwing so a host can show every
 * problem at once (C4).
 *
 * @param theme - The theme to check.
 * @returns One finding per problem; empty when the theme passes.
 */
export function validateTheme(theme: Theme): Finding[] {
  const findings: Finding[] = [];
  const problem = (message: string, hint: string): void => {
    findings.push(finding(THEME_INVALID_CODE, { message, hint }));
  };
  for (const token of REQUIRED_THEME_TOKENS) {
    const value = theme.tokens[token];
    if (value === undefined) {
      problem(
        `Theme ${theme.name} is missing the required token ${token}.`,
        `Add ${token} to the theme tokens in the theme extension.`,
      );
    } else if (parseHexColor(value) === undefined) {
      problem(
        `Theme token ${token} must be a #rrggbb hex color, got ${value}.`,
        `Set ${token} to a six digit hex color such as #111827.`,
      );
    }
  }
  const surface = theme.tokens['color.surface'];
  const text = theme.tokens['color.text'];
  const accent = theme.tokens['color.accent'];
  if (surface !== undefined && text !== undefined) {
    const ratio = contrastRatio(text, surface);
    if (ratio !== undefined && ratio < 4.5) {
      problem(
        `Theme ${theme.name} text on surface contrast is ${ratio.toFixed(2)}, below the 4.5 minimum.`,
        'Darken color.text or lighten color.surface until the ratio reaches 4.5.',
      );
    }
  }
  if (surface !== undefined && accent !== undefined) {
    const ratio = contrastRatio(accent, surface);
    if (ratio !== undefined && ratio < 3) {
      problem(
        `Theme ${theme.name} accent on surface contrast is ${ratio.toFixed(2)}, below the 3 minimum.`,
        'Strengthen color.accent until its ratio on color.surface reaches 3.',
      );
    }
  }
  for (const font of theme.fonts) {
    if (font.licence.trim().length === 0) {
      problem(
        `Theme font ${font.family} names no licence.`,
        'Set the font licence (for example OFL-1.1) in the theme fonts list.',
      );
    }
    if (font.files.length === 0) {
      problem(
        `Theme font ${font.family} ships no files.`,
        'Add the font files of the theme font to its files list.',
      );
    }
  }
  let baseLanguage = '';
  try {
    baseLanguage = (Intl.getCanonicalLocales(theme.defaultLanguage)[0] ?? '').split('-')[0] ?? '';
  } catch {
    problem(
      `Theme default language ${theme.defaultLanguage} is not a valid BCP 47 tag.`,
      'Set defaultLanguage to a BCP 47 tag such as en or fa.',
    );
  }
  const isRtl = (RTL_THEME_LANGUAGES as readonly string[]).includes(baseLanguage);
  const direction = theme.tokens['layout.direction'];
  if (isRtl && direction !== 'rtl') {
    problem(
      `Theme ${theme.name} defaults to the rtl language ${theme.defaultLanguage} but does not declare layout.direction: rtl.`,
      'Add the token layout.direction with value rtl to the theme tokens.',
    );
  }
  if (!isRtl && direction !== undefined && direction !== 'ltr' && direction !== 'rtl') {
    problem(
      `Theme token layout.direction must be rtl or ltr, got ${direction}.`,
      'Set layout.direction to rtl for right-to-left languages or ltr otherwise.',
    );
  }
  return findings;
}
