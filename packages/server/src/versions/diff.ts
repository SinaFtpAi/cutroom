import type { VersionChange } from './types.js';

/**
 * Whether a value is a plain JSON object (not an array or null).
 *
 * @param value - Value to test.
 * @returns True for plain records.
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Compares two values by UTF-16 code unit for deterministic path order.
 *
 * @param left - First path.
 * @param right - Second path.
 * @returns Negative, zero or positive like a comparator.
 */
function compareText(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

/**
 * Appends one change, omitting undefined sides so the JSON shape stays
 * exact (a key present with `undefined` still counts as an addition).
 *
 * @param changes - Output list.
 * @param path - Key path of the change.
 * @param kind - Change kind.
 * @param before - Earlier value, when applicable.
 * @param after - Later value, when applicable.
 */
function pushChange(
  changes: VersionChange[],
  path: string,
  kind: VersionChange['kind'],
  before: unknown,
  after: unknown,
): void {
  changes.push({
    path: path === '' ? '$' : path,
    kind,
    ...(kind !== 'added' ? { before } : {}),
    ...(kind !== 'removed' ? { after } : {}),
  });
}

/**
 * Walks two values and records the leaf changes between them. Objects
 * compare keys in sorted order, arrays compare by index with `[i]`
 * paths, and a type change or two unequal primitives is one `changed`
 * entry holding both values.
 *
 * @param path - Current key path.
 * @param before - Earlier value.
 * @param after - Later value.
 * @param changes - Output list.
 */
function walk(path: string, before: unknown, after: unknown, changes: VersionChange[]): void {
  if (isPlainObject(before) && isPlainObject(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort(compareText);
    for (const key of keys) {
      const childPath = path === '' ? key : `${path}.${key}`;
      const hadBefore = Object.hasOwn(before, key);
      const hadAfter = Object.hasOwn(after, key);
      if (!hadBefore) {
        pushChange(changes, childPath, 'added', undefined, after[key]);
      } else if (!hadAfter) {
        pushChange(changes, childPath, 'removed', before[key], undefined);
      } else {
        walk(childPath, before[key], after[key], changes);
      }
    }
    return;
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    const maxLength = Math.max(before.length, after.length);
    for (let index = 0; index < maxLength; index += 1) {
      const childPath = `${path}[${String(index)}]`;
      if (index >= before.length) {
        pushChange(changes, childPath, 'added', undefined, after[index]);
      } else if (index >= after.length) {
        pushChange(changes, childPath, 'removed', before[index], undefined);
      } else {
        walk(childPath, before[index], after[index], changes);
      }
    }
    return;
  }
  if (!Object.is(before, after)) {
    pushChange(changes, path, 'changed', before, after);
  }
}

/**
 * Computes the leaf changes between two specs (P9.13): a pure function
 * over plain JSON values, sorted by path so a diff is stable across
 * runs. Arrays compare by index so a removed or inserted element
 * reports the exact paths that moved.
 *
 * @param before - Earlier spec or value.
 * @param after - Later spec or value.
 * @returns The changes in deterministic path order.
 */
export function diffSpecs(before: unknown, after: unknown): VersionChange[] {
  const changes: VersionChange[] = [];
  walk('', before, after, changes);
  return changes.sort((left, right) => compareText(left.path, right.path));
}
