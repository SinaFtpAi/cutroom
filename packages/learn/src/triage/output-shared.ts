import type { TriageOutputIssue } from './types.js';

/**
 * Shared validation helpers for triage agent output (P13.04, F-132):
 * plain-record and string checks, issue collection and unknown-key
 * rejection, kept in one place so every output object follows the same
 * rules and reports every problem with its path.
 */

/**
 * Narrows an unknown value to a plain JSON object.
 *
 * @param value - Candidate value.
 * @returns Whether the value is a non-array object.
 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Whether an unknown value is non-blank text.
 *
 * @param value - Candidate value.
 * @returns Whether it is a string with visible characters.
 */
export function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * Appends one validation issue.
 *
 * @param issues - Issue list being built.
 * @param path - Path of the offending value.
 * @param message - One sentence on what is wrong.
 */
export function addIssue(issues: TriageOutputIssue[], path: string, message: string): void {
  issues.push({ path, message });
}

/**
 * Rejects keys outside the allowed set for one object, so a mistyped
 * agent key cannot be silently ignored.
 *
 * @param record - Object to check.
 * @param allowed - Keys the object may use.
 * @param path - Path of the object.
 * @param issues - Issue list being built.
 */
export function rejectUnknownKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string,
  issues: TriageOutputIssue[],
): void {
  for (const key of Object.keys(record).sort()) {
    if (!allowed.has(key)) {
      addIssue(issues, `${path}.${key}`, `Unknown key '${key}'.`);
    }
  }
}

/**
 * Validates a required non-blank string field.
 *
 * @param record - Object holding the field.
 * @param key - Field name.
 * @param path - Path of the object.
 * @param issues - Issue list being built.
 * @returns The string when valid, otherwise undefined.
 */
export function requiredString(
  record: Record<string, unknown>,
  key: string,
  path: string,
  issues: TriageOutputIssue[],
): string | undefined {
  const value = record[key];
  if (!isNonBlankString(value)) {
    addIssue(issues, `${path}.${key}`, `${key} must not be blank.`);
    return undefined;
  }
  return value;
}

/**
 * Validates a string array field. `minimum` requires at least that many
 * items when non-zero; every item must be non-blank text.
 *
 * @param value - Candidate array value.
 * @param path - Path of the array.
 * @param issues - Issue list being built.
 * @param minimum - Fewest items the array may hold.
 * @returns The clean string array when valid, otherwise undefined.
 */
export function stringArray(
  value: unknown,
  path: string,
  issues: TriageOutputIssue[],
  minimum = 0,
): string[] | undefined {
  if (!Array.isArray(value)) {
    addIssue(issues, path, 'The value must be an array of strings.');
    return undefined;
  }
  let clean = true;
  const items: string[] = [];
  for (const [index, item] of value.entries()) {
    if (!isNonBlankString(item)) {
      addIssue(issues, `${path}[${String(index)}]`, 'Array items must not be blank.');
      clean = false;
      continue;
    }
    items.push(item);
  }
  if (minimum > 0 && items.length < minimum) {
    addIssue(issues, path, `The array must hold at least ${String(minimum)} item(s).`);
    clean = false;
  }
  return clean ? items : undefined;
}
