import { CutwrightError, finding, matchingWords, secondsToFrame, toFrame } from '@cutwright/core';
import type { Finding, Frame, Rate } from '@cutwright/core';
import { suggest } from '@cutwright/schema';
import type { BlockManifest, BlockVariable, Cue, CueAt, CueEffect, Layer } from '@cutwright/schema';

import { valueKindName } from './manifest.js';
import { isMediaStoreHash } from './media.js';

/**
 * Cue resolution (task P5.03, architecture section 3.3): edit cues
 * anchor to a spoken word, a segment edge, an absolute frame or
 * seconds, or a named marker, and this module turns each anchor into
 * an exact frame, applies the block manifest duration rule, and
 * validates cue variables against the manifest. The schema has
 * already proved the anchor shape and the manifest shape at their
 * file boundaries; resolution adds the timeline lookups they cannot
 * see (which word, which segment, which marker) and reports every
 * failure as a finding with the cue key path, never a stack trace.
 *
 * Finding codes are the registered graphics cue range: `CR-E6101`
 * for cue variables (the code the task names), `CR-E6105` and
 * `CR-E6106` for anchors and durations, and `CR-E6110` and
 * `CR-E6111` for unknown blocks and disallowed layers. Cue QA codes
 * (`CR-E6107` to `CR-E6109`) live in `@cutwright/qa`.
 *
 * File-size reason (quality section 1): anchor resolution, variable
 * validation, and duration rules stay together because all three
 * share the finding codes, the resolution context, and the per-cue
 * reporting order; splitting them would thread the same context
 * through several modules for one cohesive cue lifecycle.
 */

/**
 * Finding code for a cue variable that does not satisfy its block
 * manifest: an unknown variable (with a did-you-mean suggestion when
 * one is near), a value of the wrong type, an enum value outside the
 * manifest list, or a required variable the cue never sets. The task
 * names this code; the registry reserves it for cue variables.
 */
export const CUE_VARIABLE_CODE = 'CR-E6101' as const;

/**
 * Finding code for a cue anchor that cannot be resolved to a frame:
 * an unknown segment or marker, a word the segment never speaks (or
 * not that many times), or a malformed frame or seconds value.
 */
export const CUE_ANCHOR_CODE = 'CR-E6105' as const;

/**
 * Finding code for a cue whose duration breaks its manifest rule: a
 * resolved duration below the manifest minimum, a zero-length cue,
 * or an `until_segment_end` default on an anchor with no segment.
 */
export const CUE_DURATION_CODE = 'CR-E6106' as const;

/**
 * Finding code for a cue naming a block no manifest declares.
 */
export const CUE_UNKNOWN_BLOCK_CODE = 'CR-E6110' as const;

/**
 * Finding code for a cue placed on a layer its block manifest does
 * not allow.
 */
export const CUE_LAYER_CODE = 'CR-E6111' as const;

/**
 * One kept segment of the reel timeline in integer frames, as the
 * compiler produces it: cue anchors land on its start or end frame.
 */
export interface CueTimelineSegment {
  /** Segment id referenced by cues, such as `L04`. */
  id: string;
  /** First frame of the segment, inclusive. */
  startFrame: Frame;
  /** First frame after the segment, exclusive. */
  endFrame: Frame;
}

/**
 * One spoken word on the reel timeline in integer frames, as the
 * alignment and generator produce it. Word anchors match this text
 * exactly; no silent normalisation may move a cue to another word.
 */
export interface CueTimelineWord {
  /** Segment the word was spoken in, such as `L04`. */
  segmentId: string;
  /** Word text exactly as spoken. */
  text: string;
  /** First frame of the word, inclusive. */
  startFrame: Frame;
  /** First frame after the word, exclusive. */
  endFrame: Frame;
}

/**
 * One named time marker on the reel timeline in integer frames.
 */
export interface CueTimelineMarker {
  /** Marker name cues anchor to, such as `punch`. */
  name: string;
  /** Frame the marker sits on. */
  frame: Frame;
}

/**
 * Everything anchor resolution looks up: the frame-space timeline
 * (segments, words, markers) and the rate seconds anchors and
 * manifest durations convert at.
 */
export interface CueResolutionContext {
  /** Kept segments of the timeline, in timeline order. */
  segments: readonly CueTimelineSegment[];
  /** Aligned words of the timeline, in timeline order. */
  words: readonly CueTimelineWord[];
  /** Named markers of the timeline. */
  markers: readonly CueTimelineMarker[];
  /** Rational timeline rate from the preset `format.fps`. */
  rate: Rate;
}

/** Which anchor kind a resolved cue landed through. */
export type ResolvedCueAnchorKind = 'word' | 'segment' | 'frame' | 'marker';

/**
 * One cue anchor resolved to its exact frame, with the lookup facts
 * cue QA needs (the segment and word it landed on) kept beside it.
 */
export interface ResolvedCueAnchor {
  /** Anchor kind that produced the frame. */
  kind: ResolvedCueAnchorKind;
  /** Frame the cue starts on. */
  frame: Frame;
  /** Segment the anchor names, for word and segment anchors. */
  segmentId?: string;
  /** Spoken word the anchor landed on, for a word anchor. */
  word?: string;
  /** Occurrence of a repeated word, for a word anchor. */
  occurrence?: number;
}

/**
 * One cue fully resolved against its timeline and manifest: start
 * and end frames, the duration the manifest rule produced, and the
 * cue variables with manifest defaults filled in.
 */
export interface ResolvedCue {
  /** Block manifest name, as written in the edit. */
  block: string;
  /** Graphics layer the cue renders on. */
  layer: Layer;
  /** First frame of the cue, inclusive. */
  startFrame: Frame;
  /** First frame after the cue, exclusive. */
  endFrame: Frame;
  /** Frames the cue stays on screen, `endFrame - startFrame`. */
  durationFrames: number;
  /** Cue variables with manifest defaults merged under the cue values. */
  vars: Record<string, unknown>;
  /** Anchor the cue landed through, with its resolved frame. */
  anchor: ResolvedCueAnchor;
  /** Position of this cue in the edit cue list, for key paths. */
  cueIndex: number;
  /**
   * Registry component effects on this cue, with each component's
   * manifest defaults merged under its cue values (task P5.13).
   * Present only when the cue as written carried effects.
   */
  effects?: CueEffect[];
}

/**
 * Outcome of {@link resolveCues}: every cue that resolved cleanly,
 * plus every finding, in cue order (constitution C4 reports all
 * problems at once instead of stopping at the first).
 */
export interface ResolveCuesResult {
  /** Cues that resolved with no finding against them. */
  resolved: ResolvedCue[];
  /** Every problem found, in cue order. */
  findings: Finding[];
}

/**
 * Builds one cue finding from its registered code, so every cue
 * problem carries the registry severity, hint default, and docs page.
 *
 * @param code - One of the `CR-E61xx` cue codes above.
 * @param message - One sentence, what is wrong, naming the value.
 * @param hint - One sentence, the exact fix.
 * @param location - Key path into the edit, and the resolved frame.
 * @param data - Machine-readable detail for tooling.
 * @returns The finding.
 */
function cueFinding(
  code: string,
  message: string,
  hint: string,
  location?: Finding['location'],
  data?: Record<string, unknown>,
): Finding {
  return finding(code, {
    message,
    hint,
    ...(location === undefined ? {} : { location }),
    ...(data === undefined ? {} : { data }),
  });
}

/**
 * Builds the throwable anchor error {@link resolveCueAnchor} raises.
 *
 * @param message - What is wrong, naming the offending value.
 * @param hint - The exact fix.
 * @param keyPath - Key path of the anchor part at fault.
 * @param data - Machine-readable detail for tooling.
 * @returns The error to throw.
 */
function anchorError(
  message: string,
  hint: string,
  keyPath: string,
  data: Record<string, unknown>,
): CutwrightError {
  return new CutwrightError(cueFinding(CUE_ANCHOR_CODE, message, hint, { keyPath }, data));
}

/**
 * Finds one timeline segment by id during anchor resolution.
 *
 * @param context - Timeline the segment belongs to.
 * @param segmentId - Segment id the anchor names.
 * @param keyPath - Key path of the anchor segment key.
 * @returns The segment.
 * @throws {CutwrightError} `CR-E6105` when no segment carries the id.
 */
function segmentById(
  context: CueResolutionContext,
  segmentId: string,
  keyPath: string,
): CueTimelineSegment {
  const segment = context.segments.find((candidate) => candidate.id === segmentId);
  if (segment === undefined) {
    const knownIds = context.segments.map((candidate) => `'${candidate.id}'`).join(', ');
    throw anchorError(
      `Cue anchor names unknown segment '${segmentId}'.`,
      `Anchor to a segment id from the edit segments list (${knownIds === '' ? 'no segments are available' : knownIds}).`,
      keyPath,
      { segment: segmentId },
    );
  }
  return segment;
}

/**
 * Resolves one cue anchor to its exact frame on the timeline.
 *
 * Word matching is exact text equality against the aligned words, the
 * same rule the block runtime `wordFrame` helper uses: a silent
 * normalisation could anchor a cue to the wrong occurrence of a
 * repeated word. A seconds anchor converts at the timeline rate with
 * nearest rounding, the compiler's rule, so lint and run agree.
 * Duplicate marker names resolve to the first recorded marker, as
 * the runtime does.
 *
 * Length reason (quality section 1): every anchor kind shares the
 * key-path wording and the {@link anchorError} builder, so one
 * function keeps those in step; per-kind helpers would repeat both.
 *
 * @param at - Anchor as written in the edit, already schema-checked.
 * @param context - Frame-space timeline and rate to resolve against.
 * @param cueIndex - Cue position in the edit list, for key paths.
 * @returns The resolved anchor with its segment and word facts.
 * @throws {CutwrightError} `CR-E6105` at the offending anchor key path
 *   when the segment, word occurrence, or marker does not exist, or
 *   the frame or seconds value is malformed.
 */
export function resolveCueAnchor(
  at: CueAt,
  context: CueResolutionContext,
  cueIndex = 0,
): ResolvedCueAnchor {
  const keyPathPrefix = `cues[${String(cueIndex)}].at`;
  if (at.word !== undefined && at.segment !== undefined) {
    const segment = segmentById(context, at.segment, `${keyPathPrefix}.segment`);
    const occurrence = at.occurrence ?? 0;
    const matches = matchingWords(context.words, segment.id, at.word);
    const match = matches[occurrence];
    if (match === undefined) {
      throw anchorError(
        `Cue anchor word '${at.word}' occurrence ${String(occurrence)} was not found in segment '${segment.id}'.`,
        `Use a word segment '${segment.id}' actually speaks (${String(matches.length)} matching word(s) there), or fix the occurrence index.`,
        `${keyPathPrefix}.word`,
        { segment: segment.id, word: at.word, occurrence },
      );
    }
    return {
      kind: 'word',
      frame: match.startFrame,
      segmentId: segment.id,
      word: at.word,
      occurrence,
    };
  }
  if (at.segment !== undefined) {
    const segment = segmentById(context, at.segment, `${keyPathPrefix}.segment`);
    return {
      kind: 'segment',
      frame: at.segmentEnd === true ? segment.endFrame : segment.startFrame,
      segmentId: segment.id,
    };
  }
  if (at.frame !== undefined) {
    if (!Number.isInteger(at.frame) || at.frame < 0) {
      throw anchorError(
        `Cue anchor frame ${String(at.frame)} is not a whole frame at or after 0.`,
        'Use a whole frame number in the anchor, or convert the time to seconds.',
        `${keyPathPrefix}.frame`,
        { frame: at.frame },
      );
    }
    return { kind: 'frame', frame: toFrame(at.frame) };
  }
  if (at.seconds !== undefined) {
    let frame: Frame;
    try {
      frame = secondsToFrame(at.seconds, context.rate, 'nearest');
    } catch (error) {
      if (error instanceof CutwrightError) {
        throw anchorError(
          `Cue anchor seconds ${String(at.seconds)} cannot become a frame: ${error.finding.message}`,
          'Use a non-negative time in seconds the timeline rate can convert.',
          `${keyPathPrefix}.seconds`,
          { seconds: at.seconds },
        );
      }
      throw error;
    }
    return { kind: 'frame', frame };
  }
  if (at.marker !== undefined) {
    const marker = context.markers.find((candidate) => candidate.name === at.marker);
    if (marker === undefined) {
      const knownNames = context.markers.map((candidate) => `'${candidate.name}'`).join(', ');
      throw anchorError(
        `Cue anchor names unknown marker '${at.marker}'.`,
        `Anchor to a marker from the edit markers list (${knownNames === '' ? 'no markers are available' : knownNames}), or add the marker.`,
        `${keyPathPrefix}.marker`,
        { marker: at.marker },
      );
    }
    return { kind: 'marker', frame: marker.frame };
  }
  throw anchorError(
    `Cue ${String(cueIndex)} anchor names no word, segment, frame, seconds, or marker.`,
    'Give the anchor exactly one kind; a word anchor also needs its segment.',
    keyPathPrefix,
    {},
  );
}

/**
 * whether a manifest variable carries a usable default: an own
 * `default` property that is not `undefined`, the rule manifest lint
 * uses, so an absent default and an explicit empty one stay distinct
 * only where the manifest author wrote one.
 *
 * @param variable - Variable to inspect.
 * @returns True when the variable has a default a cue may omit.
 */
function hasDefault(variable: BlockVariable): boolean {
  return Object.hasOwn(variable, 'default') && variable.default !== undefined;
}

/**
 * Checks one cue-set variable value against its manifest type: a
 * number must be finite, an enum must stay inside its values list,
 * and the string-like types (string, color) must be strings. Color
 * values are not hex-checked here because a cue may name a preset
 * palette token instead of a literal color.
 *
 * @param variable - Manifest variable the cue set.
 * @param value - Value the cue set for it.
 * @param blockName - Manifest name, for messages.
 * @param cueIndex - Cue position in the edit list, for key paths.
 * @returns The finding, or undefined when the value fits.
 */
function variableTypeFinding(
  variable: BlockVariable,
  value: unknown,
  blockName: string,
  cueIndex: number,
): Finding | undefined {
  const keyPath = `cues[${String(cueIndex)}].vars.${variable.id}`;
  const data = { block: blockName, variable: variable.id };
  switch (variable.type) {
    case 'number': {
      if (typeof value === 'number' && Number.isFinite(value)) {
        return undefined;
      }
      return cueFinding(
        CUE_VARIABLE_CODE,
        `Cue variable '${variable.id}' of block '${blockName}' must be a finite number; got ${valueKindName(value)}.`,
        `Set cues[${String(cueIndex)}].vars.${variable.id} to a number.`,
        { keyPath },
        data,
      );
    }
    case 'boolean': {
      if (typeof value === 'boolean') {
        return undefined;
      }
      return cueFinding(
        CUE_VARIABLE_CODE,
        `Cue variable '${variable.id}' of block '${blockName}' must be a boolean; got ${valueKindName(value)}.`,
        `Set cues[${String(cueIndex)}].vars.${variable.id} to true or false.`,
        { keyPath },
        data,
      );
    }
    case 'enum': {
      if (typeof value !== 'string') {
        return cueFinding(
          CUE_VARIABLE_CODE,
          `Cue variable '${variable.id}' of block '${blockName}' must be a string; got ${valueKindName(value)}.`,
          `Set cues[${String(cueIndex)}].vars.${variable.id} to one of its manifest values.`,
          { keyPath },
          data,
        );
      }
      if (variable.values !== undefined && !variable.values.includes(value)) {
        return cueFinding(
          CUE_VARIABLE_CODE,
          `Cue variable '${variable.id}' of block '${blockName}' is '${value}', which is not one of its manifest values.`,
          `Set cues[${String(cueIndex)}].vars.${variable.id} to one of: ${variable.values.join(', ')}.`,
          { keyPath },
          { ...data, allowedValues: variable.values },
        );
      }
      return undefined;
    }
    case 'media': {
      // A media variable takes a media-store hash (task P5.13), not a
      // path: the generator resolves the hash to a staged asset, so a
      // cue naming a loose file here would render from the wrong place.
      if (isMediaStoreHash(value)) {
        return undefined;
      }
      return cueFinding(
        CUE_VARIABLE_CODE,
        `Cue variable '${variable.id}' of block '${blockName}' must be a media-store hash; got ${valueKindName(value)}.`,
        `Set cues[${String(cueIndex)}].vars.${variable.id} to the 64-character lowercase hex hash of the object in the media store.`,
        { keyPath },
        data,
      );
    }
    case 'string':
    case 'color': {
      if (typeof value === 'string') {
        return undefined;
      }
      return cueFinding(
        CUE_VARIABLE_CODE,
        `Cue variable '${variable.id}' of block '${blockName}' must be ${variable.type === 'color' ? 'a color string' : 'a string'}; got ${valueKindName(value)}.`,
        `Set cues[${String(cueIndex)}].vars.${variable.id} to text.`,
        { keyPath },
        data,
      );
    }
  }
}

/**
 * Validates one cue's variables against its block manifest (task
 * `CR-E6101`): unknown variables report a did-you-mean suggestion
 * from the schema `suggest` helper, mistyped and out-of-list values
 * name the expected kind, and a variable with no manifest default
 * that the cue never sets is missing. Findings come in a stable
 * order, unknown and mistyped variables in sorted key order, then
 * missing variables in manifest order, so lint output never depends
 * on record insertion order.
 *
 * @param cue - Cue whose variables are checked.
 * @param manifest - Manifest of the cue's block.
 * @param cueIndex - Cue position in the edit list, for key paths.
 * @returns Every variable finding for this cue, possibly none.
 */
export function validateCueVariables(
  cue: Cue,
  manifest: BlockManifest,
  cueIndex: number,
): Finding[] {
  const findings: Finding[] = [];
  const variablesById = new Map<string, BlockVariable>();
  for (const variable of manifest.variables) {
    variablesById.set(variable.id, variable);
  }
  const cueVars = cue.vars ?? {};
  for (const key of Object.keys(cueVars).sort()) {
    const variable = variablesById.get(key);
    if (variable === undefined) {
      const suggestion = suggest(key, [...variablesById.keys()])[0];
      findings.push(
        cueFinding(
          CUE_VARIABLE_CODE,
          `Cue variable '${key}' is not a variable of block '${manifest.name}'.`,
          suggestion === undefined
            ? `Remove '${key}' from cues[${String(cueIndex)}].vars, or add it to the variables of '${manifest.name}'.`
            : `Did you mean '${suggestion}'? Rename '${key}' to '${suggestion}' in cues[${String(cueIndex)}].vars.`,
          { keyPath: `cues[${String(cueIndex)}].vars.${key}` },
          {
            block: manifest.name,
            variable: key,
            ...(suggestion === undefined ? {} : { suggestion }),
          },
        ),
      );
      continue;
    }
    const typeFinding = variableTypeFinding(variable, cueVars[key], manifest.name, cueIndex);
    if (typeFinding !== undefined) {
      findings.push(typeFinding);
    }
  }
  for (const variable of manifest.variables) {
    if (Object.hasOwn(cueVars, variable.id) || hasDefault(variable)) {
      continue;
    }
    findings.push(
      cueFinding(
        CUE_VARIABLE_CODE,
        `Cue variable '${variable.id}' of block '${manifest.name}' is required but the cue does not set it.`,
        `Set cues[${String(cueIndex)}].vars.${variable.id}, or give '${variable.id}' a default in the manifest of '${manifest.name}'.`,
        { keyPath: `cues[${String(cueIndex)}].vars.${variable.id}` },
        { block: manifest.name, variable: variable.id },
      ),
    );
  }
  return findings;
}

/**
 * Finds the manifest of one cue effect component: the name may be
 * the installed component name (`camera-shake`) or its full registry
 * block name (`registry/camera-shake`), matching how cue authors
 * write effects (task P5.13).
 *
 * @param manifests - Block manifests by name, from block discovery.
 * @param componentName - Component name as written in the cue effect.
 * @returns The component manifest, or undefined when none matches.
 */
export function findEffectComponentManifest(
  manifests: ReadonlyMap<string, BlockManifest>,
  componentName: string,
): BlockManifest | undefined {
  const trimmedName = componentName.trim();
  const registryName = trimmedName.startsWith('registry/')
    ? trimmedName
    : `registry/${trimmedName}`;
  return manifests.get(trimmedName) ?? manifests.get(registryName);
}

/**
 * Tells whether one manifest is an installed registry component:
 * its composition lives under a `components` folder, the layout
 * `blocks add` uses for components (task P5.14). Only components may
 * be merged into a cue scene as effects; a plain block mounts whole.
 *
 * @param manifest - Manifest to test.
 * @returns True when the manifest composition is a component.
 */
function isComponentManifest(manifest: BlockManifest): boolean {
  return manifest.composition.split(/[\\/]/).includes('components');
}

/**
 * Names the installed components a did-you-mean suggestion may offer:
 * both the short installed name and the full registry name of every
 * component manifest, so a cue author finds the spelling they meant.
 *
 * @param manifests - Block manifests by name.
 * @returns Candidate component names, short forms first.
 */
function effectComponentCandidates(manifests: ReadonlyMap<string, BlockManifest>): string[] {
  const candidates: string[] = [];
  for (const manifest of manifests.values()) {
    if (!isComponentManifest(manifest)) {
      continue;
    }
    candidates.push(manifest.name);
    if (manifest.name.startsWith('registry/')) {
      candidates.push(manifest.name.slice('registry/'.length));
    }
  }
  return candidates;
}

/**
 * Validates one cue's `effects` against the installed registry
 * components (task P5.13): an unknown component reports
 * `CR-E6110` with a did-you-mean suggestion, a block that is not a
 * component reports `CR-E1104`, and each effect's variables are
 * validated against the component manifest with `CR-E6101`, the
 * key paths rewritten to the effect that owns the value
 * (`cues[i].effects[j].vars.<id>`).
 *
 * @param cue - Cue whose effects are checked.
 * @param manifests - Block manifests by name, from block discovery.
 * @param cueIndex - Cue position in the edit list, for key paths.
 * @returns Every effect finding for this cue, possibly none.
 */
export function validateCueEffects(
  cue: Cue,
  manifests: ReadonlyMap<string, BlockManifest>,
  cueIndex: number,
): Finding[] {
  const findings: Finding[] = [];
  for (const [effectIndex, effect] of (cue.effects ?? []).entries()) {
    const keyPathPrefix = `cues[${String(cueIndex)}].effects[${String(effectIndex)}]`;
    const manifest = findEffectComponentManifest(manifests, effect.component);
    if (manifest === undefined) {
      const suggestion = suggest(effect.component, effectComponentCandidates(manifests))[0];
      findings.push(
        cueFinding(
          CUE_UNKNOWN_BLOCK_CODE,
          `Cue effect '${effect.component}' on cue ${String(cueIndex)} is not an installed registry component.`,
          suggestion === undefined
            ? 'Install the component with cutwright blocks add, then name it in the effect component key.'
            : `Did you mean '${suggestion}'? Rename '${effect.component}' to '${suggestion}' in ${keyPathPrefix}.component.`,
          { keyPath: `${keyPathPrefix}.component` },
          {
            component: effect.component,
            cueIndex,
            ...(suggestion === undefined ? {} : { suggestion }),
          },
        ),
      );
      continue;
    }
    if (!isComponentManifest(manifest)) {
      findings.push(
        cueFinding(
          'CR-E1104',
          `Cue effect '${effect.component}' on cue ${String(cueIndex)} names block '${manifest.name}', which is not a registry component.`,
          'Use a component installed by cutwright blocks add (its composition lives under compositions/components/), or place the block as its own cue.',
          { keyPath: `${keyPathPrefix}.component` },
          { component: effect.component, block: manifest.name, cueIndex },
        ),
      );
      continue;
    }
    const syntheticCue: Cue = {
      block: manifest.name,
      at: cue.at,
      layer: cue.layer,
      ...(effect.vars === undefined ? {} : { vars: effect.vars }),
    };
    for (const findingItem of validateCueVariables(syntheticCue, manifest, cueIndex)) {
      const location = findingItem.location;
      const rewrittenKeyPath =
        location?.keyPath?.replace('].vars.', `].effects[${String(effectIndex)}].vars.`) ??
        location?.keyPath;
      findings.push({
        ...findingItem,
        hint: findingItem.hint.replace(`cues[${String(cueIndex)}].vars.`, `${keyPathPrefix}.vars.`),
        ...(rewrittenKeyPath === undefined
          ? {}
          : { location: { ...location, keyPath: rewrittenKeyPath } }),
      });
    }
  }
  return findings;
}

/**
 * Applies one manifest duration rule to a resolved anchor: a numeric
 * default lasts that many frames, `until_segment_end` lasts until
 * the anchored segment ends, and either way the result must clear
 * the manifest minimum. Failures append `CR-E6106` findings instead
 * of returning a timing, so the caller can exclude the cue while
 * still collecting its other findings; a manifest duration too large
 * to convert to frames is reported the same way, never thrown.
 *
 * Length reason (quality section 1): the two duration rules share the
 * minimum-duration check and its finding wording, so one function keeps
 * the zero-length and below-minimum reports in one order.
 *
 * @param manifest - Manifest of the cue's block.
 * @param anchor - Anchor already resolved to a frame.
 * @param context - Timeline and rate the rule converts at.
 * @param cueIndex - Cue position in the edit list, for key paths.
 * @param findings - Findings of this cue, appended to on failure.
 * @returns The end frame and duration, or undefined when the rule fails.
 */
function cueTiming(
  manifest: BlockManifest,
  anchor: ResolvedCueAnchor,
  context: CueResolutionContext,
  cueIndex: number,
  findings: Finding[],
): { endFrame: Frame; durationFrames: number } | undefined {
  // A schema-valid but near-overflow manifest duration (for example
  // ~1e308 s) makes secondsToFrame/toFrame throw CR-E1001. Convert
  // that throw into this cue's CR-E6106 finding so resolveCues keeps
  // its collect-all-findings contract for every other cue.
  let minFrames: number;
  let endFrame: Frame;
  let durationFrames: number;
  try {
    minFrames = secondsToFrame(manifest.duration.min_s, context.rate, 'nearest');
    if (manifest.duration.default === 'until_segment_end') {
      const segment =
        anchor.segmentId === undefined
          ? undefined
          : context.segments.find((candidate) => candidate.id === anchor.segmentId);
      if (segment === undefined) {
        findings.push(
          cueFinding(
            CUE_DURATION_CODE,
            `Cue ${String(cueIndex)} of block '${manifest.name}' runs until its segment ends, but its anchor names no segment.`,
            'Anchor the cue to a segment or a word in a segment, or change the block duration default.',
            { keyPath: `cues[${String(cueIndex)}].at`, frame: anchor.frame },
            { block: manifest.name, cueIndex },
          ),
        );
        return undefined;
      }
      endFrame = segment.endFrame;
      durationFrames = endFrame - anchor.frame;
    } else {
      durationFrames = secondsToFrame(manifest.duration.default, context.rate, 'nearest');
      endFrame = toFrame(anchor.frame + durationFrames);
    }
  } catch (error) {
    if (!(error instanceof CutwrightError)) {
      throw error;
    }
    findings.push(
      cueFinding(
        CUE_DURATION_CODE,
        `Cue ${String(cueIndex)} of block '${manifest.name}' has a manifest duration that cannot become frames: ${error.finding.message}`,
        'Lower the block manifest minimum or default duration to a value the timeline rate can convert.',
        { keyPath: `cues[${String(cueIndex)}].at`, frame: anchor.frame },
        {
          block: manifest.name,
          cueIndex,
          minSeconds: manifest.duration.min_s,
          defaultDuration: manifest.duration.default,
        },
      ),
    );
    return undefined;
  }
  if (durationFrames <= 0) {
    findings.push(
      cueFinding(
        CUE_DURATION_CODE,
        `Cue ${String(cueIndex)} of block '${manifest.name}' would last ${String(durationFrames)} frames.`,
        'Anchor the cue earlier so it stays on screen for at least one frame.',
        { keyPath: `cues[${String(cueIndex)}].at`, frame: anchor.frame },
        { block: manifest.name, cueIndex, durationFrames },
      ),
    );
    return undefined;
  }
  if (durationFrames < minFrames) {
    findings.push(
      cueFinding(
        CUE_DURATION_CODE,
        `Cue ${String(cueIndex)} of block '${manifest.name}' lasts ${String(durationFrames)} frames, below its manifest minimum of ${String(minFrames)} frames (${String(manifest.duration.min_s)} s).`,
        'Anchor the cue earlier, or lower the minimum duration in the block manifest.',
        { keyPath: `cues[${String(cueIndex)}].at`, frame: anchor.frame },
        { block: manifest.name, cueIndex, durationFrames, minFrames },
      ),
    );
    return undefined;
  }
  return { endFrame, durationFrames };
}

/**
 * Resolves every cue of an edit against its timeline and manifests,
 * collecting all findings in cue order instead of stopping at the
 * first (constitution C4). A cue with any finding stays out of the
 * resolved list, because a half-resolved cue would render at the
 * wrong frame or with the wrong variables; its neighbouring cues
 * still resolve. This function runs long because block, layer,
 * variable, anchor, and duration checks share one per-cue finding
 * order, so splitting it would repeat that ordering.
 *
 * @param cues - Cues as written in the edit, already schema-checked.
 * @param manifests - Block manifests by name, from block discovery.
 * @param context - Frame-space timeline and rate to resolve against.
 * @returns The resolved cues and every finding, in cue order.
 */
export function resolveCues(
  cues: readonly Cue[],
  manifests: ReadonlyMap<string, BlockManifest>,
  context: CueResolutionContext,
): ResolveCuesResult {
  const resolved: ResolvedCue[] = [];
  const findings: Finding[] = [];
  cues.forEach((cue, cueIndex) => {
    const manifest = manifests.get(cue.block);
    if (manifest === undefined) {
      findings.push(
        cueFinding(
          CUE_UNKNOWN_BLOCK_CODE,
          `Cue ${String(cueIndex)} names unknown block '${cue.block}'.`,
          `Run cutwright blocks list and use a block name it prints in cues[${String(cueIndex)}].block.`,
          { keyPath: `cues[${String(cueIndex)}].block` },
          { block: cue.block, cueIndex },
        ),
      );
      // Collect-all-findings contract (C4): a bad anchor on an unknown-block
      // cue is a second, independent problem, so resolve the anchor too
      // and report its finding beside the block one.
      try {
        resolveCueAnchor(cue.at, context, cueIndex);
      } catch (error) {
        if (error instanceof CutwrightError) {
          findings.push(error.finding);
        } else {
          throw error;
        }
      }
      return;
    }
    const cueFindings: Finding[] = [];
    if (!manifest.layer.includes(cue.layer)) {
      cueFindings.push(
        cueFinding(
          CUE_LAYER_CODE,
          `Cue ${String(cueIndex)} of block '${cue.block}' sits on layer '${cue.layer}', which the block does not allow.`,
          `Place the cue on one of its manifest layers: ${manifest.layer.join(', ')}.`,
          { keyPath: `cues[${String(cueIndex)}].layer` },
          { block: cue.block, cueIndex, layer: cue.layer },
        ),
      );
    }
    cueFindings.push(...validateCueVariables(cue, manifest, cueIndex));
    // Registry component effects (task P5.13) validate against their
    // own manifests beside the block variables, in the same per-cue
    // finding order, so one cue reports every problem at once.
    cueFindings.push(...validateCueEffects(cue, manifests, cueIndex));
    let anchor: ResolvedCueAnchor | undefined;
    try {
      anchor = resolveCueAnchor(cue.at, context, cueIndex);
    } catch (error) {
      if (error instanceof CutwrightError) {
        cueFindings.push(error.finding);
      } else {
        throw error;
      }
    }
    const timing =
      anchor === undefined
        ? undefined
        : cueTiming(manifest, anchor, context, cueIndex, cueFindings);
    if (cueFindings.length === 0 && anchor !== undefined && timing !== undefined) {
      const vars: Record<string, unknown> = {};
      for (const variable of manifest.variables) {
        if (hasDefault(variable)) {
          vars[variable.id] = variable.default;
        }
      }
      Object.assign(vars, cue.vars ?? {});
      // Effect variables resolve like block variables: the component
      // manifest defaults sit under the values the cue set, so the
      // generator only ever sees complete effect variables.
      const effects: CueEffect[] | undefined =
        cue.effects === undefined
          ? undefined
          : cue.effects.map((effect) => {
              const componentManifest = findEffectComponentManifest(manifests, effect.component);
              const effectVars: Record<string, unknown> = {};
              for (const variable of componentManifest?.variables ?? []) {
                if (hasDefault(variable)) {
                  effectVars[variable.id] = variable.default;
                }
              }
              Object.assign(effectVars, effect.vars ?? {});
              return { component: effect.component, vars: effectVars };
            });
      resolved.push({
        block: cue.block,
        layer: cue.layer,
        startFrame: anchor.frame,
        endFrame: timing.endFrame,
        durationFrames: timing.durationFrames,
        vars,
        anchor,
        cueIndex,
        ...(effects === undefined ? {} : { effects }),
      });
    }
    findings.push(...cueFindings);
  });
  return { resolved, findings };
}
