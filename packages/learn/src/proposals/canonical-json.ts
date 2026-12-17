import { LearningError, learningFinding } from './errors.js';

/**
 * Local canonical JSON serialiser for `@cutwright/learn` (P13.05). The learn
 * package has no workspace dependencies, so it mirrors the canonical JSON
 * contract of `@cutwright/core` (architecture section 4): object keys sorted
 * by UTF-16 code unit, no whitespace, finite numbers only, `undefined`
 * object values dropped and `-0` written as `0`. Determinism (C3) needs the
 * same bytes for the same bundle every run.
 */

/** Finding code for values canonical JSON refuses, matching core CR-E4501. */
const CANONICAL_JSON_CODE = 'CR-E4501';

/**
 * Compares two strings by UTF-16 code unit, the locale-independent order.
 *
 * @param first - First text.
 * @param second - Second text.
 * @returns Negative, zero or positive like a sort comparator.
 */
function compareText(first: string, second: string): number {
  if (first < second) {
    return -1;
  }
  if (first > second) {
    return 1;
  }
  return 0;
}

/**
 * Whether a value is a plain JSON object, including frozen and null-prototype
 * objects but excluding arrays, dates, maps and class instances.
 *
 * @param value - Non-null object to classify.
 * @returns True for a plain object.
 */
function isPlainObject(value: object): value is Record<string, unknown> {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Names the JSON-unrepresentable kind of a rejected value for the message.
 *
 * @param value - The rejected value.
 * @returns A short kind label such as `NaN`, `bigint` or `Date`.
 */
function rejectedValueKind(value: unknown): string {
  if (typeof value === 'number') {
    return Number.isNaN(value) ? 'NaN' : 'infinite number';
  }
  if (typeof value === 'object' && value !== null) {
    return Object.prototype.toString.call(value).slice(8, -1);
  }
  return typeof value;
}

/**
 * Builds the CR-E4501 error for one rejected value.
 *
 * @param message - What is wrong with the value, in plain words.
 * @returns The error to throw.
 */
function canonicalJsonError(message: string): LearningError {
  return new LearningError(
    learningFinding(CANONICAL_JSON_CODE, {
      message,
      hint: 'Pass plain JSON data with finite numbers to canonical JSON.',
    }),
  );
}

/**
 * Serialises one container as canonical JSON, refusing circular references
 * by tracking the containers above it.
 *
 * @param value - Non-null object or array to serialise.
 * @param ancestors - Containers currently being serialised above this one.
 * @returns The canonical JSON text for `value`.
 * @throws {LearningError} CR-E4501 when the value is not plain JSON data.
 */
function serializeContainer(value: object, ancestors: ReadonlySet<object>): string {
  if (ancestors.has(value)) {
    throw canonicalJsonError('Canonical JSON cannot write a circular reference.');
  }
  const childAncestors = new Set<object>(ancestors);
  childAncestors.add(value);
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (const item of value as readonly unknown[]) {
      items.push(serializeValue(item, childAncestors));
    }
    return `[${items.join(',')}]`;
  }
  if (!isPlainObject(value)) {
    throw canonicalJsonError(
      `Canonical JSON cannot write a ${rejectedValueKind(value)}; pass a plain object instead.`,
    );
  }
  const sortedKeys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort(compareText);
  const entries = sortedKeys.map(
    (key) => `${JSON.stringify(key)}:${serializeValue(value[key], childAncestors)}`,
  );
  return `{${entries.join(',')}}`;
}

/**
 * Serialises one value as canonical JSON.
 *
 * @param value - Value to serialise.
 * @param ancestors - Containers currently being serialised above this one.
 * @returns The canonical JSON text for `value`.
 * @throws {LearningError} CR-E4501 when `value` is not plain JSON data.
 */
function serializeValue(value: unknown, ancestors: ReadonlySet<object>): string {
  if (value === null) {
    return 'null';
  }
  switch (typeof value) {
    case 'string': {
      return JSON.stringify(value);
    }
    case 'number': {
      if (!Number.isFinite(value)) {
        throw canonicalJsonError(
          `Canonical JSON cannot write the number ${rejectedValueKind(value)}; numbers must be finite.`,
        );
      }
      // JSON.stringify writes the shortest round-trip form and turns -0 into 0.
      return JSON.stringify(value);
    }
    case 'boolean': {
      return value ? 'true' : 'false';
    }
    case 'object': {
      return serializeContainer(value, ancestors);
    }
    default: {
      throw canonicalJsonError(
        `Canonical JSON cannot write a ${rejectedValueKind(value)} value; pass plain JSON data instead.`,
      );
    }
  }
}

/**
 * Serialises a plain JSON value as canonical JSON (architecture section 4):
 * object keys sorted by UTF-16 code unit, no whitespace, finite numbers in
 * shortest round-trip form and `undefined` object values dropped.
 *
 * @param value - Plain JSON data to serialise.
 * @returns The canonical JSON text for `value`.
 * @throws {LearningError} CR-E4501 when any part of `value` is not plain
 *   JSON data with finite numbers.
 */
export function canonicalJson(value: unknown): string {
  return serializeValue(value, new Set<object>());
}
