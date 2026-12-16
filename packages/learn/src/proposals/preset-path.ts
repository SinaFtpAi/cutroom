import { isPlainRecord } from './change-values.js';
import { PROPOSAL_DECISION_INVALID_CODE, decisionError } from './decision-errors.js';

/** Keys a preset path must never pass through or assign. */
const UNSAFE_PATH_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

/**
 * Splits and validates the dotted key path of a preset change.
 *
 * @param path - Dotted path from the proposal change.
 * @param proposalId - Proposal named in the refusal.
 * @returns The safe key segments.
 */
function presetPathKeys(path: string, proposalId: string): string[] {
  const keys = path.split('.').map((key) => key.trim());
  if (keys.length === 0 || keys.some((key) => key === '' || UNSAFE_PATH_KEYS.has(key))) {
    throw decisionError(
      PROPOSAL_DECISION_INVALID_CODE,
      `Proposal "${proposalId}" preset path "${path}" is not a safe dotted key path.`,
      'Set change.path to a normal preset key such as captions.highlights.bad.',
    );
  }
  return keys;
}

/**
 * Creates missing intermediate objects and returns the parent object of
 * the final key; a non-object section on the path is refused.
 *
 * @param preset - Cloned preset being edited.
 * @param keys - Validated path segments; the last one is the leaf.
 * @param path - Original path named in refusals.
 * @param proposalId - Proposal named in the refusal.
 * @returns The object that owns the leaf key.
 */
function presetParentFor(
  preset: Record<string, unknown>,
  keys: readonly string[],
  path: string,
  proposalId: string,
): Record<string, unknown> {
  let cursor: Record<string, unknown> = preset;
  for (const key of keys.slice(0, -1)) {
    const next = cursor[key];
    if (next === undefined) {
      const created: Record<string, unknown> = {};
      cursor[key] = created;
      cursor = created;
    } else if (isPlainRecord(next)) {
      cursor = next;
    } else {
      throw decisionError(
        PROPOSAL_DECISION_INVALID_CODE,
        `Proposal "${proposalId}" preset path "${path}" passes through a value that is not an object at "${key}".`,
        'Fix change.path to point into an existing preset section.',
      );
    }
  }
  return cursor;
}

/**
 * Sets one safe dotted path on a cloned preset; prototype keys are refused
 * and the assigned value is cloned so the proposal row is never shared.
 *
 * @param preset - Cloned preset to update in place.
 * @param path - Dotted preset key path such as `captions.highlights.bad`.
 * @param value - New value for the leaf key.
 * @param proposalId - Proposal named in refusals.
 * @throws {LearningError} CR-E9505 when the path is unsafe or passes through a non-object.
 */
export function setPresetPath(
  preset: Record<string, unknown>,
  path: string,
  value: unknown,
  proposalId: string,
): void {
  const keys = presetPathKeys(path, proposalId);
  const parent = presetParentFor(preset, keys, path, proposalId);
  const leaf = keys.at(-1);
  if (leaf === undefined) {
    throw decisionError(
      PROPOSAL_DECISION_INVALID_CODE,
      `Proposal "${proposalId}" preset change needs a path.`,
      'Set change.path to a dotted preset key.',
    );
  }
  parent[leaf] = structuredClone(value);
}
