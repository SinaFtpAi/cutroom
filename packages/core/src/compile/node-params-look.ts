import { secondsToFrame } from '../time.js';

import { compileError } from './errors.js';
import { nodeEngineNumberParam } from './node-params-context.js';
import type { PreparedNodeParams } from './node-params-shared.js';
import { compileAnchor, resolveEditPath } from './segments.js';

export function lookNodeParams(
  kind: string,
  prepared: PreparedNodeParams,
): Record<string, unknown> | undefined {
  const {
    context,
    edit,
    preset,
    rate,
    editDir,
    compiledSegments,
    grade,
    matte,
    camera,
    captions,
    graphics,
    format,
    render,
    rateParam,
    firstSourceId,
    totalTimelineFrames,
  } = prepared;

  switch (kind) {
    case 'grade': {
      // Pass through only the numeric look keys the resolved preset
      // actually sets: an absent key must keep the grade node's own
      // default (neutral look, default skin range) instead of
      // arriving as an explicit undefined the node schema would
      // reject, and a set key reaches the node unchanged.
      //
      // A preset may set only one skin bound; the other side inherits
      // the grade node's default range (0.15 to 0.75, mirrored in
      // packages/nodes/src/grade.ts). A lone bound past the opposite
      // default passes the preset refine (which only compares two
      // bounds the preset itself set) and would fail late against
      // the node schema, so the effective range is checked here,
      // where compile errors belong.
      const effectiveSkinLumaMin = grade.skin_luma_min ?? 0.15;
      const effectiveSkinLumaMax = grade.skin_luma_max ?? 0.75;
      if (effectiveSkinLumaMin > effectiveSkinLumaMax) {
        const loneBoundIsMin =
          grade.skin_luma_min !== undefined && grade.skin_luma_max === undefined;
        throw compileError(
          `Preset grade skin range ${String(effectiveSkinLumaMin)} to ${String(effectiveSkinLumaMax)} is inverted against the grade node defaults.`,
          loneBoundIsMin
            ? 'Set grade.skin_luma_min at or below 0.75, or set grade.skin_luma_max above it, in the preset.'
            : 'Set grade.skin_luma_max at or above 0.15, or set grade.skin_luma_min below it, in the preset.',
          loneBoundIsMin ? 'grade.skin_luma_min' : 'grade.skin_luma_max',
          { skinLumaMin: effectiveSkinLumaMin, skinLumaMax: effectiveSkinLumaMax },
        );
      }
      return {
        input: grade.input,
        // A relative preset lut resolves against the edit folder,
        // like sources, script and choices: CompileOptions carries
        // no preset file location, and a verbatim relative path
        // would be read against the bridge process cwd instead.
        lut: grade.lut === null ? null : resolveEditPath(editDir, grade.lut),
        look: grade.look,
        skinCheck: grade.skin_check,
        ...(grade.saturation === undefined ? {} : { saturation: grade.saturation }),
        ...(grade.s_curve_gain === undefined ? {} : { sCurveGain: grade.s_curve_gain }),
        ...(grade.warm_skin === undefined ? {} : { warmSkin: grade.warm_skin }),
        ...(grade.exposure_stops === undefined ? {} : { exposureStops: grade.exposure_stops }),
        ...(grade.denoise === undefined ? {} : { denoise: grade.denoise }),
        ...(grade.skin_luma_min === undefined ? {} : { skinLumaMin: grade.skin_luma_min }),
        ...(grade.skin_luma_max === undefined ? {} : { skinLumaMax: grade.skin_luma_max }),
        ...(grade.skin_region === undefined ? {} : { skinRegion: grade.skin_region }),
      };
    }
    case 'finish': {
      // Pass through only the look.finish keys the resolved preset
      // sets (snake_case preset keys to the node's camelCase params),
      // exactly as for grade: an absent key keeps the finish node's
      // own default (that treatment off), and declaredShape plans this
      // node only when at least one key is set.
      const finish = preset.look?.finish ?? {};
      return {
        ...(finish.grain_strength === undefined ? {} : { grainStrength: finish.grain_strength }),
        ...(finish.grain_seed === undefined ? {} : { grainSeed: finish.grain_seed }),
        ...(finish.vignette_strength === undefined
          ? {}
          : { vignetteStrength: finish.vignette_strength }),
        ...(finish.sharpen_amount === undefined ? {} : { sharpenAmount: finish.sharpen_amount }),
        ...(finish.halation_strength === undefined
          ? {}
          : { halationStrength: finish.halation_strength }),
        ...(finish.halation_radius_px === undefined
          ? {}
          : { halationRadiusPx: finish.halation_radius_px }),
        ...(finish.blur_region === undefined ? {} : { blurRegion: finish.blur_region }),
        ...(finish.blur_sigma_px === undefined ? {} : { blurSigmaPx: finish.blur_sigma_px }),
        ...(finish.blur_feather_px === undefined ? {} : { blurFeatherPx: finish.blur_feather_px }),
      };
    }
    case 'base':
      // The base node reads the preset final render profile (P8.08):
      // the final x264 preset rides into encodePreset while the output
      // size stays the preset format.
      return {
        format: {
          width: format.width,
          height: format.height,
          fps: rate.num / rate.den,
        },
        profile: 'final',
        ...(render?.final?.encode === undefined ? {} : { encodePreset: render.final.encode }),
      };
    case 'matte':
      // Real matte params (task P6.09 fix round, finding 1): preset
      // engine/edge values plus the planned range the node requires.
      // The declared timeline span is the compile-time range; P8.06
      // narrows it once cue ranges are planned.
      return {
        enabled: matte.enabled,
        engine: matte.engine,
        device: matte.device,
        allowCpuFallback: true,
        erodePx: matte.erode_px,
        featherPx: matte.feather_px,
        rate: rateParam,
        sourceId: firstSourceId,
        startFrame: 0,
        endFrame: totalTimelineFrames,
      };
    case 'head-track': {
      // Only the keys the head-track kind's strict params accept (task
      // P8.09): the preset `nodes.head-track` engine and its sample and
      // smoothing parameters map across, the device stays with engine
      // resolution, and every omitted key takes the schema default, so a
      // compiled plan always parses against the kind registry.
      const headTrackEntry: Readonly<Record<string, unknown>> = preset.nodes?.['head-track'] ?? {};
      const headTrackParams: Record<string, unknown> = {};
      const engine: unknown = headTrackEntry.engine;
      if (engine === 'mediapipe-face' || engine === 'matte-head') {
        headTrackParams.engine = engine;
      }
      const sampleEvery = nodeEngineNumberParam(headTrackEntry, ['sampleEvery', 'sample_every']);
      if (sampleEvery !== undefined) {
        headTrackParams.sampleEvery = sampleEvery;
      }
      const smoothingWindow = nodeEngineNumberParam(headTrackEntry, [
        'smoothingWindow',
        'smoothing_window',
      ]);
      if (smoothingWindow !== undefined) {
        headTrackParams.smoothingWindow = smoothingWindow;
      }
      return headTrackParams;
    }
    case 'camera':
      return {
        rate: rateParam,
        layouts: camera.layouts,
        drift: {
          rate: camera.drift.rate,
          cap: camera.drift.cap,
        },
        anchor: camera.anchor,
      };
    case 'reframe':
      // The real reframe schema accepts the default feed 4:5 and 3:4
      // preset windows; the export preset list is wired once the
      // exports manifest is readable from core.
      return {};
    case 'captions': {
      // Real captions params (fix round, findings 4 and 13): the node
      // chunks the words of `wordsSourceId` (the first source; the
      // words port carries one asset, wired from the picks output
      // when the takes gate runs) against the measured timeline clips
      // named by this segment blueprint, and burns libass captions
      // from the preset style. `position` is an open preset record:
      // the numeric geometry keys the ASS generator understands
      // travel, anything else refuses here at its preset key path
      // instead of silently rendering band defaults. A libass engine
      // supports only the `band` style today, so any other style
      // refuses at compile rather than after the upstream work.
      if (captions.engine === 'libass' && captions.style !== 'band') {
        throw compileError(
          `Caption style "${captions.style}" is not supported by the libass engine.`,
          'Set captions.style to band in the preset, or switch captions.engine to hyperframes.',
          'captions.style',
          { style: captions.style, engine: captions.engine },
        );
      }
      const captionPosition: Record<string, number> = {};
      for (const [positionKey, positionValue] of Object.entries(captions.position)) {
        if (
          positionKey !== 'marginV' &&
          positionKey !== 'marginL' &&
          positionKey !== 'marginR' &&
          positionKey !== 'alignment'
        ) {
          throw compileError(
            `Caption position setting "${positionKey}" is not supported.`,
            'Remove the setting from captions.position in the preset; supported settings are marginV, marginL, marginR and alignment.',
            `captions.position.${positionKey}`,
            { positionKey },
          );
        }
        if (
          typeof positionValue !== 'number' ||
          !Number.isInteger(positionValue) ||
          positionValue < 0 ||
          (positionKey === 'alignment' && (positionValue < 1 || positionValue > 9))
        ) {
          throw compileError(
            `Caption position setting "${positionKey}" must be a whole number (${positionKey === 'alignment' ? 'from 1 to 9' : 'at least 0'}).`,
            `Set captions.position.${positionKey} in the preset to a whole number.`,
            `captions.position.${positionKey}`,
            { positionKey, value: positionValue },
          );
        }
        captionPosition[positionKey] = positionValue;
      }
      const firstSourceId = edit.sources[0]?.id ?? '';
      // The words port carries one asset, wired from the first source
      // only (fix round, finding 6): a segment from any other source
      // would lose its words at the captions node after transcription
      // and alignment already ran, so refuse here, where lint sees it.
      const mismatchedSegment = compiledSegments.find(
        (segment) => segment.source !== firstSourceId,
      );
      if (mismatchedSegment !== undefined) {
        throw compileError(
          `Segment "${mismatchedSegment.id}" comes from source "${mismatchedSegment.source}", but the captions words are wired from source "${firstSourceId}".`,
          'Caption one source per run until per-source words wiring lands: split the edit by source, or keep every segment on the first source.',
          'segments',
          {
            segmentId: mismatchedSegment.id,
            sourceId: mismatchedSegment.source,
            wordsSourceId: firstSourceId,
            reason: 'words-source-mismatch',
          },
        );
      }
      // Caption overrides naming a segment the edit does not declare
      // would be silently dropped by the chunker (fix round, finding
      // 9): refuse here naming them, instead of replacing hand-written
      // captions with auto chunking under a typo'd id.
      const declaredSegmentIds = new Set(compiledSegments.map((segment) => segment.id));
      const unknownOverrideSegmentIds = Object.keys(edit.captions?.overrides ?? {}).filter(
        (segmentId) => !declaredSegmentIds.has(segmentId),
      );
      if (unknownOverrideSegmentIds.length > 0) {
        throw compileError(
          `Caption overrides name unknown segment(s): ${unknownOverrideSegmentIds.join(', ')}.`,
          'Fix the segment id in captions.overrides in edit.yaml, or remove the override.',
          'captions.overrides',
          {
            unknownSegmentIds: unknownOverrideSegmentIds,
            reason: 'caption-override-unknown-segment',
          },
        );
      }
      return {
        rate: rateParam,
        engine: captions.engine,
        style: captions.style,
        font: captions.font,
        weight: captions.weight,
        words: captions.words,
        width: format.width,
        height: format.height,
        ...captionPosition,
        ...(captions.highlights === undefined ? {} : { highlights: captions.highlights }),
        digits: preset.language.digits,
        overrides: edit.captions?.overrides ?? {},
        title: edit.title,
        wordsSourceId: firstSourceId,
        segments: compiledSegments.map((segment) => ({
          id: segment.id,
          sourceId: segment.source,
          sourceStartFrame: segment.startFrame,
          sourceEndFrame: segment.endFrame,
        })),
      };
    }
    case 'overlay': {
      // Real overlay params (finding 3): the edit's `overlay` block
      // carries the card window in output-timeline seconds (the
      // compiler converts once, constitution C3) and its pixel
      // geometry; the card image itself arrives on the wired
      // external asset, never as a param path. An end at or before
      // the start would show the card nowhere, so it refuses here
      // at `overlay` instead of after the picture work.
      const overlay = edit.overlay;
      if (overlay === undefined) {
        throw new Error('internal error: overlay planned without an edit overlay block');
      }
      const startFrame = secondsToFrame(overlay.start_s ?? 0, rate, 'nearest');
      const endFrame =
        overlay.end_s === undefined
          ? totalTimelineFrames
          : secondsToFrame(overlay.end_s, rate, 'nearest');
      if (endFrame <= startFrame) {
        throw compileError(
          `Overlay window must end after it starts; got ${String(overlay.start_s ?? 0)} to ${String(overlay.end_s)} seconds.`,
          'Set overlay.end_s to a second after overlay.start_s in edit.yaml.',
          'overlay',
          { startFrame, endFrame, reason: 'overlay-window-inverted' },
        );
      }
      return {
        startFrame,
        endFrame,
        ...(overlay.x === undefined ? {} : { x: overlay.x }),
        ...(overlay.y === undefined ? {} : { y: overlay.y }),
        ...(overlay.width === undefined ? {} : { width: overlay.width }),
        ...(overlay.height === undefined ? {} : { height: overlay.height }),
      };
    }
    case 'cues':
      return {
        cues: (edit.cues ?? [])
          .filter((cue) => cue.enabled !== false)
          .map((cue) => ({
            block: cue.block,
            at: compileAnchor(cue.at, rate),
            layer: cue.layer,
            ...(cue.vars === undefined ? {} : { vars: cue.vars }),
            ...(cue.effects === undefined ? {} : { effects: cue.effects }),
          })),
        markers: (edit.markers ?? []).map((marker) => ({
          name: marker.name,
          frame: secondsToFrame(marker.at, rate, 'nearest'),
        })),
        rate: rateParam,
        palette: graphics.palette,
        safeZone: graphics.safe_zone,
        // Loaded block manifests from run wiring (finding 1): the
        // cues node resolves every cue against them and refuses
        // with `missing-manifests` when a compiled plan carries
        // none, so a caller that knows the blocks folders must
        // supply them (see {@link CompileOptions.blockManifests}).
        ...(context.blockManifests === undefined || context.blockManifests.length === 0
          ? {}
          : { manifests: context.blockManifests }),
      };
    default:
      return undefined;
  }
}
