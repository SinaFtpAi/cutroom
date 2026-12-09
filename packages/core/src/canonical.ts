import { CutroomError, finding } from './findings.js';

/**
 * Finding code for every value canonical JSON refuses (task P1.08).
 *
 * The `E45xx` range is cache and canonical JSON errors inside the
 * `E4xxx` graph, cache and run category of `plan/tasks/P1.md` P1.03.
 */
export const CANONICAL_JSON_CODE = 'CR-E4501' as const;

/**
 * Serialises a value as canonical JSON (architecture section 4, frozen):
 * object keys sorted lexicographically by UTF-16 code unit (never by
 * locale), no whitespace, numbers in shortest round-trip form and
 * `undefined` object values dropped.
 *
 * Only plain JSON data is representable, because a cache key must mean
 * the same thing in every process that computes it: `null`, booleans,
 * finite numbers, strings, arrays and plain objects (prototype
 * `Object.prototype` or `null`, frozen ones included). Array order is
 * part of the value and is preserved. `-0` writes as `0`.
 *
 * Everything else is refused with CR-E4501 instead of being silently
 * rewritten the way `JSON.stringify` rewrites it (non-finite numbers
 * and `undefined` array items becoming `null` would make different
 * parameters collide on one cache key): non-finite numbers anywhere,
 * `undefined` at the top level or inside an array, bigint, function
 * and symbol values, non-plain objects such as `Date` or `Map`, and
 * circular references.
 *
 * @param value - Plain JSON data to serialise.
 * @returns The canonical JSON text for `value`.
 * @throws {CutroomError} CR-E4501 when any part of `value` is not plain
 *   JSON data with finite numbers.
 */
export function canonicalJson(value: unknown): string {
  return canonicalizeValue(value, new Set<object>());
}

/**
 * Compares two object keys by UTF-16 code unit, the locale-independent
 * order canonical JSON freezes. Integer-like keys sort as text here, so
 * `"10"` comes before `"2"`.
 *
 * @param firstKey - First key to compare.
 * @param secondKey - Second key to compare.
 * @returns Negative when `firstKey` sorts first, positive when it sorts
 *   last, and zero when the keys are equal.
 */
function compareKeys(firstKey: string, secondKey: string): number {
  if (firstKey < secondKey) {
    return -1;
  }
  if (firstKey > secondKey) {
    return 1;
  }
  return 0;
}

/**
 * Names the JSON-unrepresentable kind of a rejected value for error
 * messages, so the finding can say exactly what was passed.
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
 * Builds the CR-E4501 error for one rejected value, with the kind named
 * in the message and the registry hint as the fix.
 *
 * @param message - What is wrong with the value, in plain words.
 * @param rejectedValue - The rejected value, recorded by kind only.
 * @returns The error to throw.
 */
function canonicalJsonError(message: string, rejectedValue: unknown): CutroomError {
  return new CutroomError(
    finding(CANONICAL_JSON_CODE, {
      message,
      data: { rejectedKind: rejectedValueKind(rejectedValue) },
    }),
  );
}

/**
 * Tests whether an object is plain JSON data: a direct `Object.prototype`
 * (or null-prototype) record, as produced by literals, `JSON.parse` and
 * zod parsing. Class instances, `Date`, `Map` and friends are refused
 * because their JSON meaning depends on code outside the value.
 *
 * @param value - Object to test.
 * @returns True for a plain record object.
 */
function isPlainRecord(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Canonicalises one value, tracking the chain of containers above it so
 * a circular reference fails as CR-E4501 instead of recursing forever.
 * The ancestor chain is copied per container: the same object appearing
 * in two sibling positions (a diamond, not a cycle) stays representable.
 *
 * @param value - Value to canonicalise.
 * @param ancestors - Containers currently being canonicalised above this one.
 * @returns The canonical JSON text for `value`.
 * @throws {CutroomError} CR-E4501 when `value` or anything inside it is
 *   not plain JSON data with finite numbers.
 */
function canonicalizeValue(value: unknown, ancestors: ReadonlySet<object>): string {
  switch (typeof value) {
    case 'string': {
      return JSON.stringify(value);
    }
    case 'number': {
      if (!Number.isFinite(value)) {
        throw canonicalJsonError(
          `Canonical JSON cannot write the number ${rejectedValueKind(value)}; numbers must be finite.`,
          value,
        );
      }
      // JSON.stringify already writes the shortest round-trip form and
      // normalises -0 to 0, which is exactly the frozen rule.
      return JSON.stringify(value);
    }
    case 'boolean': {
      return value ? 'true' : 'false';
    }
    case 'undefined': {
      throw canonicalJsonError(
        'Canonical JSON cannot write undefined here; undefined is only dropped as an object value.',
        value,
      );
    }
    case 'bigint':
    case 'symbol':
    case 'function': {
      throw canonicalJsonError(
        `Canonical JSON cannot write a ${rejectedValueKind(value)} value; pass plain JSON data instead.`,
        value,
      );
    }
    case 'object': {
      if (value === null) {
        return 'null';
      }
      if (ancestors.has(value)) {
        throw canonicalJsonError('Canonical JSON cannot write a circular reference.', value);
      }
      const childAncestors = new Set<object>(ancestors);
      childAncestors.add(value);
      if (Array.isArray(value)) {
        // for-of also yields undefined for sparse holes, which the
        // recursive call then refuses like any other undefined item.
        const items: string[] = [];
        for (const item of value as readonly unknown[]) {
          items.push(canonicalizeValue(item, childAncestors));
        }
        return `[${items.join(',')}]`;
      }
      if (!isPlainRecord(value)) {
        throw canonicalJsonError(
          `Canonical JSON cannot write a ${rejectedValueKind(value)}; pass a plain object instead.`,
          value,
        );
      }
      const recordValue = value as Record<string, unknown>;
      const sortedKeys = Object.keys(recordValue)
        .filter((key) => recordValue[key] !== undefined)
        .sort(compareKeys);
      const entries = sortedKeys.map(
        (key) => `${JSON.stringify(key)}:${canonicalizeValue(recordValue[key], childAncestors)}`,
      );
      return `{${entries.join(',')}}`;
    }
    default: {
      throw canonicalJsonError(
        `Canonical JSON cannot write a ${rejectedValueKind(value)} value.`,
        value,
      );
    }
  }
}
