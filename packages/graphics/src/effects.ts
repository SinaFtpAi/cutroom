import { finding } from '@cutroom/core';
import type { Finding } from '@cutroom/core';
import type { BlockManifest, Cue } from '@cutroom/schema';

import { componentSceneFragment, prefixComponentIds } from './components.js';
import { findEffectComponentManifest, validateCueEffects } from './cues.js';
import { compositionIdOf } from './generator.js';

export { validateCueEffects } from './cues.js';

/**
 * Cue effects resolved for the composition generator (task P5.13):
 * a registry component applied to a cue spans the cue's frames, its
 * variables carry the component manifest defaults under the cue
 * values, and its scene markup is merged-ready with every id
 * prefixed by the effect's unique element id, so two uses of one
 * component — even on one cue — never collide. Validation itself
 * lives with the cue lifecycle in `cues.ts` (`validateCueEffects`,
 * re-exported here); this module owns turning a valid cue into the
 * merge facts the generator mounts.
 */

/** Finding code for a component composition text the caller did not supply. */
const PATH_NOT_FOUND_CODE = 'CR-E8002';

/**
 * One cue effect resolved for generation: the component, its mount
 * facts, its complete variables, its cue timing, and its prefixed
 * scene markup.
 */
export interface ResolvedCueEffect {
  /** Component name as written in the cue effect. */
  component: string;
  /** Component block manifest name, such as `registry/camera-shake`. */
  blockName: string;
  /** Position of the cue in the edit cue list. */
  cueIndex: number;
  /** Position of this effect within the cue's effects list. */
  effectIndex: number;
  /**
   * Unique element id for the effect mount:
   * `cue-<cueIndex>-effect-<effectIndex>-<component slug>`. The slug
   * comes from the component name as written, and the cue and effect
   * indexes make two uses of one component distinct.
   */
  elementId: string;
  /** Composition source path from the page root, in staged form. */
  compositionSrc: string;
  /** The component composition's own `data-composition-id`. */
  compositionId: string;
  /** Component variables with manifest defaults merged under cue values. */
  vars: Record<string, unknown>;
  /** First frame of the effect, inclusive (the cue start). */
  startFrame: number;
  /** First frame after the effect, exclusive (the cue end). */
  endFrame: number;
  /** Component scene markup with every id prefixed by `elementId`. */
  sceneMarkup: string;
}

/** Outcome of {@link resolveCueEffects}. */
export interface ResolveCueEffectsResult {
  /** Resolved effects in cue order; empty when any finding fired. */
  effects: ResolvedCueEffect[];
  /** Every validation finding for the cue's effects. */
  findings: Finding[];
}

/** Options for {@link resolveCueEffects}. */
export interface ResolveCueEffectsOptions {
  /** Cue as written in the edit, carrying its `effects`. */
  cue: Cue;
  /** Position of the cue in the edit cue list, for ids and key paths. */
  cueIndex: number;
  /** First frame of the resolved cue, inclusive. */
  startFrame: number;
  /** First frame after the resolved cue, exclusive. */
  endFrame: number;
  /** Block manifests by name, from block discovery. */
  manifests: ReadonlyMap<string, BlockManifest>;
  /** Component composition texts by component manifest name. */
  componentTexts: ReadonlyMap<string, string>;
}

/**
 * Slugs one component name into an element-id fragment: path
 * separators and every other non-id character become dashes.
 *
 * @param componentName - Component name as written in the cue.
 * @returns The slug fragment.
 */
function componentSlugOf(componentName: string): string {
  return componentName.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'component';
}

/**
 * Resolves one cue's registry component effects for the generator:
 * validates them first (unknown components, non-components, and bad
 * variables are findings and resolve nothing), then merges each
 * component's manifest defaults under its cue values, stamps the
 * cue timing on every effect, and prefixes the component scene ids
 * with the effect's unique element id. The generator mounts each
 * resolved effect beside its cue block with that element id, so the
 * ids in the page never collide.
 *
 * @param options - Cue, timing, manifests, and component texts.
 * @returns The resolved effects, or the findings that stopped them.
 */
export function resolveCueEffects(options: ResolveCueEffectsOptions): ResolveCueEffectsResult {
  const findings = validateCueEffects(options.cue, options.manifests, options.cueIndex);
  if (findings.length > 0) {
    return { effects: [], findings };
  }
  const effects: ResolvedCueEffect[] = [];
  const resolutionFindings: Finding[] = [];
  for (const [effectIndex, effect] of (options.cue.effects ?? []).entries()) {
    const manifest = findEffectComponentManifest(options.manifests, effect.component);
    // Validation just proved the manifest exists; the guard keeps the
    // type checker honest without a non-null assertion.
    if (manifest === undefined) {
      continue;
    }
    const componentText = options.componentTexts.get(manifest.name);
    if (componentText === undefined) {
      resolutionFindings.push(
        finding(PATH_NOT_FOUND_CODE, {
          message: `Composition for component '${manifest.name}' was not supplied to the effect resolver.`,
          hint: `Read the composition of '${manifest.name}' and pass its text in componentTexts, keyed by '${manifest.name}'.`,
          location: {
            keyPath: `cues[${String(options.cueIndex)}].effects[${String(effectIndex)}].component`,
          },
          data: { block: manifest.name, component: effect.component, cueIndex: options.cueIndex },
        }),
      );
      continue;
    }
    const elementId = `cue-${String(options.cueIndex)}-effect-${String(effectIndex)}-${componentSlugOf(effect.component)}`;
    const vars: Record<string, unknown> = {};
    for (const variable of manifest.variables) {
      if (Object.hasOwn(variable, 'default')) {
        vars[variable.id] = variable.default;
      }
    }
    Object.assign(vars, effect.vars ?? {});
    const compositionSegments = manifest.composition
      .split('/')
      .filter((segment) => segment !== '' && segment !== '.');
    const fileStem = (compositionSegments.at(-1) ?? 'component').replace(/\.html$/i, '');
    const compositionId =
      compositionIdOf(componentText) ?? (fileStem.replace(/[^A-Za-z0-9_-]+/g, '') || 'component');
    effects.push({
      component: effect.component,
      blockName: manifest.name,
      cueIndex: options.cueIndex,
      effectIndex,
      elementId,
      compositionSrc: ['blocks', ...manifest.name.split('/'), ...compositionSegments].join('/'),
      compositionId: compositionId === '' ? 'component' : compositionId,
      vars,
      startFrame: options.startFrame,
      endFrame: options.endFrame,
      sceneMarkup: prefixComponentIds(componentSceneFragment(componentText), `${elementId}-`)
        .markup,
    });
  }
  if (resolutionFindings.length > 0) {
    return { effects: [], findings: resolutionFindings };
  }
  return { effects, findings: [] };
}
