import { readFile } from 'node:fs/promises';
import { CutwrightError, finding, frameToSeconds, toFrame } from '@cutwright/core';
import type { Rate } from '@cutwright/core';
import {
  crop,
  format,
  scale,
  sendcmd,
  setparams,
  setpts,
  setsar,
  videoChain,
} from '@cutwright/media';
import { loadYamlWithSchema, suggest } from '@cutwright/schema';
import { DURATION_DECIMALS } from './internal/media-helpers.js';

import type {
  ExportCropPlan,
  ExportPreset,
  ExportPresetsFile,
  ExportReframeWindowFrame,
} from './export-types.js';
import {
  DEFAULT_EXPORT_PRESETS_FILE,
  EXPORT_NAME_PATTERN,
  EXPORT_SLUG_PATTERN,
  ExportPresetsFileSchema,
  exportFailure,
} from './export-types.js';

/**
 * Loads and schema-validates an exports presets file.
 *
 * @param filePath - Exports YAML file; defaults to the shipped base file.
 * @returns The parsed exports presets document.
 * @throws {CutwrightError} CR-E3003 when the file cannot be read, or the
 *   loader's registered CR-E11xx finding when the YAML or schema fails.
 */
export async function loadExportPresets(
  filePath: string = DEFAULT_EXPORT_PRESETS_FILE,
): Promise<ExportPresetsFile> {
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    throw new CutwrightError(
      finding('CR-E3003', {
        message: `Could not read the export presets file: ${filePath}.`,
        hint: 'Check that presets/base/exports.yaml exists and is readable, or pass presetsFile with an exports file path.',
        location: { file: filePath },
        data: { path: filePath },
      }),
      { cause: error },
    );
  }
  const loaded = loadYamlWithSchema(text, ExportPresetsFileSchema, { file: filePath, env: {} });
  if (!loaded.ok) {
    const first = loaded.findings[0];
    if (first === undefined) {
      throw exportFailure(
        'CR-E3003',
        `The export presets file is invalid: ${filePath}.`,
        'Fix the YAML or schema errors listed for the exports presets file, then run again.',
        { path: filePath },
      );
    }
    throw new CutwrightError(
      finding(first.code, {
        message: first.message,
        hint: first.hint,
        location: first.location,
        ...(first.data === undefined ? {} : { data: { ...first.data, findings: loaded.findings } }),
      }),
    );
  }
  return loaded.data;
}

/**
 * Looks up one export profile by name, refusing an unknown name with
 * the valid names and a nearest-name suggestion.
 *
 * @param presets - Parsed exports presets document.
 * @param name - Export profile name.
 * @returns The named delivery profile.
 * @throws {CutwrightError} CR-E3003 when the name is not in the file.
 */
export function resolveExportPreset(presets: ExportPresetsFile, name: string): ExportPreset {
  // Own-property check keeps names like `constructor` or `toString` from
  // resolving to Object.prototype members instead of a missing profile.
  const preset = Object.hasOwn(presets.presets, name) ? presets.presets[name] : undefined;
  if (preset !== undefined) {
    return preset;
  }
  const available = Object.keys(presets.presets);
  const suggestion = suggest(name, available)[0];
  const suggestionText = suggestion === undefined ? '' : ` Did you mean ${suggestion}?`;
  throw exportFailure(
    'CR-E3003',
    `Export profile "${name}" is not defined in the export presets file.`,
    `Use one of ${available.join(', ')} in format.export or edit.export.${suggestionText}`,
    { exportName: name, available },
  );
}

/**
 * Names one delivery file as `<slug>-<export>.mp4`, refusing a slug or
 * export id that could escape the renders folder.
 *
 * @param slug - Folder-safe lowercase slug.
 * @param exportName - Export profile name.
 * @returns The final file name.
 * @throws {CutwrightError} CR-E3003 when the slug or export name is not
 *   filename-safe.
 */
export function exportFileName(slug: string, exportName: string): string {
  if (!EXPORT_SLUG_PATTERN.test(slug)) {
    throw exportFailure(
      'CR-E3003',
      `Export slug "${slug}" is not a folder-safe name.`,
      'Pass a lowercase slug of letters, digits and single dashes, such as twenty-times-faster.',
      { field: 'slug', value: slug },
    );
  }
  if (!EXPORT_NAME_PATTERN.test(exportName)) {
    throw exportFailure(
      'CR-E3003',
      `Export name "${exportName}" is not a filename-safe profile name.`,
      'Use a lowercase export profile name such as reel or feed45.',
      { field: 'export', value: exportName },
    );
  }
  return `${slug}-${exportName}.mp4`;
}

/**
 * Lists the exports presets file whose content joins the cache key of an
 * `encode` node (the `paramFilePaths` contract), so editing the profiles
 * invalidates a stale export instead of reusing it.
 *
 * @param params - Unparsed node params, as the executor holds them.
 * @returns The exports presets file path to hash.
 */
export function exportParamFilePaths(params: unknown): string[] {
  if (typeof params === 'object' && params !== null) {
    const record = params as { presetsFile?: unknown };
    if (typeof record.presetsFile === 'string' && record.presetsFile !== '') {
      return [record.presetsFile];
    }
  }
  return [DEFAULT_EXPORT_PRESETS_FILE];
}

/**
 * Builds the deterministic `sendcmd` command file that moves the crop
 * origin to each frame's window. Commands fire halfway between frames,
 * so floating-point rounding of a frame timestamp can never apply a
 * change one frame early or late, and a command is emitted only when
 * the origin actually changes (holding a deadband window still).
 *
 * @param frames - Per-frame crop windows in frame order.
 * @param rate - Timeline frame rate.
 * @returns The sendcmd file text, empty when the origin never moves.
 * @throws {CutwrightError} CR-E3003 when the frame list is empty.
 */
export function exportCropCommands(
  frames: readonly ExportReframeWindowFrame[],
  rate: Rate,
): string {
  const first = frames[0];
  if (first === undefined) {
    throw exportFailure(
      'CR-E3003',
      'Export crop windows must hold at least one frame.',
      'Pass a reframe windows entry that covers every frame of the export.',
      { frameCount: 0 },
    );
  }
  let previousX = first.x;
  let previousY = first.y;
  const lines: string[] = [];
  for (let index = 1; index < frames.length; index += 1) {
    const window = frames[index];
    if (window === undefined) {
      continue;
    }
    if (window.x === previousX && window.y === previousY) {
      continue;
    }
    const previousTime = frameToSeconds(toFrame(index - 1), rate);
    const currentTime = frameToSeconds(toFrame(index), rate);
    const midpoint = ((previousTime + currentTime) / 2).toFixed(DURATION_DECIMALS);
    if (window.x !== previousX) {
      lines.push(`${midpoint} crop x ${String(window.x)};`);
      previousX = window.x;
    }
    if (window.y !== previousY) {
      lines.push(`${midpoint} crop y ${String(window.y)};`);
      previousY = window.y;
    }
  }
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
}

/**
 * Builds the video filter chain for one export: reset timestamps, apply
 * the per-frame reframe crop (non-9:16 only), scale with lanczos to the
 * preset size in BT.709 TV range, convert to the preset pixel format,
 * stamp the colour tags on the frames and set square pixels.
 *
 * @param preset - Delivery profile being encoded.
 * @param cropPlan - Per-frame crop plan, or undefined for full-frame exports.
 * @returns The comma-joined `-vf` filter chain.
 */
export function buildExportFilterChain(
  preset: ExportPreset,
  cropPlan: ExportCropPlan | undefined,
): string {
  const filters: string[] = [setpts('PTS-STARTPTS')];
  if (cropPlan !== undefined) {
    const firstWindow = cropPlan.frames[0];
    if (firstWindow === undefined) {
      throw exportFailure(
        'CR-E3003',
        'Export crop windows must hold at least one frame.',
        'Pass a reframe windows entry that covers every frame of the export.',
        { frameCount: 0 },
      );
    }
    // sendcmd refuses an empty command file, so a still window skips
    // it and the static crop filter alone applies the constant origin.
    if (cropPlan.frames.some((frame) => frame.x !== firstWindow.x || frame.y !== firstWindow.y)) {
      filters.push(sendcmd(cropPlan.commandFilePath));
    }
    filters.push(
      crop({
        width: cropPlan.cropWidth,
        height: cropPlan.cropHeight,
        x: firstWindow.x,
        y: firstWindow.y,
      }),
    );
  }
  filters.push(
    scale({
      width: preset.width,
      height: preset.height,
      flags: 'lanczos',
      outColorMatrix: preset.codec.colorspace,
      outRange: preset.codec.color_range,
    }),
  );
  filters.push(format(preset.codec.pixel_format));
  filters.push(
    setparams({
      colorPrimaries: preset.codec.color_primaries,
      colorTrc: preset.codec.color_trc,
      colorspace: preset.codec.colorspace,
      range: preset.codec.color_range,
    }),
  );
  filters.push(setsar(1));
  return videoChain(...filters);
}
