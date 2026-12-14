import { describe, expect, it } from 'vitest';

import {
  APP_LANGUAGES,
  catalogues,
  findMissingKeys,
  formatDate,
  formatNumber,
  languageDirection,
  languageLocale,
  resolveLanguage,
  translate,
} from '../src/i18n/messages.js';

/**
 * Message catalogue and language rules for the app shell (task P10.01):
 * every string goes through the `en` and `fa` catalogues, a key missing
 * in either fails CI here, and direction, digits and dates follow the
 * user's language.
 */
describe('message catalogues', () => {
  it('ships English and Persian', () => {
    expect(APP_LANGUAGES).toEqual(['en', 'fa']);
  });

  it('has no key missing in either catalogue', () => {
    expect(findMissingKeys(catalogues.en, catalogues.fa)).toEqual([]);
    expect(findMissingKeys(catalogues.fa, catalogues.en)).toEqual([]);
  });

  it('reports a deliberately missing key on both sides', () => {
    expect(findMissingKeys({ only: 'x' }, {})).toEqual(['only']);
    expect(findMissingKeys({}, { only: 'x' })).toEqual(['only']);
  });

  it('translates a key in both languages, with no dash characters', () => {
    const english = translate('en', 'inbox.emptyTitle');
    const persian = translate('fa', 'inbox.emptyTitle');
    expect(english).toBe('Your inbox is empty.');
    expect(persian).not.toBe(english);
    expect(english).not.toMatch(/[—–]/u);
    expect(persian).not.toMatch(/[—–]/u);
  });

  it('covers every shell string in Persian', () => {
    const requiredKeys = [
      'app.title',
      'auth.signInTitle',
      'auth.email',
      'auth.password',
      'auth.submit',
      'auth.signOut',
      'inbox.emptyTitle',
      'inbox.emptyBody',
      'inbox.title',
      'connection.connected',
      'connection.reconnecting',
      'connection.offline',
      'common.loading',
      'language.en',
      'language.fa',
    ] as const;
    for (const key of requiredKeys) {
      expect(translate('fa', key), `fa catalogue has ${key}`).not.toBe(key);
      expect(translate('en', key), `en catalogue has ${key}`).not.toBe(key);
    }
  });
});

describe('language direction, locale, digits and dates', () => {
  it('is left-to-right for English and right-to-left for Persian', () => {
    expect(languageDirection('en')).toBe('ltr');
    expect(languageDirection('fa')).toBe('rtl');
  });

  it('maps each language to its locale', () => {
    expect(languageLocale('en')).toBe('en-US');
    expect(languageLocale('fa')).toBe('fa-IR');
  });

  it('formats numbers with Persian digits in Persian', () => {
    expect(formatNumber(1400, 'fa')).toContain('۱۴۰۰');
    expect(formatNumber(1400, 'en')).toContain('1,400');
  });

  it('formats a date in the language', () => {
    const date = new Date('2026-12-14T00:00:00.000Z');
    expect(formatDate(date, 'en')).not.toBe(formatDate(date, 'fa'));
    // Persian uses Persian digits (and the Persian calendar).
    expect(formatDate(date, 'fa')).toMatch(/[۰-۹]/u);
  });
});

describe('resolveLanguage', () => {
  it('prefers a valid user choice over the instance default', () => {
    expect(resolveLanguage('fa', 'en')).toBe('fa');
    expect(resolveLanguage('en', 'fa')).toBe('en');
  });

  it('falls back to the instance default, then English', () => {
    expect(resolveLanguage(undefined, 'fa')).toBe('fa');
    expect(resolveLanguage('de', 'fa')).toBe('fa');
    expect(resolveLanguage(undefined, undefined)).toBe('en');
    expect(resolveLanguage('de', 'de')).toBe('en');
  });
});
