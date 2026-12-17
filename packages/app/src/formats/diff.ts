import type { FormatVersionChange } from './types.js';

/**
 * Deterministic diff of plain JSON values for format versions (task
 * P10.14), mirroring the server's `diffSpecs` shape without importing
 * the server package. The app may import only `@cutwright/schema`, so
 * the walker lives here and produces the same `{path, kind, before,
 * after}` entries sorted by path.
 */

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
 * Compares two paths by UTF-16 code unit for deterministic order.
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
 * Appends one change, omitting the absent side so the JSON shape stays
 * exact (a key present with `undefined` still counts as an addition).
 *
 * @param changes - Output list.
 * @param path - Key path of the change.
 * @param kind - Change kind.
 * @param before - Earlier value, when applicable.
 * @param after - Later value, when applicable.
 */
function pushChange(
  changes: FormatVersionChange[],
  path: string,
  kind: FormatVersionChange['kind'],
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
 * Walks two values and records leaf changes between them. Objects
 * compare keys in sorted order, arrays compare by index with `[i]`
 * paths, and a type change or two unequal primitives is one `changed`
 * entry holding both values.
 *
 * @param path - Current key path.
 * @param before - Earlier value.
 * @param after - Later value.
 * @param changes - Output list.
 */
function walk(path: string, before: unknown, after: unknown, changes: FormatVersionChange[]): void {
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
 * Computes the leaf changes between two plain JSON values, sorted by
 * path so a diff is stable across runs. Arrays compare by index so a
 * removed or inserted element reports the exact paths that moved.
 *
 * @param before - Earlier value.
 * @param after - Later value.
 * @returns The changes in deterministic path order.
 */
export function diffValues(before: unknown, after: unknown): FormatVersionChange[] {
  const changes: FormatVersionChange[] = [];
  walk('', before, after, changes);
  return changes.sort((left, right) => compareText(left.path, right.path));
}
