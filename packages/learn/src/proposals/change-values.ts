/**
 * Small value guards shared by proposal change application. They keep the
 * change objects read defensively at this trust boundary without importing
 * another workspace package.
 */

/**
 * Narrows an unknown value to a plain JSON-like record.
 *
 * @param value - Candidate value.
 * @returns True for a non-null, non-array object.
 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Whether a record owns a key directly on itself.
 *
 * @param record - Record to inspect.
 * @param key - Key to look up.
 * @returns True when the key is an own property.
 */
export function hasOwnProperty(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

/**
 * Reads a trimmed non-blank string field.
 *
 * @param value - Candidate field value.
 * @returns The trimmed string, or undefined when blank or not a string.
 */
export function nonBlankString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}
