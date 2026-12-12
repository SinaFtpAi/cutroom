import { describe, expect, it } from 'vitest';

import { convertDigits } from '../src/index.js';

/**
 * Arabic-Indic digits for 1400 (U+0660..U+0669), the third digit system a
 * transcript can carry besides Latin and Persian digits.
 */
const ARABIC_INDIC_1400 = '\u0661\u0664\u0660\u0660';

/**
 * Unit tests for `convertDigits`: preset digit style for Persian captions.
 * Digits inside a Latin term are never touched; every other digit changes
 * system, and a thousands separator between digits is dropped.
 */
describe('convertDigits', () => {
  it('converts standalone Latin digits to Persian digits', () => {
    expect(convertDigits('سال 1400 بود', 'persian')).toBe('سال ۱۴۰۰ بود');
  });

  it('converts Arabic-Indic digits to Persian digits', () => {
    expect(convertDigits(`سال ${ARABIC_INDIC_1400} بود`, 'persian')).toBe('سال ۱۴۰۰ بود');
  });

  it('converts Persian digits to Latin digits', () => {
    expect(convertDigits('سال ۱۴۰۰ بود', 'latin')).toBe('سال 1400 بود');
  });

  it('converts Arabic-Indic digits to Latin digits', () => {
    expect(convertDigits(`سال ${ARABIC_INDIC_1400} بود`, 'latin')).toBe('سال 1400 بود');
  });

  it('keeps digits already in the target style unchanged', () => {
    expect(convertDigits('سال ۱۴۰۰ بود', 'persian')).toBe('سال ۱۴۰۰ بود');
    expect(convertDigits('سال 1400 بود', 'latin')).toBe('سال 1400 بود');
  });

  it('never touches digits glued to Latin letters', () => {
    const text = 'از SQLite3 و COVID19 استفاده می\u200Cکنم';
    expect(convertDigits(text, 'persian')).toBe(text);
    expect(convertDigits(text, 'latin')).toBe(text);
  });

  it('never touches a version number after a Latin word', () => {
    const text = 'نسخه Windows 11 آماده است';
    expect(convertDigits(text, 'persian')).toBe(text);
    expect(convertDigits(text, 'latin')).toBe(text);
  });

  it('never touches digits attached to single Latin letters', () => {
    expect(convertDigits('ویدیوی 4K را ببین', 'persian')).toBe('ویدیوی 4K را ببین');
    expect(convertDigits('رزولوشن 1080p است', 'persian')).toBe('رزولوشن 1080p است');
  });

  it('converts digits separated from a Latin word by Persian words', () => {
    expect(convertDigits('Docker نسخه 24 آماده است', 'persian')).toBe('Docker نسخه ۲۴ آماده است');
  });

  it('converts a standalone decimal number digit by digit', () => {
    expect(convertDigits('عدد 3.14 است', 'persian')).toBe('عدد ۳.۱۴ است');
    expect(convertDigits('عدد ۳.۱۴ است', 'latin')).toBe('عدد 3.14 است');
  });

  it('drops a Latin thousands comma between digits when converting', () => {
    expect(convertDigits('۱۴۰۰ نفر آمدند و 1,400 نفر رفتند', 'persian')).toBe(
      '۱۴۰۰ نفر آمدند و ۱۴۰۰ نفر رفتند',
    );
    expect(convertDigits('1,400 نفر آمدند', 'latin')).toBe('1400 نفر آمدند');
  });

  it('drops the Persian thousands separator between digits when converting', () => {
    expect(convertDigits('قیمت ۱\u066C۴۰۰ تومان است', 'persian')).toBe('قیمت ۱۴۰۰ تومان است');
    expect(convertDigits('قیمت ۱\u066C۴۰۰ تومان است', 'latin')).toBe('قیمت 1400 تومان است');
  });

  it('converts a thousands quantity after a Latin word as a Persian quantity', () => {
    // Docker is a Latin term, but 1,000 with its grouping comma is a
    // quantity of users, not part of the term or a version number, so the
    // digits convert and the separator drops in both styles.
    expect(convertDigits('Docker 1,000 کاربر دارد', 'persian')).toBe('Docker ۱۰۰۰ کاربر دارد');
    expect(convertDigits('Docker 1,000 کاربر دارد', 'latin')).toBe('Docker 1000 کاربر دارد');
    expect(convertDigits('قیمت 1\u066C000 تومان است', 'persian')).toBe('قیمت ۱۰۰۰ تومان است');
  });

  it('protects a dotted version number after a Latin word', () => {
    const text = 'نسخه Python 3.12 آماده است';
    expect(convertDigits(text, 'persian')).toBe(text);
    expect(convertDigits(text, 'latin')).toBe(text);
  });

  it('keeps commas that are not between digits', () => {
    expect(convertDigits('سلام, دنیا', 'persian')).toBe('سلام, دنیا');
    expect(convertDigits('سال ۱۴۰۰, میلادی', 'latin')).toBe('سال 1400, میلادی');
  });

  it('leaves text without digits unchanged in both styles', () => {
    const text = 'من Docker را دارم';
    expect(convertDigits(text, 'persian')).toBe(text);
    expect(convertDigits(text, 'latin')).toBe(text);
  });

  it('returns an empty string for empty input', () => {
    expect(convertDigits('', 'persian')).toBe('');
    expect(convertDigits('', 'latin')).toBe('');
  });
});
