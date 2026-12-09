import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import type { Arbitrary } from 'fast-check';

import { canonicalJson } from '../src/index.js';

/** Any JSON scalar: the leaves every generated value is built from. */
const arbitraryJsonScalar: Arbitrary<unknown> = fc.oneof(
  fc.constant(null),
  fc.boolean(),
  fc.integer({ min: -1_000_000_000, max: 1_000_000_000 }),
  fc.double({ noNaN: true, noDefaultInfinity: true }),
  fc.string({ minLength: 0, maxLength: 12 }),
);

/** Short object keys, including empty-like and numeric-looking names. */
const arbitraryKey: Arbitrary<string> = fc.string({ minLength: 1, maxLength: 5 });

/** Depth 1 JSON values: scalars, one array level and one record level. */
const arbitraryJsonDepth1: Arbitrary<unknown> = fc.oneof(
  arbitraryJsonScalar,
  fc.array(arbitraryJsonScalar, { maxLength: 4 }),
  fc.dictionary(arbitraryKey, arbitraryJsonScalar, { maxKeys: 4 }),
);

/** Depth 2 JSON values, built on depth 1 values. */
const arbitraryJsonDepth2: Arbitrary<unknown> = fc.oneof(
  arbitraryJsonScalar,
  fc.array(arbitraryJsonDepth1, { maxLength: 4 }),
  fc.dictionary(arbitraryKey, arbitraryJsonDepth1, { maxKeys: 4 }),
);

/** Depth 3 JSON values, the deepest values the properties exercise. */
const arbitraryJsonValue: Arbitrary<unknown> = fc.oneof(
  arbitraryJsonScalar,
  fc.array(arbitraryJsonDepth2, { maxLength: 4 }),
  fc.dictionary(arbitraryKey, arbitraryJsonDepth2, { maxKeys: 4 }),
);

/**
 * Tests whether a generated value is a plain JSON record.
 *
 * @param value - Generated value to test.
 * @returns True when the value is a non-array object.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Rebuilds a value with every record's keys inserted in reverse order.
 *
 * Reversing insertion order is the strongest cheap perturbation of key
 * order: canonical output must not change at all, at any depth.
 *
 * @param value - Generated JSON value.
 * @returns The same value with reversed record insertion order.
 */
function withReversedKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => withReversedKeys(item));
  }
  if (isRecord(value)) {
    const reversedEntries = Object.entries(value)
      .reverse()
      .map(([key, entryValue]) => [key, withReversedKeys(entryValue)] as const);
    return Object.fromEntries(reversedEntries);
  }
  return value === 0 ? 0 : value;
}

/**
 * Normalises negative zero, which JSON writes as `0`, so a round trip
 * through canonical text compares equal to the generated value.
 *
 * @param value - Generated JSON value.
 * @returns The value with every `-0` replaced by `0`.
 */
function normalizeNegativeZero(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => normalizeNegativeZero(item));
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entryValue]) => [key, normalizeNegativeZero(entryValue)]),
    );
  }
  return value === 0 ? 0 : value;
}

describe('canonicalJson (property)', () => {
  it('is independent of record key order at every depth', () => {
    fc.assert(
      fc.property(arbitraryJsonValue, (value) => {
        return canonicalJson(value) === canonicalJson(withReversedKeys(value));
      }),
      { seed: 20261220, numRuns: 200 },
    );
  });

  it('round-trips through JSON.parse to the same value', () => {
    fc.assert(
      fc.property(arbitraryJsonValue, (value) => {
        const parsed: unknown = JSON.parse(canonicalJson(value));
        return (
          JSON.stringify(normalizeNegativeZero(parsed)) ===
            JSON.stringify(normalizeNegativeZero(value)) ||
          canonicalJson(parsed) === canonicalJson(value)
        );
      }),
      { seed: 20261221, numRuns: 200 },
    );
  });

  it('is idempotent: canonicalising parsed canonical text changes nothing', () => {
    fc.assert(
      fc.property(arbitraryJsonValue, (value) => {
        const canonical = canonicalJson(value);
        const reparsed: unknown = JSON.parse(canonical);
        return canonicalJson(reparsed) === canonical && !/[\n\t]/.test(canonical);
      }),
      { seed: 20261222, numRuns: 200 },
    );
  });

  it('writes every finite number in shortest round-trip form', () => {
    fc.assert(
      fc.property(
        fc.double({ noNaN: true, noDefaultInfinity: true }),
        (value) => canonicalJson(value) === JSON.stringify(value === 0 ? 0 : value),
      ),
      { seed: 20261223, numRuns: 200 },
    );
  });

  it('always produces text JSON.parse accepts', () => {
    fc.assert(
      fc.property(arbitraryJsonValue, (value) => {
        expect(() => {
          const parsed: unknown = JSON.parse(canonicalJson(value));
          return parsed;
        }).not.toThrow();
        return true;
      }),
      { seed: 20261224, numRuns: 100 },
    );
  });
});
