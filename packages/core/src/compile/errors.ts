import { z } from 'zod';

import { CutwrightError, finding } from '../findings.js';
import { GRAPH_KIND_NOT_IMPLEMENTED_CODE } from '../graph.js';
import { CompletePresetSchema } from '../preset.js';
import { RATE_23_976, RATE_29_97, RATE_59_94 } from '../time.js';
import type { Rate } from '../time.js';

import { COMPILE_ERROR_CODE } from './constants.js';

/**
 * A complete resolved preset: the value {@link CompletePresetSchema}
 * accepts, with every section present (ruling LA-1). The compiler works
 * in this shape internally so node params never re-check sections that
 * preset resolution already proved complete.
 */
export type CompletePreset = z.infer<typeof CompletePresetSchema>;

/**
 * Builds a `CR-E4601` compile error at one key path of `edit.yaml`.
 *
 * @param message - What is wrong, naming the offending value.
 * @param hint - The exact fix.
 * @param keyPath - Key path into `edit.yaml`, for example `segments[1].source`.
 * @param data - Machine-readable detail for the finding.
 * @returns The error to throw.
 */
export function compileError(
  message: string,
  hint: string,
  keyPath: string,
  data: Record<string, unknown>,
): CutwrightError {
  return new CutwrightError(
    finding(COMPILE_ERROR_CODE, { message, hint, data, location: { keyPath } }),
  );
}

/**
 * Builds the planned-kind refusal: `CR-E4401` naming the kind, thrown by
 * every planned kind's `execute` so a run stops at the first node whose
 * task has not landed instead of inventing partial work.
 *
 * @param kind - Node kind name that is planned but not implemented.
 * @returns The error to throw.
 */
export function plannedKindError(kind: string): CutwrightError {
  return new CutwrightError(
    finding(GRAPH_KIND_NOT_IMPLEMENTED_CODE, {
      message: `Node kind "${kind}" is planned but not implemented yet.`,
      hint: `Implement node kind "${kind}" in its own task before running this plan.`,
      data: { kind },
    }),
  );
}

/**
 * Writes a key path from its segments in the style of `Location.keyPath`
 * (architecture section 4): dot separated keys with bracketed list
 * indexes, for example `format.fps`.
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
 * Guards the resolved preset at the compile boundary and returns it as a
 * {@link CompletePreset}: a preset another layer resolved is re-checked
 * here because a missing or invalid section is an edit-level problem the
 * user must see as one `CR-E4601` finding naming the section, not a
 * crash deep in a params builder (quality section 1 allows this
 * boundary check because the preset crosses into the compiler). The
 * creator check stays separate because the completeness schema leaves
 * `creator` optional for base presets while an edit compile needs it
 * (ruling LA-1).
 *
 * @param value - Resolved preset value to guard.
 * @returns The complete preset.
 * @throws {CutwrightError} `CR-E4601` when the preset is incomplete or
 *   invalid, or carries no creator identity.
 */
export function requireCompletePreset(value: unknown): CompletePreset {
  const parsed = CompletePresetSchema.safeParse(value);
  if (!parsed.success) {
    const keyPaths: string[] = [];
    for (const issue of parsed.error.issues) {
      if (issue.code === 'unrecognized_keys') {
        for (const key of issue.keys) {
          keyPaths.push(joinKeyPath([...issue.path, key]));
        }
      } else {
        keyPaths.push(joinKeyPath(issue.path));
      }
    }
    const uniqueKeyPaths = [...new Set(keyPaths)];
    const listed = uniqueKeyPaths.map((keyPath) => `"${keyPath}"`).join(', ');
    const firstKeyPath = uniqueKeyPaths[0];
    throw compileError(
      `Resolved preset is incomplete or invalid at ${listed}.`,
      'Resolve the preset from complete base and creator layers, or fix the layer that sets the reported key.',
      firstKeyPath === undefined || firstKeyPath === '' ? 'preset' : firstKeyPath,
      { keyPaths: uniqueKeyPaths },
    );
  }
  if (parsed.data.creator === undefined) {
    throw compileError(
      'Resolved preset has no creator identity.',
      'Set creator.id in the creator preset before compiling this edit.',
      'creator',
      {},
    );
  }
  return parsed.data;
}

/**
 * Derives the rational timeline rate from the preset `format.fps`.
 *
 * The NTSC aliases map to their exact constants first (29.97 to
 * 30000/1001, 23.976 to 24000/1001, 59.94 to 60000/1001), because the
 * general decimal reading would name a different rate over long
 * spans (at 2997/100, frame 30000 falls a frame early). Integer fps
 * keeps `fps/1`; any other hundredth or thousandth decimal reads
 * exactly in that unit. Anything else is a compile error at
 * `format.fps`; the completeness check has already proved `fps` is a
 * positive number, so only rates no rational below can name exactly
 * are rejected here.
 *
 * @param fps - Frame rate from the complete preset, in frames per second.
 * @returns The rational frame rate.
 * @throws {CutwrightError} `CR-E4601` at `format.fps` when fps is unusable.
 */
export function rateFromFps(fps: number): Rate {
  const ntscAliases: readonly { thousandths: number; rate: Rate }[] = [
    { thousandths: 29_970, rate: RATE_29_97 },
    { thousandths: 23_976, rate: RATE_23_976 },
    { thousandths: 59_940, rate: RATE_59_94 },
  ];
  const roundedThousandths = Math.round(fps * 1000);
  if (Math.abs(fps * 1000 - roundedThousandths) <= 1e-6) {
    for (const alias of ntscAliases) {
      if (roundedThousandths === alias.thousandths) {
        return { num: alias.rate.num, den: alias.rate.den };
      }
    }
  }
  const hundredths = Math.round(fps * 100);
  if (hundredths > 0 && Math.abs(fps * 100 - hundredths) <= 1e-6) {
    return hundredths % 100 === 0
      ? { num: hundredths / 100, den: 1 }
      : { num: hundredths, den: 100 };
  }
  const thousandths = Math.round(fps * 1000);
  if (thousandths > 0 && Math.abs(fps * 1000 - thousandths) <= 1e-6) {
    return { num: thousandths, den: 1000 };
  }
  throw compileError(
    `Preset format.fps ${String(fps)} is not a whole, hundredth or thousandth frame rate.`,
    'Use a frame rate such as 30, 29.97 or 23.976 in format.fps.',
    'format.fps',
    { fps },
  );
}
