import { readFile } from 'node:fs/promises';
import { CutwrightError, finding } from '@cutwright/core';
import { z } from 'zod';

import type { CameraEyeTable, CameraParams } from './camera-types.js';
import {
  CAMERA_DEFAULT_EYE_F,
  CAMERA_DEFAULT_EYE_S,
  RateSchema,
  cameraFailure,
} from './camera-types.js';

/** The tighten timeline shot row shape this node reads at its boundary. */
export const CameraTimelineShotSchema = z.looseObject({
  f0: z.number().int().nonnegative(),
  layout: z.string().nullable().optional(),
  zoom: z.number().positive().nullable().optional(),
  zoom_end: z.number().positive().nullable().optional(),
});

/** The tighten timeline segment row shape this node reads. */
export const CameraTimelineSegmentSchema = z.looseObject({
  id: z.string().min(1),
  f0: z.number().int().nonnegative(),
  f1: z.number().int().positive(),
  src_in: z.number().nonnegative(),
  shots: z.array(CameraTimelineShotSchema).default([]),
});

/** The tighten `timeline.json` shape this node reads. */
export const CameraTimelineDocumentSchema = z.looseObject({
  rate: RateSchema.optional(),
  frames: z.number().int().nonnegative(),
  segments: z.array(CameraTimelineSegmentSchema),
});

/** The matte takes index shape (`takes.json`) this node reads. */
export const CameraTakesDocumentSchema = z.looseObject({
  takes: z.array(
    z.looseObject({
      id: z.string().min(1),
      src0: z.number(),
      frame0: z.number().int().nonnegative(),
      frames: z.number().int().positive(),
    }),
  ),
});

/**
 * Reads one JSON input document at the node boundary.
 *
 * @param path - Input asset path.
 * @param label - Document name for messages, such as `timeline`.
 * @returns The parsed JSON value.
 * @throws {CutwrightError} CR-E4303 when the file cannot be read;
 *   CR-E3502 when it is not valid JSON.
 */
export async function readJsonDocument(path: string, label: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    throw new CutwrightError(
      finding('CR-E4303', {
        message: `Could not read the ${label} file: ${path}.`,
        hint: `Check that the ${label} asset exists and is readable, then run again.`,
        location: { file: path },
        data: { path, label, reason: `${label}-unreadable` },
      }),
      { cause: error },
    );
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw cameraFailure(
      `The ${label} file is not valid JSON: ${path}.`,
      `Wire the ${label} asset this node reads, then run again.`,
      { path, label, reason: `${label}-invalid-json` },
    );
  }
}

/**
 * Resolves one layout's eye table for execution: the explicit param
 * wins, then a preset layout's numeric `eye` entry, then the kit
 * default table.
 *
 * @param params - Parsed camera params.
 * @param layout - Layout whose table is resolved (`F` group or `S`).
 * @returns The eye table to plan with.
 * @throws {CutwrightError} CR-E3502 when a preset layout eye entry is
 *   neither a number nor a numeric zoom map.
 */
export function executionEyeTable(params: CameraParams, layout: 'F' | 'S'): CameraEyeTable {
  const explicit = layout === 'F' ? params.eyeF : params.eyeS;
  if (explicit !== undefined) {
    return explicit;
  }
  const presetEye = params.layouts[layout]?.eye;
  if (presetEye !== undefined) {
    if (typeof presetEye === 'number' && Number.isFinite(presetEye)) {
      return presetEye;
    }
    if (typeof presetEye === 'object' && presetEye !== null && !Array.isArray(presetEye)) {
      const entries = Object.entries(presetEye as Record<string, unknown>);
      if (
        entries.length > 0 &&
        entries.every(
          ([key, value]) =>
            Number.isFinite(Number(key)) && typeof value === 'number' && Number.isFinite(value),
        )
      ) {
        return presetEye as Record<string, number>;
      }
    }
    throw cameraFailure(
      `Preset camera layout "${layout}" has an eye entry that is not a number or a zoom-to-eye map.`,
      'Set the layout eye entry to a number such as 990, or a map such as {"1": 990, "1.16": 1015}.',
      { layout, reason: 'preset-eye-invalid' },
    );
  }
  return layout === 'F' ? CAMERA_DEFAULT_EYE_F : CAMERA_DEFAULT_EYE_S;
}
