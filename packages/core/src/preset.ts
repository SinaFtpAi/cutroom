import type { Preset } from '@cutroom/schema';

import { CutroomError, notImplemented } from './findings.js';

/**
 * A resolved preset value with the layer that set each key path (feature
 * F-02), so `preset explain` can say where every effective value came from.
 * An origin is `base`, `creator` or `edit`, or the name of the layer that
 * set the key. It is typed as plain `string` because the architecture's
 * `'base' | 'creator' | 'edit' | string` union collapses to `string`.
 */
export interface Resolved<T> {
  value: T;
  origin: Record<string, string>;
}

/**
 * Resolves preset layers, base first, into one effective preset.
 *
 * Implemented in P1.06 (extends-chain walking, deep merge and the origin
 * map live there); until then it refuses with the registered
 * not-implemented finding, never a silently unmerged preset.
 *
 * @param layers - Preset layers in application order, each with its name
 *   and its parsed (unvalidated here) data.
 * @returns The merged preset and the origin layer of every key path.
 * @throws {CutroomError} CR-E0001 until P1.06 lands.
 */
export function resolvePreset(layers: { name: string; data: unknown }[]): Resolved<Preset> {
  throw new CutroomError(notImplemented(`resolvePreset(${String(layers.length)} layer(s))`));
}
