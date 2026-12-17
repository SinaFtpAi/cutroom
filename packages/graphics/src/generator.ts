import type { BlockManifest } from '@cutwright/schema';

/**
 * Native HyperFrames block mounting (task P5.14): cue variables reach
 * a block only through HyperFrames' own mechanism, so any registry
 * block works unchanged. The host element this module builds carries
 * the cue values in `data-variable-values`; the mounted composition
 * reads them back bound (`data-var-*`), as CSS custom properties
 * (`var(--id)`), or with `window.__hyperframes.getVariables()`.
 * `window.__CUTWRIGHT__` carries timing data only (see the runtime
 * package) and never variables.
 *
 * This module is the mount half of the composition generator: task
 * P5.04 builds the layer pages that embed these mounts, and the
 * dev-preview staging in `registry.ts` builds a one-block host page
 * from the same mount shape, so preview and render mount a block
 * identically. No Cutwright runtime is required by a mounted block;
 * Cutwright's motion helpers stay optional extras a block may inline.
 */

/**
 * Options for {@link buildBlockMount}: one cue-sized mount of one
 * block composition inside a host page.
 */
export interface BlockMountOptions {
  /** Composition source path as written on the host, such as `compositions/reg-card.html`. */
  compositionSrc: string;
  /** The composition's own `data-composition-id`, such as `reg-card`. */
  compositionId: string;
  /** Mount start on the host timeline, in seconds. */
  startSeconds: number;
  /** Mount duration on the host timeline, in seconds. */
  durationSeconds: number;
  /** Cue variable values carried natively in `data-variable-values`. */
  variables?: Readonly<Record<string, unknown>>;
  /** Optional paint-order track index written as `data-track-index`. */
  trackIndex?: number;
}

/**
 * Escapes one value for a double-quoted HTML attribute. Composition
 * sources and ids are validated slugs elsewhere; escaping quotes and
 * angle brackets keeps a hostile value from breaking out of the
 * attribute anyway.
 *
 * @param value - Attribute value.
 * @returns The escaped value.
 */
function escapeAttributeValue(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/**
 * Builds the host element that mounts one block composition with its
 * cue variables set the HyperFrames-native way: a `clip` div whose
 * `data-composition-src` points at the composition and whose
 * `data-variable-values` carries the cue values as JSON, which
 * HyperFrames layers over the composition's declared defaults for
 * that one mount. The mounted block needs no Cutwright host at all.
 *
 * @param options - Mount source, id, timing, and cue values.
 * @returns The host element markup, with no trailing newline.
 */
export function buildBlockMount(options: BlockMountOptions): string {
  const variableValues = JSON.stringify(options.variables ?? {}).replaceAll("'", '&#39;');
  const trackAttribute =
    options.trackIndex === undefined ? '' : ` data-track-index="${String(options.trackIndex)}"`;
  return (
    `<div class="clip" data-composition-src="${escapeAttributeValue(options.compositionSrc)}"` +
    ` data-composition-id="${escapeAttributeValue(options.compositionId)}"` +
    ` data-start="${String(options.startSeconds)}" data-duration="${String(options.durationSeconds)}"` +
    `${trackAttribute} data-variable-values='${variableValues}'></div>`
  );
}

/**
 * Reads the first `data-composition-id` declared in one composition
 * text: the id a host mount must carry for that composition.
 *
 * @param compositionText - Composition source text.
 * @returns The composition id as written, or undefined when none is declared.
 */
export function compositionIdOf(compositionText: string): string | undefined {
  const match = /\bdata-composition-id\s*=\s*(?:"([^"]+)"|'([^']+)')/.exec(compositionText);
  return match?.[1] ?? match?.[2];
}

/**
 * Returns the sample variable values for one manifest: every variable
 * that declares a default, keyed by id. Variables without a default
 * are absent, so a dev preview shows the composition's own fallback
 * for them exactly as an unmounted preview would.
 *
 * @param manifest - Block manifest to sample.
 * @returns Default values by variable id.
 */
export function sampleVariableValues(manifest: BlockManifest): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const variable of manifest.variables) {
    if (Object.hasOwn(variable, 'default')) {
      values[variable.id] = variable.default;
    }
  }
  return values;
}

/**
 * Returns the preview duration for one manifest, in seconds: the
 * numeric duration default when the manifest declares one, else the
 * minimum duration. An `until_segment_end` default has no fixed
 * length outside a reel, so previews mount the block for its minimum
 * on-screen time.
 *
 * @param manifest - Block manifest to size.
 * @returns Duration in seconds for a standalone preview mount.
 */
export function manifestDurationSeconds(manifest: BlockManifest): number {
  return typeof manifest.duration.default === 'number'
    ? manifest.duration.default
    : manifest.duration.min_s;
}
