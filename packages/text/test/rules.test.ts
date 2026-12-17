import { FINDINGS } from '@cutwright/core';
import { describe, expect, it } from 'vitest';

import type { Finding } from '@cutwright/core';

import {
  EM_EN_DASH_CODE,
  LATIN_RUN_SPLIT_CODE,
  THOUSANDS_SEPARATOR_CODE,
  lintPersianText,
  persianFinding,
} from '../src/index.js';

/**
 * Runs `body` with one finding code temporarily registered in the core
 * registry, then restores the registry exactly as it was. This proves the
 * registered path of `persianFinding` before Root registers these codes.
 *
 * @param code - Finding code to register for the duration of `body`.
 * @param title - Registry title the body should observe.
 * @param hint - Registry hint the body should observe.
 * @param body - Assertions to run while the code is registered.
 */
function withRegisteredCode(code: string, title: string, hint: string, body: () => void): void {
  const original = FINDINGS[code];
  FINDINGS[code] = { severity: 'error', title, hint };
  try {
    body();
  } finally {
    if (original === undefined) {
      Reflect.deleteProperty(FINDINGS, code);
    } else {
      FINDINGS[code] = original;
    }
  }
}

/**
 * Runs `body` with one finding code temporarily removed from the core
 * registry, then restores the registry exactly as it was. This proves
 * the fallback path of `persianFinding` regardless of whether Root has
 * registered the code yet: once registered (as on the P3 lane) the
 * registry entry wins by default and its hint wording differs from the
 * local fallback, so the fallback tests must remove it first.
 *
 * @param code - Finding code to remove for the duration of `body`.
 * @param body - Assertions to run while the code is unregistered.
 */
function withUnregisteredCode(code: string, body: () => void): void {
  const original = FINDINGS[code];
  Reflect.deleteProperty(FINDINGS, code);
  try {
    body();
  } finally {
    if (original !== undefined) {
      FINDINGS[code] = original;
    }
  }
}

/**
 * Unit tests for the Persian lint rules and the local finding helper:
 * thousands separators in Persian numbers, em and en dashes, and Latin
 * runs a highlight would split.
 */
describe('lintPersianText', () => {
  it('exports the three P3.03 finding codes', () => {
    expect(THOUSANDS_SEPARATOR_CODE).toBe('CR-E5201');
    expect(EM_EN_DASH_CODE).toBe('CR-E5202');
    expect(LATIN_RUN_SPLIT_CODE).toBe('CR-W5203');
  });

  it('flags the Persian thousands separator inside a Persian number', () => {
    const findings = lintPersianText('قیمت ۱\u066C۴۰۰ تومان است');
    expect(findings.map((finding) => finding.code)).toEqual(['CR-E5201']);
    expect(findings[0]?.severity).toBe('error');
    expect(findings[0]?.message).toContain('۱\u066C۴۰۰');
    expect(findings[0]?.docs).toBe('docs/findings/CR-E5201.md');
  });

  it('flags a Latin comma used as a separator inside a Persian number', () => {
    const findings = lintPersianText('قیمت ۱,۴۰۰ تومان است');
    expect(findings.map((finding) => finding.code)).toEqual(['CR-E5201']);
  });

  it('flags a mixed digit Persian number with a thousands separator', () => {
    const findings = lintPersianText('قیمت 1\u066C۴۰۰ تومان است');
    expect(findings.map((finding) => finding.code)).toEqual(['CR-E5201']);
  });

  it('reports a number with several separators only once', () => {
    const findings = lintPersianText('عدد ۱\u066C۴۰۰\u066C۰۰۰ است');
    expect(findings.map((finding) => finding.code)).toEqual(['CR-E5201']);
  });

  it('does not flag a Latin thousands comma in a Latin number', () => {
    expect(lintPersianText('قیمت 1,400 تومان است')).toEqual([]);
  });

  it('does not flag decimal points or separators at digit edges', () => {
    expect(lintPersianText('عدد ۳.۱۴ است')).toEqual([]);
    expect(lintPersianText('عدد \u066C۱۴۰۰ تومان')).toEqual([]);
    expect(lintPersianText('عدد ۱۴۰۰\u066C تومان')).toEqual([]);
  });

  it('flags an em dash with its own message', () => {
    const findings = lintPersianText('این خط است \u2014 ادامه دارد');
    expect(findings.map((finding) => finding.code)).toEqual(['CR-E5202']);
    expect(findings[0]?.message).toContain('Em dash');
    expect(findings[0]?.severity).toBe('error');
    expect(findings[0]?.docs).toBe('docs/findings/CR-E5202.md');
  });

  it('flags an en dash with its own message', () => {
    const findings = lintPersianText('بازه ۱۴۰۰\u201314۰۱ است');
    expect(findings.map((finding) => finding.code)).toEqual(['CR-E5202']);
    expect(findings[0]?.message).toContain('En dash');
  });

  it('flags every dash occurrence in text order', () => {
    const findings = lintPersianText('الف\u2014ب\u2013ج');
    expect(findings.map((finding) => finding.code)).toEqual(['CR-E5202', 'CR-E5202']);
    expect(findings[0]?.message).toContain('Em dash');
    expect(findings[1]?.message).toContain('En dash');
  });

  it('does not flag a hyphen-minus or a minus sign', () => {
    expect(lintPersianText('عدد ۳-۴ و علامت \u2212 است')).toEqual([]);
  });

  it('keeps the dash ban on by default and turns only it off when asked', () => {
    expect(lintPersianText('این خط \u2014 ادامه دارد')).toHaveLength(1);
    expect(lintPersianText('این خط \u2014 ادامه دارد', { banDashes: false })).toEqual([]);
    // The option turns off the dash rule only; other rules still fire.
    const findings = lintPersianText('قیمت ۱\u066C۴۰۰ \u2014 تومان', { banDashes: false });
    expect(findings.map((finding) => finding.code)).toEqual([THOUSANDS_SEPARATOR_CODE]);
  });

  it('warns when a highlight covers only part of a Latin run', () => {
    const text = 'من skill Superpowers را دوست دارم';
    const start = text.indexOf('Superpowers');
    const findings = lintPersianText(text, {
      highlights: [{ start, end: start + 'Superpowers'.length, tone: 'blue' }],
    });
    expect(findings.map((finding) => finding.code)).toEqual(['CR-W5203']);
    expect(findings[0]?.severity).toBe('warning');
    expect(findings[0]?.message).toContain('skill Superpowers');
    expect(findings[0]?.docs).toBe('docs/findings/CR-W5203.md');
  });

  it('does not warn when a highlight covers the whole Latin run', () => {
    const text = 'من skill Superpowers را دوست دارم';
    const start = text.indexOf('skill');
    const findings = lintPersianText(text, {
      highlights: [{ start, end: start + 'skill Superpowers'.length }],
    });
    expect(findings).toEqual([]);
  });

  it('does not warn when a highlight extends beyond the whole Latin run', () => {
    const text = 'من skill Superpowers را دوست دارم';
    const findings = lintPersianText(text, { highlights: [{ start: 0, end: text.length }] });
    expect(findings).toEqual([]);
  });

  it('warns once per partial highlight inside a Latin run', () => {
    const text = 'من hard code را دارم';
    const findings = lintPersianText(text, {
      highlights: [
        { start: text.indexOf('hard'), end: text.indexOf('hard') + 2 },
        { start: text.indexOf('code'), end: text.indexOf('code') + 2 },
      ],
    });
    expect(findings.map((finding) => finding.code)).toEqual(['CR-W5203', 'CR-W5203']);
  });

  it('does not warn for a highlight on Persian text only', () => {
    const text = 'نسخه\u200Cی قدیمی را دارم';
    const start = text.indexOf('قدیمی');
    expect(lintPersianText(text, { highlights: [{ start, end: start + 5 }] })).toEqual([]);
  });

  it('returns findings in thousands, dash, then split order', () => {
    const text = 'قیمت ۱\u066C۴۰۰ \u2014 skill Superpowers است';
    const start = text.indexOf('Superpowers');
    const codes = lintPersianText(text, {
      highlights: [{ start, end: start + 'Superpowers'.length }],
    }).map((finding) => finding.code);
    expect(codes).toEqual(['CR-E5201', 'CR-E5202', 'CR-W5203']);
  });

  it('adds file, line, column and key path from the caller location', () => {
    const findings = lintPersianText('قیمت ۱\u066C۴۰۰ تومان است', {
      location: { file: 'captions.yaml', line: 10, keyPath: 'captions[2]' },
    });
    const location = findings[0]?.location;
    expect(location?.file).toBe('captions.yaml');
    expect(location?.keyPath).toBe('captions[2]');
    expect(location?.line).toBe(10);
    const separatorIndex = 'قیمت ۱\u066C۴۰۰ تومان است'.indexOf('\u066C');
    expect(location?.column).toBe(separatorIndex + 1);
  });

  it('advances the line for findings on later lines of multiline text', () => {
    const findings = lintPersianText('خط اول\nخط دوم \u2014 ادامه', {
      location: { file: 'captions.yaml', line: 3 },
    });
    expect(findings[0]?.location?.line).toBe(4);
    expect(findings[0]?.location?.column).toBe(8);
  });

  it('keeps a caller location without a line and still sets the column', () => {
    const findings = lintPersianText('الف \u2014 ب', {
      location: { file: 'captions.yaml', keyPath: 'title' },
    });
    expect(findings[0]?.location?.line).toBeUndefined();
    expect(findings[0]?.location?.column).toBe(5);
  });

  it('returns no findings for clean Persian text', () => {
    expect(lintPersianText('سلام Docker دنیا ۱۴۰۰ است؟')).toEqual([]);
    expect(lintPersianText('', undefined)).toEqual([]);
  });
});

/**
 * Unit tests for `persianFinding`, the local helper that uses the core
 * registry once Root registers the P3.03 codes and falls back to local
 * defaults until then.
 */
describe('persianFinding', () => {
  it('falls back to local defaults while the code is unregistered', () => {
    withUnregisteredCode('CR-W5203', () => {
      const made: Finding = persianFinding('CR-W5203');
      expect(made.code).toBe('CR-W5203');
      expect(made.severity).toBe('warning');
      expect(made.message).toBe('Highlight splits a Latin run');
      expect(made.hint).toContain('Latin run');
      expect(made.docs).toBe('docs/findings/CR-W5203.md');
    });
  });

  it('honours every override in the fallback path', () => {
    withUnregisteredCode('CR-E5201', () => {
      const made = persianFinding('CR-E5201', {
        severity: 'info',
        message: 'Custom message.',
        hint: 'Custom hint.',
        docs: 'docs/custom.md',
        location: { file: 'captions.yaml', line: 7 },
        data: { match: '۱\u066C۴۰۰' },
      });
      expect(made).toEqual({
        code: 'CR-E5201',
        severity: 'info',
        message: 'Custom message.',
        hint: 'Custom hint.',
        docs: 'docs/custom.md',
        location: { file: 'captions.yaml', line: 7 },
        data: { match: '۱\u066C۴۰۰' },
      });
    });
  });

  it('uses the registry entry once the code is registered', () => {
    withRegisteredCode('CR-E5202', 'Registered dash title', 'Registered dash hint.', () => {
      const made = persianFinding('CR-E5202');
      expect(made.severity).toBe('error');
      expect(made.message).toBe('Registered dash title');
      expect(made.hint).toBe('Registered dash hint.');
      expect(made.docs).toBe('docs/findings/CR-E5202.md');
    });
  });

  it('keeps per-occurrence overrides over the registry defaults', () => {
    withRegisteredCode('CR-E5202', 'Registered dash title', 'Registered dash hint.', () => {
      const made = persianFinding('CR-E5202', { message: 'This em dash is wrong.' });
      expect(made.message).toBe('This em dash is wrong.');
      expect(made.hint).toBe('Registered dash hint.');
    });
  });

  it('lint findings use the registered hint once the code exists', () => {
    withRegisteredCode('CR-E5201', 'Registered title', 'Registered hint.', () => {
      const findings = lintPersianText('قیمت ۱\u066C۴۰۰ تومان است');
      expect(findings[0]?.hint).toBe('Registered hint.');
      expect(findings[0]?.message).toContain('۱\u066C۴۰۰');
    });
  });
});
