/**
 * Whether a value is a plain record: a parsed-JSON shape with the
 * default (or no) prototype, as opposed to a `Date`, a class instance
 * or any other value carrying behaviour key-by-key rebuilding would
 * destroy. This is the one shared predicate for the core package
 * (canonical JSON and finding-data stripping both need exactly these
 * semantics); it lives in a leaf module because `canonical.ts`
 * already imports `findings.ts`, so either host would create an
 * import cycle the lint gate forbids (`import-x/no-cycle`).
 *
 * @param value - Value to check.
 * @returns True when the value is a plain string-keyed record.
 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
