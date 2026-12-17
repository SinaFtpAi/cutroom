import type { CutwrightExtension, Theme } from '@cutwright/extension-api';

/**
 * Sample `theme` extension (P14.09d): one light theme with the three
 * required tokens at passing WCAG contrast (text on surface above
 * 4.5, accent above 3), an OFL font named with its licence, and a
 * config-overridable default language. A right-to-left default
 * language also needs `layout.direction: rtl`; see `validateTheme`
 * in `@cutwright/extension-api` for the full contract check.
 */

/**
 * The sample theme's tokens.
 */
export const sampleThemeTokens: Theme['tokens'] = {
  'color.surface': '#ffffff',
  'color.text': '#111827',
  'color.accent': '#1d4ed8',
  'layout.direction': 'ltr',
};

/**
 * Builds the sample theme, optionally for another default language.
 *
 * @param defaultLanguage - BCP 47 tag; `en` unless config says otherwise.
 * @returns The theme.
 */
export function createSampleTheme(defaultLanguage = 'en'): Theme {
  const tokens: Record<string, string> = { ...sampleThemeTokens };
  // An RTL default language must declare its direction (D-42), so the
  // sample flips the token instead of shipping a mirrored layout.
  const baseLanguage = defaultLanguage.split('-')[0] ?? defaultLanguage;
  if (['ar', 'ckb', 'dv', 'fa', 'he', 'ps', 'sd', 'ug', 'ur', 'yi'].includes(baseLanguage)) {
    tokens['layout.direction'] = 'rtl';
  }
  return {
    name: 'sample-light',
    mode: 'light',
    tokens,
    fonts: [
      {
        family: 'Sample Sans',
        files: ['fonts/sample-sans.woff2'],
        licence: 'OFL-1.1',
      },
    ],
    defaultLanguage,
  };
}

/**
 * The extension module shape the loader imports.
 */
export const extension: CutwrightExtension = {
  name: '@cutwright/sample-theme',
  points: ['theme'],
  register(api) {
    const language = api.context.config.defaultLanguage;
    api.register(
      'theme',
      createSampleTheme(typeof language === 'string' && language.length > 0 ? language : 'en'),
    );
  },
};
