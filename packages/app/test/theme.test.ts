import { describe, expect, it } from 'vitest';

import {
  defaultTheme,
  parseThemeOverrides,
  resolveTheme,
  themeCssVariables,
} from '../src/theme/theme.js';

/**
 * Theme system for the app shell (task P10.01): the default theme comes
 * from the design spec, and an instance theme overrides tokens, fonts
 * and logo without code changes.
 */
describe('default theme', () => {
  it('defines every token, font and a logo', () => {
    expect(defaultTheme.tokens.background).not.toBe('');
    expect(defaultTheme.tokens.primary).not.toBe('');
    expect(defaultTheme.fonts.sans).not.toBe('');
    expect(defaultTheme.logo.src).not.toBe('');
    expect(defaultTheme.logo.alt).not.toBe('');
  });
});

describe('resolveTheme', () => {
  it('returns the default theme when there are no overrides', () => {
    expect(resolveTheme()).toEqual(defaultTheme);
    expect(resolveTheme({})).toEqual(defaultTheme);
  });

  it('applies an instance override to tokens, fonts and logo only', () => {
    const theme = resolveTheme({
      tokens: { primary: '#b91c1c', background: '#fff7ed' },
      fonts: { sans: 'Test Sans, sans-serif' },
      logo: { src: '/instance-logo.svg', alt: 'Instance logo' },
    });
    expect(theme.tokens.primary).toBe('#b91c1c');
    expect(theme.tokens.background).toBe('#fff7ed');
    // Tokens the instance does not name keep their default values.
    expect(theme.tokens.text).toBe(defaultTheme.tokens.text);
    expect(theme.fonts.sans).toBe('Test Sans, sans-serif');
    expect(theme.fonts.mono).toBe(defaultTheme.fonts.mono);
    expect(theme.logo).toEqual({ src: '/instance-logo.svg', alt: 'Instance logo' });
  });

  it('keeps the default logo alt when only the source is overridden', () => {
    expect(resolveTheme({ logo: { src: '/x.svg' } }).logo.alt).toBe(defaultTheme.logo.alt);
  });
});

describe('parseThemeOverrides', () => {
  it('accepts the partial shape an instance sends', () => {
    expect(parseThemeOverrides({ tokens: { danger: '#991b1b' } })).toEqual({
      tokens: { danger: '#991b1b' },
    });
    expect(parseThemeOverrides(undefined)).toEqual({});
  });

  it('rejects a token of the wrong type and unknown keys', () => {
    expect(() => parseThemeOverrides({ tokens: { primary: 42 } })).toThrow(/theme/u);
    expect(() => parseThemeOverrides({ unknown: true })).toThrow(/theme/u);
  });
});

describe('themeCssVariables', () => {
  it('turns an overridden theme into CSS variables the app applies', () => {
    const variables = themeCssVariables(
      resolveTheme({ tokens: { primary: '#b91c1c' }, logo: { src: '/logo.svg' } }),
    );
    expect(variables['--cutwright-primary']).toBe('#b91c1c');
    expect(variables['--cutwright-background']).toBe(defaultTheme.tokens.background);
    expect(variables['--cutwright-font-sans']).toBe(defaultTheme.fonts.sans);
  });
});
