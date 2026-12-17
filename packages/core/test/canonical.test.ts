import { describe, expect, it } from 'vitest';

import { CutwrightError, canonicalJson } from '../src/index.js';

/**
 * Runs a canonicalisation expected to fail and returns the thrown
 * {@link CutwrightError}, so each rejection test can assert one exact code.
 *
 * @param run - The call expected to throw.
 * @returns The caught error, typed for assertions.
 */
function catchCutwrightError(run: () => unknown): CutwrightError {
  let caughtError: unknown = null;
  try {
    run();
  } catch (error) {
    caughtError = error;
  }
  expect(caughtError).toBeInstanceOf(CutwrightError);
  if (!(caughtError instanceof CutwrightError)) {
    throw new Error('expected a CutwrightError');
  }
  return caughtError;
}

describe('canonicalJson', () => {
  it('sorts object keys and writes no whitespace', () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
    expect(canonicalJson({ z: { d: 4, c: 3 }, a: [3, 2, 1] })).toBe(
      '{"a":[3,2,1],"z":{"c":3,"d":4}}',
    );
  });

  it('sorts keys lexicographically, not numerically or by locale', () => {
    // Lexicographic order puts "10" before "2"; locale order would differ.
    expect(canonicalJson({ '2': 'two', '10': 'ten', '': 'empty', a: 'letter' })).toBe(
      '{"":"empty","10":"ten","2":"two","a":"letter"}',
    );
  });

  it('preserves array order, which is part of the value', () => {
    expect(canonicalJson([3, 1, 2])).toBe('[3,1,2]');
    expect(canonicalJson(['b', 'a'])).toBe('["b","a"]');
  });

  it('drops undefined object values at every depth', () => {
    expect(canonicalJson({ keep: 1, drop: undefined })).toBe('{"keep":1}');
    expect(canonicalJson({ nested: { drop: undefined, keep: true }, gone: undefined })).toBe(
      '{"nested":{"keep":true}}',
    );
  });

  it('writes numbers in shortest round-trip form', () => {
    expect(canonicalJson(1.0)).toBe('1');
    expect(canonicalJson(1.5)).toBe('1.5');
    expect(canonicalJson(-0)).toBe('0');
    expect(canonicalJson(0.1)).toBe('0.1');
    expect(canonicalJson(1e21)).toBe('1e+21');
    expect(canonicalJson({ value: 123456789 })).toBe('{"value":123456789}');
  });

  it('writes strings, booleans and null as JSON', () => {
    expect(canonicalJson('plain')).toBe('"plain"');
    expect(canonicalJson('with "quote" and\nnewline')).toBe('"with \\"quote\\" and\\nnewline"');
    expect(canonicalJson({ title: 'سلام دنیا' })).toBe('{"title":"سلام دنیا"}');
    expect(canonicalJson(true)).toBe('true');
    expect(canonicalJson(false)).toBe('false');
    expect(canonicalJson(null)).toBe('null');
    expect(canonicalJson({ nothing: null })).toBe('{"nothing":null}');
  });

  it('writes empty structures', () => {
    expect(canonicalJson({})).toBe('{}');
    expect(canonicalJson([])).toBe('[]');
    expect(canonicalJson({ list: [], record: {} })).toBe('{"list":[],"record":{}}');
  });

  it('rejects non-finite numbers anywhere in the value with CR-E4501', () => {
    for (const badNumber of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(catchCutwrightError(() => canonicalJson(badNumber)).finding.code).toBe('CR-E4501');
      expect(catchCutwrightError(() => canonicalJson({ value: badNumber })).finding.code).toBe(
        'CR-E4501',
      );
      expect(catchCutwrightError(() => canonicalJson([badNumber])).finding.code).toBe('CR-E4501');
    }
  });

  it('rejects values JSON cannot represent faithfully with CR-E4501', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const badValues: unknown[] = [
      undefined,
      [undefined],
      10n,
      { value: 10n },
      (): number => 1,
      { callback: (): number => 1 },
      Symbol('token'),
      new Date(0),
      new Map<string, string>(),
      new Set<number>([1]),
      circular,
    ];
    for (const badValue of badValues) {
      const error = catchCutwrightError(() => canonicalJson(badValue));
      expect(error.finding.code, typeof badValue).toBe('CR-E4501');
      expect(error.finding.severity).toBe('error');
      expect(error.finding.hint).not.toBe('');
    }
  });

  it('accepts frozen plain objects built by callers', () => {
    const frozen = Object.freeze({ b: Object.freeze([2, 1]), a: 1 });
    expect(canonicalJson(frozen)).toBe('{"a":1,"b":[2,1]}');
  });
});
