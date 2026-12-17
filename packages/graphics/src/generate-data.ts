import { fileURLToPath } from 'node:url';

import { CutwrightError, canonicalJson, finding, frameToSeconds, toFrame } from '@cutwright/core';
import type { Finding } from '@cutwright/core';

import { resolveMediaVariables } from './media.js';
import type { BuildLayerPageOptions, LayerDataDocument, NormalizedCue } from './generate-types.js';
import { INVALID_VALUE_CODE } from './generate-types.js';

/**
 * Builds one generator finding from its registered code.
 *
 * @param code - Registered finding code.
 * @param message - One sentence, what is wrong, naming the value.
 * @param hint - One sentence, the exact fix.
 * @param data - Machine-readable detail for tooling.
 * @returns The finding.
 */
export function generatorFinding(
  code: string,
  message: string,
  hint: string,
  data?: Record<string, unknown>,
): Finding {
  return finding(code, {
    message,
    hint,
    ...(data === undefined ? {} : { data }),
  });
}

/**
 * Builds the invalid-input error for one generator boundary value.
 *
 * @param message - What is wrong, naming the value.
 * @param hint - The exact fix.
 * @param data - Machine-readable detail for tooling.
 * @returns The error to throw.
 */
export function invalidValueError(
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutwrightError {
  return new CutwrightError(generatorFinding(INVALID_VALUE_CODE, message, hint, data));
}

/**
 * Absolute path of the built runtime bundle the generator copies
 * into each layer page (`packages/graphics/runtime/dist/index.js`,
 * produced by `pnpm --filter @cutwright/graphics run build:runtime`).
 *
 * @returns The bundle path as this module resolves it.
 */
export function runtimeBundlePath(): string {
  return fileURLToPath(new URL('../runtime/dist/index.js', import.meta.url));
}

/**
 * Validates the page geometry every builder shares: positive whole
 * width, height, and frame total, and a positive whole-number rate.
 * These values cross from preset data at the node boundary, so a
 * bad one is reported here with its exact fix instead of producing
 * a page HyperFrames would refuse.
 *
 * @param options - Page options to validate.
 * @throws {CutwrightError} `CR-E1104` naming the offending value.
 */
export function validateLayerGeometry(options: BuildLayerPageOptions): void {
  const checks: readonly { label: string; value: number; hint: string }[] = [
    {
      label: 'width',
      value: options.width,
      hint: 'Set the page width to a positive whole pixel count from the preset format.',
    },
    {
      label: 'height',
      value: options.height,
      hint: 'Set the page height to a positive whole pixel count from the preset format.',
    },
    {
      label: 'totalFrames',
      value: options.totalFrames,
      hint: 'Set the timeline frame total to a positive whole frame count.',
    },
    {
      label: 'rate.num',
      value: options.rate.num,
      hint: 'Set the timeline rate numerator to a positive whole number (30 at 30 fps).',
    },
    {
      label: 'rate.den',
      value: options.rate.den,
      hint: 'Set the timeline rate denominator to a positive whole number (1 at 30 fps).',
    },
  ];
  for (const check of checks) {
    if (!Number.isInteger(check.value) || check.value <= 0) {
      throw invalidValueError(
        `Layer page ${check.label} ${String(check.value)} is not a positive whole number.`,
        check.hint,
        { field: check.label, value: check.value, layer: options.layer },
      );
    }
  }
}

/**
 * Selects one layer's cues, fills missing cue indexes from list
 * order, validates each selected cue's frames, and sorts the
 * result into mount order (start frame, then end frame, then cue
 * index, then block name) so generation never depends on the
 * caller's cue order. A cue ending past the timeline total is
 * kept: HyperFrames cuts composition overrun at the root duration,
 * and cue QA owns the fit rules.
 *
 * @param options - Page options holding the full cue list.
 * @returns The layer's cues in mount order.
 * @throws {CutwrightError} `CR-E1104` for a fractional frame or a cue
 *   that would stay on screen for zero or fewer frames.
 */
export function layerCuesOf(options: BuildLayerPageOptions): NormalizedCue[] {
  const normalized: NormalizedCue[] = [];
  options.cues.forEach((cue, listIndex) => {
    if (cue.layer !== options.layer) {
      return;
    }
    const cueIndex = cue.cueIndex ?? listIndex;
    if (!Number.isInteger(cue.startFrame) || !Number.isInteger(cue.endFrame)) {
      throw invalidValueError(
        `Cue ${String(cueIndex)} of block '${cue.block}' has fractional frames ${String(cue.startFrame)} to ${String(cue.endFrame)}.`,
        'Resolve cue frames to whole frames before generating the layer page.',
        { block: cue.block, cueIndex, startFrame: cue.startFrame, endFrame: cue.endFrame },
      );
    }
    if (cue.endFrame <= cue.startFrame) {
      throw invalidValueError(
        `Cue ${String(cueIndex)} of block '${cue.block}' would last ${String(cue.endFrame - cue.startFrame)} frames.`,
        'Anchor the cue so it stays on screen for at least one frame.',
        { block: cue.block, cueIndex, startFrame: cue.startFrame, endFrame: cue.endFrame },
      );
    }
    normalized.push({ ...cue, cueIndex, vars: { ...(cue.vars ?? {}) } });
  });
  normalized.sort((left, right) => {
    if (left.startFrame !== right.startFrame) {
      return left.startFrame - right.startFrame;
    }
    if (left.endFrame !== right.endFrame) {
      return left.endFrame - right.endFrame;
    }
    if (left.cueIndex !== right.cueIndex) {
      return left.cueIndex - right.cueIndex;
    }
    return left.block < right.block ? -1 : left.block > right.block ? 1 : 0;
  });
  return normalized;
}

/**
 * Builds the `data.js` document for one layer page from the shared
 * options: timeline geometry at the page rate, frame-space
 * segments, words, markers, and camera, the preset palette and
 * caption groups verbatim, and this layer's cues in mount order.
 *
 * @param options - Page options (geometry validated here).
 * @returns The data document {@link layerDataText} serialises.
 * @throws {CutwrightError} `CR-E1104` for invalid geometry or cues.
 */
export function buildLayerData(options: BuildLayerPageOptions): LayerDataDocument {
  validateLayerGeometry(options);
  const cues = layerCuesOf(options);
  return {
    layer: options.layer,
    timeline: {
      fps: options.rate.num / options.rate.den,
      width: options.width,
      height: options.height,
      frames: options.totalFrames,
      durationSeconds: frameToSeconds(toFrame(options.totalFrames), options.rate),
    },
    segments: (options.segments ?? []).map((segment) => ({
      id: segment.id,
      startFrame: segment.startFrame,
      endFrame: segment.endFrame,
    })),
    words: (options.words ?? []).map((word) => ({
      segmentId: word.segmentId,
      text: word.text,
      startFrame: word.startFrame,
      endFrame: word.endFrame,
    })),
    markers: (options.markers ?? []).map((marker) => ({
      name: marker.name,
      frame: marker.frame,
    })),
    camera: (options.camera ?? []).map((cameraFrame) => ({ ...cameraFrame })),
    palette: { ...(options.palette ?? {}) },
    captions: options.captions ?? [],
    cues: cues.map((cue) => {
      // Media variables resolve to staged asset paths here too (task
      // P5.13), purely from the manifest and the store index, so the
      // data file and the mount carry the same values. A block the
      // caller did not supply keeps its raw values: the page builder
      // owns the unknown-block finding for missing sources.
      const source = options.blocks.get(cue.block);
      let cueVars = cue.vars;
      if (source?.manifest.variables.some((variable) => variable.type === 'media')) {
        const resolved = resolveMediaVariables(
          source.manifest,
          cue.vars,
          options.mediaStore,
          cue.cueIndex,
        );
        const firstFinding = resolved.findings[0];
        if (firstFinding !== undefined) {
          throw new CutwrightError(firstFinding);
        }
        cueVars = resolved.values;
      }
      return {
        cueIndex: cue.cueIndex,
        block: cue.block,
        startFrame: cue.startFrame,
        endFrame: cue.endFrame,
        durationFrames: cue.endFrame - cue.startFrame,
        vars: cueVars,
      };
    }),
    // Sounds and effects need composition texts, which only the page
    // builder reads; the generator fills both before serialising.
    sounds: [],
    effects: [],
  };
}

/**
 * Serialises one layer data document as its `data.js` text: a
 * do-not-edit header plus the canonical JSON assignment (sorted
 * keys, so the same inputs always produce the same bytes).
 *
 * @param data - Data document from {@link buildLayerData}.
 * @returns The `data.js` file text, ending with a newline.
 */
export function layerDataText(data: LayerDataDocument): string {
  return (
    '// Generated by Cutwright for one graphics layer. Do not edit by hand; regenerate the layer page instead.\n' +
    `window.CUTWRIGHT_LAYER_DATA = ${canonicalJson(data)};\n`
  );
}

/**
 * Escapes one value for a CSS double-quoted string.
 *
 * @param value - Family or file name as written.
 * @returns The value safe inside the quotes.
 */
