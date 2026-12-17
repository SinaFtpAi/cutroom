import { z } from 'zod';

import type { Preset } from '@cutwright/schema';
import {
  CameraPresetSchema,
  CaptionsPresetSchema,
  CreatorIdentitySchema,
  CutPresetSchema,
  GradePresetSchema,
  GraphicsPresetSchema,
  LookPresetSchema,
  MattePresetSchema,
  NodesPresetSchema,
  PathSchema,
  PresetFormatSchema,
  PresetLanguageSchema,
  PresetSchema,
  RenderPresetSchema,
  ReviewPresetSchema,
  SoundPresetSchema,
  StationListSchema,
  TextPresetSchema,
  TranscribePresetSchema,
  VersionSchema,
  YoutubePresetSchema,
  suggest,
} from '@cutwright/schema';

import { CutwrightError, finding } from './findings.js';

/** Finding code for a cycle in the preset `extends` chain. */
const PRESET_CYCLE_CODE = 'CR-E1201';
/** Finding code for an `extends` value naming no known preset layer. */
const PRESET_NOT_FOUND_CODE = 'CR-E1202';
/** Finding code for an `extends` value that is not a preset name. */
const PRESET_INVALID_EXTENDS_CODE = 'CR-E1203';
/** Finding code for a preset layer that is not an object. */
const WRONG_TYPE_CODE = 'CR-E1102';
/** Finding code for required values missing from the resolved preset. */
const MISSING_REQUIRED_CODE = 'CR-E1103';
/** Finding code for invalid values in the resolved preset. */
const INVALID_VALUE_CODE = 'CR-E1104';
/** Finding code for an unknown key path passed to {@link explainPreset}. */
const UNKNOWN_KEY_CODE = 'CR-E1101';

/**
 * A resolved preset value with the layer that set each key path (feature
 * F-02), so `preset explain` can say where every effective value came from.
 * An origin is `base`, `creator` or `edit`, or the name of the layer that
 * set the key. It is typed as plain `string` because the architecture's
 * `'base' | 'creator' | 'edit' | string` union collapses to `string`.
 *
 * The origin map records every key path the merge touched: each leaf (a
 * scalar, an array, a schema-nullable `null`, or an empty object) names the
 * last layer that set it, and each intermediate object path names the last
 * layer that set anything below it.
 */
export interface Resolved<T> {
  value: T;
  origin: Record<string, string>;
}

/**
 * Resolves whether the dash ban applies to a preset's user-visible text
 * (P14.08). The explicit `text.ban_dashes` key wins; without it the
 * default follows the display language: on for Persian (`fa`), off for
 * every other language, so non-Persian creators keep their own dash
 * style while the constitution rule still guards Persian edits.
 *
 * @param preset - A preset layer or resolved preset.
 * @returns True when em and en dashes are findings.
 */
export function textBanDashes(preset: Pick<Preset, 'language' | 'text'>): boolean {
  return preset.text?.ban_dashes ?? preset.language?.ui === 'fa';
}

/**
 * The completeness schema for a resolved preset (ruling LA-1): the partial
 * layer schema `PresetSchema` made whole, because a resolved preset must
 * carry every section, with every section's own keys complete. `creator` is
 * the one section left optional here: the built-in base presets carry no
 * creator identity, and the compiler (P1.11) requires a creator when it
 * resolves a preset for an edit. `extends` stays optional because the
 * resolved value keeps the last layer's pointer as history.
 */
export const CompletePresetSchema = z
  .strictObject({
    version: VersionSchema,
    extends: PathSchema.optional(),
    creator: CreatorIdentitySchema.optional(),
    format: PresetFormatSchema,
    language: PresetLanguageSchema,
    cut: CutPresetSchema,
    camera: CameraPresetSchema,
    grade: GradePresetSchema,
    matte: MattePresetSchema,
    captions: CaptionsPresetSchema,
    graphics: GraphicsPresetSchema,
    sound: SoundPresetSchema,
    transcribe: TranscribePresetSchema,
    review: ReviewPresetSchema,
    // Additive P8.01 key: older presets carry no `nodes` choices and
    // resolve with the registry defaults, so it stays optional here
    // beside `creator` instead of failing every pre-P8 preset whole.
    nodes: NodesPresetSchema.optional(),
    // Additive P6.11 key: the finishing treatments. Every look.finish
    // key is optional and no base preset sets one, so it stays
    // optional; without it here a preset's look block failed this
    // strict check instead of reaching the compiler (audit #2 M2).
    look: LookPresetSchema.optional(),
    // Additive P8.08 key, same rule: older presets carry no `render`
    // choices and the draft/final profile defaults apply.
    render: RenderPresetSchema.optional(),
    // Additive P14.01 key: only YouTube presets carry publish
    // settings, so it stays optional here beside `nodes` instead of
    // failing every reel and story preset whole.
    youtube: YoutubePresetSchema.optional(),
    // Additive P14.08 key: the dash ban moved from a hard rule to this
    // preset key, with the default depending on `language.ui`, so an
    // older preset without it still resolves.
    text: TextPresetSchema.optional(),
    // Additive P9.09 key, same rule: older presets carry no `stations`
    // list and the format-kind default line applies.
    stations: StationListSchema.optional(),
  })
  .describe('A complete resolved preset: every section present and complete.');

/**
 * A zod schema viewed without its output type, for the introspection that
 * finds the key paths whose schema accepts `null` as a value.
 */
type SchemaLike = z.ZodType;

/**
 * Whether a parsed value is a plain record, as opposed to a list, a date or
 * another library object. Only plain records merge key by key.
 *
 * @param value - Parsed value to test.
 * @returns True for a plain string keyed record.
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype;
}

/**
 * Writes a key path from its segments in the style of `Location.keyPath`
 * (architecture section 4): dot separated keys with bracketed list indexes,
 * for example `cues[3].at.word`.
 *
 * @param segments - Object keys and list indexes from the root.
 * @returns The joined key path, empty for the document root.
 */
function joinKeyPath(segments: readonly PropertyKey[]): string {
  let keyPath = '';
  for (const segment of segments) {
    if (typeof segment === 'number') {
      keyPath += `[${String(segment)}]`;
    } else {
      keyPath += keyPath === '' ? String(segment) : `.${String(segment)}`;
    }
  }
  return keyPath;
}

/**
 * Collects the key paths where the preset schema accepts `null` as a value
 * (`grade.lut` and `grade.look` today). At those paths `null` is data, not a
 * deletion: the schema says the keys are explicitly nullable, so a creator
 * preset that writes `lut: null` means "no LUT", not "remove the key".
 * Everywhere else a later layer's `null` deletes the inherited value.
 *
 * @param schema - Schema at the current path.
 * @param segments - Key path segments leading to this schema.
 * @param collected - Nullable key paths found so far.
 */
function collectNullablePaths(
  schema: SchemaLike,
  segments: readonly string[],
  collected: Set<string>,
): void {
  if (schema.safeParse(null).success) {
    collected.add(joinKeyPath(segments));
    return;
  }
  let current: SchemaLike = schema;
  if (current instanceof z.ZodOptional) {
    current = current.unwrap() as unknown as SchemaLike;
  }
  if (current instanceof z.ZodObject) {
    const shape: Record<string, unknown> = current.shape;
    for (const [key, child] of Object.entries(shape)) {
      collectNullablePaths(child as SchemaLike, [...segments, key], collected);
    }
  }
}

/**
 * Key paths where `null` is a value, not a deletion, computed once from
 * `PresetSchema` so the merge and the schema can never disagree.
 */
const NULLABLE_VALUE_KEY_PATHS: ReadonlySet<string> = (() => {
  const collected = new Set<string>();
  collectNullablePaths(PresetSchema, [], collected);
  return collected;
})();

/**
 * Deep-copies plain records and arrays so a resolved preset never aliases a
 * caller's layer data. Other values (scalars, dates) are immutable enough
 * for preset data and pass through unchanged.
 *
 * @param value - Value to copy.
 * @returns An independent copy for plain data.
 */
function clonePlainValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => clonePlainValue(item));
  }
  if (isPlainRecord(value)) {
    const copy: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value)) {
      copy[key] = clonePlainValue(entryValue);
    }
    return copy;
  }
  return value;
}

/**
 * One merge in progress: the merged value so far and the origin of every
 * key path touched so far.
 */
interface MergeState {
  value: Record<string, unknown>;
  origin: Record<string, string>;
}

/**
 * Drops every origin at or below one key path, used when a subtree is
 * replaced or deleted so no stale leaf origin survives it.
 *
 * @param state - Merge in progress.
 * @param keyPath - Path whose origins are dropped.
 */
function deleteOriginsAtOrBelow(state: MergeState, keyPath: string): void {
  for (const originKey of Object.keys(state.origin)) {
    if (originKey === keyPath || originKey.startsWith(`${keyPath}.`)) {
      Reflect.deleteProperty(state.origin, originKey);
    }
  }
}

/**
 * Applies one overlay value at one key path of the merge target: plain
 * objects merge recursively, arrays and scalars replace, `null` deletes
 * (except where the schema allows `null` as a value), and `undefined`
 * means the layer does not set the key at all. Every touched path records
 * the applying layer as its origin.
 *
 * @param state - Merge in progress.
 * @param target - Object holding the key at the last segment.
 * @param segments - Key path segments leading to the value, non-empty.
 * @param overlayValue - Value from the applying layer.
 * @param layerName - Name of the applying layer, recorded as origin.
 */
function applyOverlayValue(
  state: MergeState,
  target: Record<string, unknown>,
  segments: readonly string[],
  overlayValue: unknown,
  layerName: string,
): void {
  const key = segments[segments.length - 1];
  if (key === undefined || overlayValue === undefined) {
    return;
  }
  const keyPath = joinKeyPath(segments);
  if (overlayValue === null && !NULLABLE_VALUE_KEY_PATHS.has(keyPath)) {
    Reflect.deleteProperty(target, key);
    deleteOriginsAtOrBelow(state, keyPath);
    return;
  }
  if (isPlainRecord(overlayValue)) {
    const existing = target[key];
    let branch: Record<string, unknown>;
    if (isPlainRecord(existing)) {
      branch = existing;
    } else {
      deleteOriginsAtOrBelow(state, keyPath);
      branch = {};
      target[key] = branch;
    }
    state.origin[keyPath] = layerName;
    for (const [childKey, childValue] of Object.entries(overlayValue)) {
      applyOverlayValue(state, branch, [...segments, childKey], childValue, layerName);
    }
    return;
  }
  deleteOriginsAtOrBelow(state, keyPath);
  target[key] = clonePlainValue(overlayValue);
  state.origin[keyPath] = layerName;
}

/**
 * Reads and validates the `extends` pointer of one layer.
 *
 * @param layerName - Name of the layer, for the finding message.
 * @param data - The layer's preset data.
 * @returns The parent preset name, or `undefined` when the layer extends
 *   nothing.
 * @throws {CutwrightError} `CR-E1203` when `extends` is present but is not a
 *   non-empty preset name.
 */
function readExtends(layerName: string, data: Record<string, unknown>): string | undefined {
  if (!Object.hasOwn(data, 'extends')) {
    return undefined;
  }
  const value: unknown = data.extends;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new CutwrightError(
      finding(PRESET_INVALID_EXTENDS_CODE, {
        message: `Preset layer '${layerName}' has an invalid extends value.`,
        hint: 'Set extends to the name of a built-in base preset or a workspace preset.',
        location: { keyPath: 'extends' },
        data: { layer: layerName },
      }),
    );
  }
  return value.trim();
}

/**
 * Orders layers base-first by honouring each layer's `extends` pointer over
 * the given list order: parents are applied before the layers that extend
 * them, and layers without a pointer keep their relative given order. The
 * given list is also the catalog `extends` names resolve against; a name
 * with no layer behind it is a missing parent, and a pointer loop is a
 * cycle. This function runs long because cycle detection, missing-parent
 * suggestions, and topological ordering must walk the same parent pointers
 * together, so splitting it would walk them twice.
 *
 * @param layers - Preset layers as given by the caller.
 * @returns The layers in application order, with plain-object data.
 * @throws {CutwrightError} `CR-E1102` for a non-object layer, `CR-E1203` for
 *   an invalid `extends` value, `CR-E1202` for a missing parent (with
 *   "did you mean" suggestions) and `CR-E1201` for an extends cycle.
 */
function orderLayers(
  layers: readonly { name: string; data: unknown }[],
): { name: string; data: Record<string, unknown> }[] {
  const records: Record<string, unknown>[] = [];
  for (const layer of layers) {
    if (!isPlainRecord(layer.data)) {
      throw new CutwrightError(
        finding(WRONG_TYPE_CODE, {
          message: `Preset layer '${layer.name}' must be an object.`,
          hint: `Replace the value of preset layer '${layer.name}' with an object of preset keys.`,
          data: { layer: layer.name },
        }),
      );
    }
    records.push(layer.data);
  }
  const indexByName = new Map<string, number>();
  layers.forEach((layer, index) => {
    if (!indexByName.has(layer.name)) {
      indexByName.set(layer.name, index);
    }
  });
  const ordered: { name: string; data: Record<string, unknown> }[] = [];
  const visited = new Set<number>();

  /**
   * Visits one layer after its `extends` ancestors, detecting cycles from
   * the ancestor stack being walked.
   *
   * @param index - Index of the layer to visit.
   * @param stack - Indexes of the layers whose `extends` walk led here.
   */
  function visit(index: number, stack: readonly number[]): void {
    if (visited.has(index)) {
      return;
    }
    const layer = layers[index];
    const data = records[index];
    if (layer === undefined || data === undefined) {
      return;
    }
    if (stack.includes(index)) {
      const cycleStart = stack.indexOf(index);
      const cycle = [
        ...stack.slice(cycleStart).map((stackIndex) => layers[stackIndex]?.name ?? '?'),
        layer.name,
      ];
      throw new CutwrightError(
        finding(PRESET_CYCLE_CODE, {
          message: `Preset extends cycle detected: ${cycle.join(' -> ')}.`,
          hint: `Break the cycle in the preset extends chain at '${layer.name}'.`,
          location: { keyPath: 'extends' },
          data: { cycle },
        }),
      );
    }
    const parentName = readExtends(layer.name, data);
    if (parentName !== undefined) {
      const parentIndex = indexByName.get(parentName);
      if (parentIndex === undefined) {
        const suggestions = suggest(
          parentName,
          layers.map((candidate) => candidate.name),
        );
        const [firstSuggestion] = suggestions;
        throw new CutwrightError(
          finding(PRESET_NOT_FOUND_CODE, {
            message: `Preset '${layer.name}' extends '${parentName}', which is not one of the preset layers.`,
            hint:
              firstSuggestion !== undefined
                ? `Did you mean '${firstSuggestion}'? Add that layer or fix the extends value in '${layer.name}'.`
                : `Fix the extends value in '${layer.name}' to name a preset layer that exists.`,
            location: { keyPath: 'extends' },
            data: { missing: parentName, fromLayer: layer.name, suggestions },
          }),
        );
      }
      visit(parentIndex, [...stack, index]);
    }
    visited.add(index);
    ordered.push({ name: layer.name, data });
  }

  for (let index = 0; index < layers.length; index += 1) {
    visit(index, []);
  }
  return ordered;
}

/**
 * Whether anything exists at a zod issue path inside the merged value,
 * which separates a missing required key from a present invalid one.
 *
 * @param root - Merged preset value.
 * @param segments - Issue path segments from the document root.
 * @returns True when the path exists.
 */
function valueExistsAt(root: unknown, segments: readonly PropertyKey[]): boolean {
  let current: unknown = root;
  for (const segment of segments) {
    if (Array.isArray(current)) {
      if (typeof segment !== 'number' || segment >= current.length) {
        return false;
      }
      current = current[segment];
    } else if (isPlainRecord(current)) {
      const key = String(segment);
      if (!Object.hasOwn(current, key)) {
        return false;
      }
      current = current[key];
    } else {
      return false;
    }
  }
  return true;
}

/**
 * Throws the completeness finding for a merged value that failed
 * {@link CompletePresetSchema}: `CR-E1103` listing the missing key paths
 * when any are absent, otherwise `CR-E1104` for invalid values.
 *
 * @param merged - The merged preset value.
 * @param issues - The zod issues from the completeness validation.
 * @returns Never; always throws.
 * @throws {CutwrightError} `CR-E1103` or `CR-E1104`, naming every affected
 *   key path.
 */
function throwCompletenessError(
  merged: Record<string, unknown>,
  issues: readonly z.core.$ZodIssue[],
): never {
  const keyPaths: string[] = [];
  const missingKeyPaths: string[] = [];
  for (const issue of issues) {
    if (issue.code === 'unrecognized_keys') {
      for (const key of issue.keys) {
        keyPaths.push(joinKeyPath([...issue.path, key]));
      }
    } else {
      const keyPath = joinKeyPath(issue.path);
      keyPaths.push(keyPath);
      if (!valueExistsAt(merged, issue.path)) {
        missingKeyPaths.push(keyPath);
      }
    }
  }
  const uniqueKeyPaths = [...new Set(keyPaths)];
  const listed = uniqueKeyPaths.map((keyPath) => `'${keyPath}'`).join(', ');
  const firstKeyPath = uniqueKeyPaths[0];
  const hasMissing = missingKeyPaths.length > 0;
  throw new CutwrightError(
    finding(hasMissing ? MISSING_REQUIRED_CODE : INVALID_VALUE_CODE, {
      message: hasMissing
        ? `Resolved preset is missing required values at ${listed}.`
        : `Resolved preset has invalid values at ${listed}.`,
      hint: hasMissing
        ? 'Add the missing values to a preset layer (base preset, creator preset, or edit overrides).'
        : 'Fix the values at the reported key paths in the preset layer that sets them.',
      ...(firstKeyPath === undefined ? {} : { location: { keyPath: firstKeyPath } }),
      data: { keyPaths: uniqueKeyPaths, missingKeyPaths },
    }),
  );
}

/**
 * Resolves preset layers into one effective preset (feature F-02).
 *
 * Layers are ordered base first by their `extends` pointers (a layer's
 * named parent is applied before it, whatever the given order), then merged
 * in that order: plain objects merge key by key, arrays and scalars
 * replace, a later `null` deletes the inherited key (except where the
 * preset schema allows `null` as a value, `grade.lut` and `grade.look`),
 * and `undefined` leaves the key untouched. The origin map records, for
 * every key path, the last layer that set it. The merged result must be a
 * complete preset (ruling LA-1); an incomplete or invalid result is
 * refused instead of handed downstream half-specified.
 *
 * The `layers` list is also the catalog `extends` names resolve against:
 * a built-in `base/*` or workspace `presets/*` parent only resolves when
 * the caller loaded it as a layer, which is how the compiler and the CLI
 * presets commands feed this function.
 *
 * @param layers - Preset layers, each with its name and parsed data.
 * @returns The merged complete preset and the origin layer of every key
 *   path.
 * @throws {CutwrightError} `CR-E1102` for a non-object layer, `CR-E1201` for
 *   an extends cycle, `CR-E1202` for a missing parent (with suggestions),
 *   `CR-E1203` for an invalid extends value, `CR-E1103` when the resolved
 *   preset is missing required values, and `CR-E1104` when it holds
 *   invalid values.
 */
export function resolvePreset(layers: { name: string; data: unknown }[]): Resolved<Preset> {
  const ordered = orderLayers(layers);
  const state: MergeState = { value: {}, origin: {} };
  for (const layer of ordered) {
    for (const [key, entryValue] of Object.entries(layer.data)) {
      applyOverlayValue(state, state.value, [key], entryValue, layer.name);
    }
  }
  const validation = CompletePresetSchema.safeParse(state.value);
  if (!validation.success) {
    throwCompletenessError(state.value, validation.error.issues);
  }
  return { value: validation.data, origin: state.origin };
}

/**
 * One explained preset leaf: its key path, effective value and the layer
 * that set it.
 */
export interface PresetExplanationEntry {
  /** Dot key path of the leaf, for example `sound.master.lufs`. */
  keyPath: string;
  /** Effective value at the leaf (a copy; mutating it changes nothing). */
  value: unknown;
  /** Name of the layer that last set the leaf. */
  origin: string;
}

/**
 * The result of {@link explainPreset}: the explained leaves in key path
 * order, narrowed to `keyPath` when one was asked for.
 */
export interface PresetExplanation {
  /** The key path that was explained, when one was given. */
  keyPath?: string;
  /** Explained leaves, sorted by key path. */
  entries: PresetExplanationEntry[];
}

/**
 * Collects the leaves below one value: every non-object value (scalars,
 * arrays, schema-nullable `null`) and every empty object, each with the
 * origin recorded for its key path.
 *
 * @param value - Value to collect leaves from.
 * @param segments - Key path segments leading to the value.
 * @param origin - Origin map of the resolved preset.
 * @param entries - Entries collected so far.
 */
function collectLeaves(
  value: unknown,
  segments: readonly string[],
  origin: Readonly<Record<string, string>>,
  entries: PresetExplanationEntry[],
): void {
  if (isPlainRecord(value) && Object.keys(value).length > 0) {
    for (const [key, childValue] of Object.entries(value)) {
      collectLeaves(childValue, [...segments, key], origin, entries);
    }
    return;
  }
  const keyPath = joinKeyPath(segments);
  entries.push({
    keyPath,
    value: clonePlainValue(value),
    origin: origin[keyPath] ?? 'unknown',
  });
}

/**
 * Explains a resolved preset (task P1.06 names this `explain(keyPath?)`):
 * every effective leaf with the layer that set it, or only the leaves at
 * and below one key path. This backs `cutwright preset explain`, whose
 * `--key` flag is one key path.
 *
 * @param resolved - A preset resolved by {@link resolvePreset}.
 * @param keyPath - Optional dot key path (for example `sound.master`) to
 *   narrow the explanation to that subtree.
 * @returns The explained entries sorted by key path, with copied values.
 * @throws {CutwrightError} `CR-E1101` when `keyPath` names no effective key,
 *   with "did you mean" suggestions from the resolved key paths.
 */
export function explainPreset(resolved: Resolved<Preset>, keyPath?: string): PresetExplanation {
  const entries: PresetExplanationEntry[] = [];
  if (keyPath === undefined) {
    collectLeaves(resolved.value, [], resolved.origin, entries);
  } else {
    const segments = keyPath.split('.');
    let current: unknown = resolved.value;
    let found = true;
    for (const segment of segments) {
      if (isPlainRecord(current) && Object.hasOwn(current, segment)) {
        current = current[segment];
      } else {
        found = false;
        break;
      }
    }
    if (!found) {
      const suggestions = suggest(keyPath, Object.keys(resolved.origin));
      const [firstSuggestion] = suggestions;
      throw new CutwrightError(
        finding(UNKNOWN_KEY_CODE, {
          message: `Unknown preset key '${keyPath}'.`,
          hint:
            firstSuggestion !== undefined
              ? `Did you mean '${firstSuggestion}'?`
              : 'Use one of the effective preset keys shown by preset explain without a key.',
          location: { keyPath },
          data: { keyPath, suggestions },
        }),
      );
    }
    collectLeaves(current, segments, resolved.origin, entries);
  }
  entries.sort((left, right) => {
    if (left.keyPath < right.keyPath) {
      return -1;
    }
    return left.keyPath > right.keyPath ? 1 : 0;
  });
  return { ...(keyPath === undefined ? {} : { keyPath }), entries };
}
