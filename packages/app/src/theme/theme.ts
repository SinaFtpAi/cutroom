import { z } from 'zod';

/**
 * The theme system (task P10.01, F-145): a neutral default theme from
 * the design spec, and an instance theme that overrides tokens, fonts
 * and logo by name, with no code change. The resolved theme becomes
 * CSS variables on the document root ({@link themeCssVariables}), and
 * the logo is an image whose source the instance chooses.
 */

/**
 * The colour tokens a theme may override. Adding a token here is the
 * one place a new design token is named.
 */
export const ThemeTokensSchema = z
  .strictObject({
    background: z.string().min(1),
    surface: z.string().min(1),
    text: z.string().min(1),
    muted: z.string().min(1),
    primary: z.string().min(1),
    onPrimary: z.string().min(1),
    border: z.string().min(1),
    danger: z.string().min(1),
  })
  .describe('Colour tokens of a theme.');

/**
 * Inferred colour token set.
 */
export type ThemeTokens = z.infer<typeof ThemeTokensSchema>;

/**
 * The font stacks a theme may override.
 */
export const ThemeFontsSchema = z
  .strictObject({
    sans: z.string().min(1),
    mono: z.string().min(1),
  })
  .describe('Font stacks of a theme.');

/**
 * Inferred font stacks.
 */
export type ThemeFonts = z.infer<typeof ThemeFontsSchema>;

/**
 * The logo a theme shows: an image source and its alt text.
 */
export const ThemeLogoSchema = z
  .strictObject({
    src: z.string().min(1),
    alt: z.string().min(1),
  })
  .describe('Logo of a theme.');

/**
 * Inferred theme logo.
 */
export type ThemeLogo = z.infer<typeof ThemeLogoSchema>;

/**
 * A whole theme, as one schema so an instance payload is parsed at
 * the boundary instead of trusted field by field.
 */
export const ThemeSchema = z
  .strictObject({
    name: z.string().min(1),
    tokens: ThemeTokensSchema,
    fonts: ThemeFontsSchema,
    logo: ThemeLogoSchema,
  })
  .describe('A whole app theme.');

/**
 * Inferred theme type.
 */
export type Theme = z.infer<typeof ThemeSchema>;

/**
 * The partial theme an instance sends: any token, font or logo field
 * it names replaces the default, the rest stays default.
 */
/**
 * A partial token set where an absent field (or an explicit
 * `undefined` from zod's partial output) means "keep the default".
 * The `| undefined` fields are required by `exactOptionalPropertyTypes`.
 */
export type ThemeTokenOverrides = { [K in keyof ThemeTokens]?: ThemeTokens[K] | undefined };

/**
 * A partial font set; see {@link ThemeTokenOverrides}.
 */
export type ThemeFontOverrides = { [K in keyof ThemeFonts]?: ThemeFonts[K] | undefined };

/**
 * A partial logo; see {@link ThemeTokenOverrides}.
 */
export type ThemeLogoOverrides = { [K in keyof ThemeLogo]?: ThemeLogo[K] | undefined };

export interface ThemeOverrides {
  tokens?: ThemeTokenOverrides | undefined;
  fonts?: ThemeFontOverrides | undefined;
  logo?: ThemeLogoOverrides | undefined;
}

/**
 * Boundary schema for {@link ThemeOverrides}: every field optional,
 * unknown keys rejected so a typoed instance theme fails loudly
 * instead of being silently ignored.
 */
const ThemeOverridesSchema = z
  .strictObject({
    tokens: ThemeTokensSchema.partial().optional(),
    fonts: ThemeFontsSchema.partial().optional(),
    logo: ThemeLogoSchema.partial().optional(),
  })
  .describe('Partial theme overrides from an instance.');

/**
 * The neutral default theme, using the P10.00 design spec section 2
 * token values: every text pair meets WCAG AA contrast and the
 * primary token doubles as the focus ring (3:1 on the page canvas).
 * Colours are plain hex so an instance override is a data change,
 * never a code change.
 */
export const defaultTheme: Theme = {
  name: 'default',
  tokens: {
    background: '#f7f8fa',
    surface: '#ffffff',
    text: '#171a20',
    muted: '#525c6b',
    primary: '#2456c8',
    onPrimary: '#ffffff',
    border: '#d5dbe4',
    danger: '#b3261e',
  },
  fonts: {
    sans: 'system-ui, -apple-system, "Segoe UI", sans-serif',
    mono: 'ui-monospace, "SF Mono", Menlo, monospace',
  },
  logo: { src: '/logo.svg', alt: 'Cutwright' },
};

/**
 * Parses an instance theme payload at the boundary.
 *
 * @param value - The unknown payload from the server.
 * @returns The typed partial overrides (`{}` for no payload).
 * @throws {Error} Naming the theme as the problem when the payload
 * does not match the schema, so the caller can fall back to the
 * default theme and show a finding instead of a broken layout.
 */
export function parseThemeOverrides(value: unknown): ThemeOverrides {
  if (value === undefined) {
    return {};
  }
  const parsed = ThemeOverridesSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error('The instance theme is invalid: check its tokens, fonts and logo.');
  }
  return parsed.data;
}

/**
 * The theme to show: the default theme with the instance overrides
 * applied field by field.
 *
 * @param overrides - The instance's partial theme, if any.
 * @returns The resolved whole theme.
 */
export function resolveTheme(overrides: ThemeOverrides = {}): Theme {
  const tokens = overrides.tokens;
  const fonts = overrides.fonts;
  const logo = overrides.logo;
  return {
    name:
      tokens === undefined && fonts === undefined && logo === undefined
        ? defaultTheme.name
        : 'instance',
    // Each field is picked explicitly (with the default as fallback)
    // because an override field may be present-but-undefined, which a
    // spread would copy over the default.
    tokens: {
      background: tokens?.background ?? defaultTheme.tokens.background,
      surface: tokens?.surface ?? defaultTheme.tokens.surface,
      text: tokens?.text ?? defaultTheme.tokens.text,
      muted: tokens?.muted ?? defaultTheme.tokens.muted,
      primary: tokens?.primary ?? defaultTheme.tokens.primary,
      onPrimary: tokens?.onPrimary ?? defaultTheme.tokens.onPrimary,
      border: tokens?.border ?? defaultTheme.tokens.border,
      danger: tokens?.danger ?? defaultTheme.tokens.danger,
    },
    fonts: {
      sans: fonts?.sans ?? defaultTheme.fonts.sans,
      mono: fonts?.mono ?? defaultTheme.fonts.mono,
    },
    logo: {
      src: logo?.src ?? defaultTheme.logo.src,
      alt: logo?.alt ?? defaultTheme.logo.alt,
    },
  };
}

/**
 * The CSS variables for a theme, applied to the document root so a
 * theme change is a value change, never a rebuild.
 *
 * @param theme - The resolved theme.
 * @returns Variable name (for example `--cutwright-primary`) to value.
 */
export function themeCssVariables(theme: Theme): Readonly<Record<string, string>> {
  return {
    '--cutwright-background': theme.tokens.background,
    '--cutwright-surface': theme.tokens.surface,
    '--cutwright-text': theme.tokens.text,
    '--cutwright-muted': theme.tokens.muted,
    '--cutwright-primary': theme.tokens.primary,
    '--cutwright-on-primary': theme.tokens.onPrimary,
    '--cutwright-border': theme.tokens.border,
    '--cutwright-danger': theme.tokens.danger,
    '--cutwright-font-sans': theme.fonts.sans,
    '--cutwright-font-mono': theme.fonts.mono,
  };
}
