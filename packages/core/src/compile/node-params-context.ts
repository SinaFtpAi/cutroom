import type { Edit } from '@cutwright/schema';

import type { Rate } from '../time.js';

import {
  RENDER_DRAFT_DEFAULT_ENCODE_PRESET,
  RENDER_DRAFT_HEIGHT_PX,
  RENDER_FINAL_DEFAULT_ENCODE_PRESET,
} from './constants.js';
import { compileError } from './errors.js';
import type { CompletePreset } from './errors.js';
import type { CompiledSegment } from './segments.js';

/**
 * Everything a node params builder reads.
 */
export interface NodeParamsContext {
  /** Edit spec being compiled. */
  edit: Edit;
  /** Complete resolved preset. */
  preset: CompletePreset;
  /** Timeline rate derived from the preset. */
  rate: Rate;
  /** Folder paths in the edit resolve against. */
  editDir: string;
  /** Segments already converted to frames. */
  compiledSegments: CompiledSegment[];
  /** Footage source id, for a per-source node. */
  sourceId?: string;
  /** Resolved absolute source path, for a per-source node. */
  resolvedSourcePath?: string;
  /** Resolved absolute source path per source id, for segment params. */
  sourcePathsById: ReadonlyMap<string, string>;
  /** Caption fonts folder from run wiring, for a libass final encode. */
  fontsDir?: string;
  /** Sorted font-content manifest of `fontsDir`, for the encode cache key. */
  fontsManifest?: Readonly<Record<string, string>>;
  /** Render profile chosen by the caller, for the `encode` params. */
  renderProfile?: 'draft' | 'final';
  /** Absolute workspace folder, when known, for block and sound paths. */
  workspaceDir?: string;
  /** Workspace-relative blocks folder from the workspace paths. */
  workspaceBlocksPath?: string;
  /** Absolute built-in blocks folder, when known, for compose-layers. */
  builtinBlocksDir?: string;
  /** Loaded block manifests for the cues params, from {@link CompileOptions}. */
  blockManifests?: readonly unknown[];
  /**
   * Per-key-path preset layer origins from the resolved preset, so a
   * value a creator or edit layer set can be told apart from the same
   * value the base preset carries (fix round, findings 3 and 7).
   */
  presetOrigin: Readonly<Record<string, string>>;
}

/**
 * Tests whether one preset key path was set by a layer beyond the base
 * preset: the base layers are named `base` or `base/<kind>`, while a
 * creator preset layer carries the preset name and edit overrides carry
 * `edit`. A value the base preset itself carries is the v0 expectation a
 * warning covers; a value set beyond the base is an explicit request the
 * compiler must honour or refuse (fix round, findings 3 and 7).
 *
 * @param presetOrigin - Per-key-path layer origins of the resolved preset.
 * @param keyPath - Key path to test, such as `camera.anchor`.
 * @returns True when a non-base layer set the key path.
 */
export function originBeyondBase(
  presetOrigin: Readonly<Record<string, string>>,
  keyPath: string,
): boolean {
  const origin = presetOrigin[keyPath];
  return origin !== undefined && origin !== 'base' && !origin.startsWith('base/');
}

/**
 * Reads one numeric engine parameter from a preset `nodes.<kind>` record,
 * under any of its accepted spellings (the node params use camelCase, a
 * preset layer may write snake_case). A value that is not a finite number
 * reads as unset, so the node params take their schema defaults instead
 * of carrying preset text into a strict integer param.
 *
 * @param entry - The preset `nodes.<kind>` record, possibly empty.
 * @param keys - Spellings to try, in preference order.
 * @returns The first numeric value found, or undefined.
 */
export function nodeEngineNumberParam(
  entry: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    const value: unknown = entry[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
  }
  return undefined;
}

/**
 * Rounds a pixel count to the nearest even number, at least 2:
 * yuv420p pictures need even sides. Mirrors the same rounding in
 * `resolveRenderProfile` (`packages/render/src/profile.ts`); keep in
 * step with it.
 *
 * @param pixels - Pixel count to round.
 * @returns The nearest even pixel count.
 */
export function roundToEvenPixels(pixels: number): number {
  return Math.max(2, Math.round(pixels / 2) * 2);
}

/**
 * Resolves the `encode` node params of one render profile (task
 * P8.08, audit #5b M4), matching `EncodeParamsSchema` in
 * `packages/nodes/src/encode.ts`: a draft scales the preset format
 * down to the preset draft height (720 px when unset, never up),
 * a final keeps the preset size, and each profile takes its x264
 * encode preset from the preset `render` section or the profile
 * default. This mirrors `resolveRenderProfile(profile, format,
 * preset.render)` in `packages/render/src/profile.ts` because core
 * cannot import that package (render depends on core).
 *
 * @param profile - Render profile chosen by the caller.
 * @param format - Preset format size in pixels.
 * @param renderPreset - Preset `render` section, when set.
 * @returns Params the `encode` node schema accepts unchanged.
 */
export function resolveProfileEncodeParams(
  profile: 'draft' | 'final',
  format: { width: number; height: number },
  renderPreset: CompletePreset['render'],
): { profile: 'draft' | 'final'; width: number; height: number; encodePreset: string } {
  if (profile === 'draft') {
    const draftHeightPx = renderPreset?.draft?.height ?? RENDER_DRAFT_HEIGHT_PX;
    const size =
      format.height <= draftHeightPx
        ? { width: format.width, height: format.height }
        : {
            width: roundToEvenPixels(format.width * (draftHeightPx / format.height)),
            height: roundToEvenPixels(format.height * (draftHeightPx / format.height)),
          };
    return {
      profile,
      width: size.width,
      height: size.height,
      encodePreset: renderPreset?.draft?.encode ?? RENDER_DRAFT_DEFAULT_ENCODE_PRESET,
    };
  }
  return {
    profile,
    width: format.width,
    height: format.height,
    encodePreset: renderPreset?.final?.encode ?? RENDER_FINAL_DEFAULT_ENCODE_PRESET,
  };
}

/**
 * Computes the declared timeline length in frames from the compiled
 * segments: each segment's declared span after its head and tail skips.
 * The music build needs the target reel duration so the bed loops whole
 * bars to the timeline instead of stopping at its picked section, and
 * the matte range needs a nonzero end frame at compile time before the
 * measured edges exist.
 *
 * @param compiledSegments - Segments already converted to frames.
 * @returns Total declared timeline frames, at least one.
 */
export function compiledTimelineFrames(compiledSegments: readonly CompiledSegment[]): number {
  let frames = 0;
  for (const segment of compiledSegments) {
    const span =
      segment.endFrame - segment.startFrame - segment.skipBeforeFrames - segment.skipAfterFrames;
    frames += Math.max(0, span);
  }
  return Math.max(1, frames);
}

/**
 * Refuses a music bed section whose end is not after its start at
 * compile time (task P6.09 fix round, finding 4): the edit schema
 * accepts any seconds pair, and the music node schema would reject the
 * inverted range only after all upstream work. The error carries the
 * `sound.bed.section` key path so lint and run point at the edit line.
 *
 * @param edit - Edit spec being compiled.
 * @throws {CutwrightError} `CR-E4601` at `sound.bed.section` when the
 *   section is zero-length or reversed.
 */
export function validateBedSection(edit: Edit): void {
  const section = edit.sound?.bed?.section;
  if (section === undefined) {
    return;
  }
  if (section[1] <= section[0]) {
    throw compileError(
      `Music bed section [${String(section[0])}, ${String(section[1])}] must end after it starts.`,
      'Set sound.bed.section to a [from, to] pair in seconds with the second value larger than the first.',
      'sound.bed.section',
      { section, reason: 'bed-section-inverted' },
    );
  }
}
