import { describe, expect, it } from 'vitest';

import {
  ScriptFileSchema,
  ScriptLineIdSchema,
  ScriptLineSchema,
  expandScriptLines,
  normalizeScriptEntries,
} from '../src/script.js';

/**
 * Tests for the `script.yaml` schema (task P4.01): numbered spoken lines
 * with ids, text, an optional flag, and optional split parts. Legacy
 * plain-string scripts (the `examples/reel-min/script.yaml` shape) stay
 * valid and receive positional ids when normalized, so existing edits do
 * not break when the matcher starts reading scripts through this schema.
 */
describe('ScriptFileSchema (P4.01)', () => {
  it('accepts legacy plain-string lines', () => {
    const parsed = ScriptFileSchema.parse([
      'This is the first line of the minimal reel script.',
      'This is the second line of the minimal reel script.',
    ]);
    expect(parsed).toHaveLength(2);
    expect(normalizeScriptEntries(parsed)).toEqual([
      { id: '1', text: 'This is the first line of the minimal reel script.' },
      { id: '2', text: 'This is the second line of the minimal reel script.' },
    ]);
  });

  it('accepts object lines with ids, text and the optional flag', () => {
    const parsed = ScriptFileSchema.parse([
      { id: '1', text: 'اینجوری سایتمو بیست برابر سریع‌تر کردم.' },
      { id: '1B', text: 'سایتم قبلا ثانیه‌ای ۷۰ تا صفحه جواب می‌داد.', optional: true },
      { id: '2', text: 'سایتم رو یه سرور ارزونه، یه هسته CPU و دو گیگ رم.' },
    ]);
    const lines = normalizeScriptEntries(parsed);
    expect(lines[0]).toEqual({ id: '1', text: 'اینجوری سایتمو بیست برابر سریع‌تر کردم.' });
    expect(lines[1]).toEqual({
      id: '1B',
      text: 'سایتم قبلا ثانیه‌ای ۷۰ تا صفحه جواب می‌داد.',
      optional: true,
    });
    // exactOptionalPropertyTypes: an absent optional stays absent, never undefined.
    expect(Object.hasOwn(lines[2] ?? {}, 'optional')).toBe(false);
    expect(Object.hasOwn(lines[2] ?? {}, 'parts')).toBe(false);
  });

  it('accepts a numeric line id like the takepick loader does', () => {
    // YAML reads an unquoted `- id: 1` as a number; the schema keeps it as
    // the text id "1" (whole, nonnegative numbers only) instead of
    // failing with a generic type error.
    expect(ScriptLineIdSchema.parse(1)).toBe('1');
    expect(ScriptLineIdSchema.parse(0)).toBe('0');
    expect(() => ScriptLineIdSchema.parse(-1)).toThrow();
    expect(() => ScriptLineIdSchema.parse(1.5)).toThrow();
    const parsed = ScriptFileSchema.parse([{ id: 7, text: 'هفتمین خط' }]);
    expect(normalizeScriptEntries(parsed)[0]).toEqual({ id: '7', text: 'هفتمین خط' });
  });

  it('accepts a merged line id such as 3+4 and expands it to a picker-compatible id', () => {
    // A merged pair the creator says in one breath is written as one
    // entry (3+4) in the script; expansion normalizes it to the
    // letters-only picker id 3plus4 so the takepick loader, clip names
    // and choices can address it, with both components preserved.
    expect(ScriptLineIdSchema.parse('3+4')).toBe('3+4');
    const parsed = ScriptFileSchema.parse([
      { id: '3+4', text: 'یه تست گرفتم. نسخه‌ی جدید هزار و چهارصد تا.' },
      { id: '5', text: 'خط پنجم' },
    ]);
    expect(expandScriptLines(normalizeScriptEntries(parsed))).toEqual([
      { id: '3plus4', text: 'یه تست گرفتم. نسخه‌ی جدید هزار و چهارصد تا.' },
      { id: '5', text: 'خط پنجم' },
    ]);
    expect(
      expandScriptLines(
        normalizeScriptEntries(ScriptFileSchema.parse([{ id: '3+4+5', text: 'سه خط در یک نفس' }])),
      )[0]?.id,
    ).toBe('3plus4plus5');
    // Separate 3 and 4 entries stay valid too (the matcher splits
    // their shared breath at the boundary word).
    expect(
      ScriptFileSchema.parse([
        { id: '3', text: 'یه تست گرفتم.' },
        { id: '4', text: 'نسخه‌ی جدید هزار و چهارصد تا.' },
      ]),
    ).toHaveLength(2);
    // A merged id colliding with an explicit picker id after
    // normalization is rejected by the uniqueness check.
    expect(() =>
      ScriptFileSchema.parse([
        { id: '3+4', text: 'merged' },
        { id: '3plus4', text: 'explicit' },
      ]),
    ).toThrow();
    expect(() => ScriptLineIdSchema.parse('3++4')).toThrow();
  });

  it('expands split parts after the whole line, marked optional by default', () => {
    // Reel 15 line 17: one whole take, or the two parts 17a and 17b. The
    // picker offers all three lines and the owner leaves 17 out when the
    // parts are picked instead (hand-fixed takes.yaml intro).
    const lines = normalizeScriptEntries(
      ScriptFileSchema.parse([
        {
          id: '17',
          text: 'Discord هم داره اپ دسکتاپش رو از Electron می‌بره رو Rust.',
          parts: [
            { id: '17a', text: 'Discord هم داره اپ دسکتاپش رو از Electron ریرایت می‌کنه به Rust.' },
            { id: '17b', text: 'CTOش هم می‌گه نسخه‌ی جدیدش تقریبا همون لحظه باز می‌شه.' },
          ],
        },
      ]),
    );
    expect(expandScriptLines(lines)).toEqual([
      { id: '17', text: 'Discord هم داره اپ دسکتاپش رو از Electron می‌بره رو Rust.' },
      {
        id: '17a',
        text: 'Discord هم داره اپ دسکتاپش رو از Electron ریرایت می‌کنه به Rust.',
        optional: true,
      },
      { id: '17b', text: 'CTOش هم می‌گه نسخه‌ی جدیدش تقریبا همون لحظه باز می‌شه.', optional: true },
    ]);
  });

  it('keeps an explicit optional flag on a split part', () => {
    const lines = expandScriptLines([
      {
        id: '17',
        text: 'whole line',
        parts: [
          { id: '17a', text: 'first part', optional: false },
          { id: '17b', text: 'second part' },
        ],
      },
    ]);
    expect(lines[1]).toEqual({ id: '17a', text: 'first part', optional: false });
    expect(lines[2]).toEqual({ id: '17b', text: 'second part', optional: true });
  });

  it('leaves lines without parts untouched when expanding', () => {
    const lines = normalizeScriptEntries(
      ScriptFileSchema.parse(['one spoken line', { id: '9', text: 'نهمین خط' }]),
    );
    expect(expandScriptLines(lines)).toEqual(lines);
  });

  it('rejects empty scripts, blank text and malformed ids', () => {
    expect(() => ScriptFileSchema.parse([])).toThrow();
    expect(() => ScriptFileSchema.parse(['   '])).toThrow();
    expect(() => ScriptLineSchema.parse({ id: '1', text: '  ' })).toThrow();
    expect(() => ScriptLineIdSchema.parse('line 1')).toThrow();
    expect(() => ScriptLineIdSchema.parse('line-1')).toThrow();
    expect(() => ScriptLineIdSchema.parse('')).toThrow();
    expect(() => ScriptLineIdSchema.parse('+3')).toThrow();
    expect(() => ScriptLineIdSchema.parse('3+')).toThrow();
  });

  it('rejects a split part list with fewer than two parts', () => {
    expect(() =>
      ScriptFileSchema.parse([
        { id: '17', text: 'whole', parts: [{ id: '17a', text: 'only part' }] },
      ]),
    ).toThrow();
  });

  it('rejects unknown keys on a line', () => {
    expect(() => ScriptLineSchema.parse({ id: '1', text: 'line', note: 'extra' })).toThrow();
  });

  it('rejects duplicate expanded ids across lines and parts', () => {
    expect(() =>
      ScriptFileSchema.parse([
        { id: '1', text: 'first' },
        { id: '1', text: 'second' },
      ]),
    ).toThrow();
    expect(() =>
      ScriptFileSchema.parse([
        {
          id: '17',
          text: 'whole',
          parts: [
            { id: '18', text: 'part' },
            { id: '18', text: 'part' },
          ],
        },
      ]),
    ).toThrow();
    expect(() =>
      ScriptFileSchema.parse([
        { id: '17a', text: 'own line' },
        {
          id: '17',
          text: 'whole',
          parts: [
            { id: '17a', text: 'part a' },
            { id: '17b', text: 'part b' },
          ],
        },
      ]),
    ).toThrow();
  });

  it('rejects a string line whose positional id collides with an explicit id', () => {
    // The first entry would be normalized to id "1", taken by the second.
    expect(() =>
      ScriptFileSchema.parse(['spoken line', { id: '1', text: 'explicit line' }]),
    ).toThrow();
  });
});
