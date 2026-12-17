import { basename, join } from 'node:path';

import { secondsToFrame } from '../time.js';

import {
  AUDIO_CHAIN_DEFAULT_FADE_IN_SECONDS,
  AUDIO_CHAIN_DEFAULT_FADE_OUT_SECONDS,
  AUDIO_CHAIN_DEFAULT_HIGHPASS_HZ,
  AUDIO_CHAIN_DEFAULT_LOUDNESS_RANGE_LU,
  AUDIO_CHAIN_MAX_LIMITER,
  AUDIO_CHAIN_MAX_LUFS,
  AUDIO_CHAIN_MAX_TRUE_PEAK_DB,
  AUDIO_CHAIN_MIN_LIMITER,
  AUDIO_CHAIN_MIN_LUFS,
  AUDIO_CHAIN_MIN_TRUE_PEAK_DB,
  EXPORT_QA_LOUDNESS_TOLERANCE_LU,
  EXPORT_QA_TRUE_PEAK_MAX_DB,
  MIX_MAX_HIGHPASS_HZ,
  MIX_MAX_UNDER_VOICE_LU,
  MIX_MIN_UNDER_VOICE_LU,
} from './constants.js';
import { compileError } from './errors.js';
import { resolveProfileEncodeParams } from './node-params-context.js';
import type { PreparedNodeParams } from './node-params-shared.js';
import { compileAnchor, declaredAudioShots, declaredShotBlueprint } from './segments.js';

export function outputNodeParams(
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
    master,
    bed,
    captions,
    graphics,
    review,
    format,
    rateParam,
    totalTimelineFrames,
    timelineSeconds,
    workspaceBlocksDir,
    sfxLibraryDir,
    timelineSegmentSpans,
  } = prepared;

  switch (kind) {
    case 'compose-layers':
      return {
        blocks: graphics.blocks,
        palette: graphics.palette,
        width: format.width,
        height: format.height,
        rate: rateParam,
        totalFrames: totalTimelineFrames,
        // Markers ride in params (finding 1): blocks may anchor to
        // them, and compile time knows their frames. The timeline
        // segments, words and caption groups themselves arrive at
        // run time in the captions asset the node reads.
        markers: (edit.markers ?? []).map((marker) => ({
          name: marker.name,
          frame: secondsToFrame(marker.at, rate, 'nearest'),
        })),
        ...(context.fontsDir === undefined ? {} : { fontsDir: context.fontsDir }),
        ...(context.builtinBlocksDir === undefined
          ? {}
          : { builtinBlocksDir: context.builtinBlocksDir }),
        ...(workspaceBlocksDir === undefined ? {} : { workspaceBlocksDir }),
      };
    case 'render-layer':
      // One execution renders one layer; the declared front layer
      // carries the caption/graphics picture over the base unless a
      // later layer plan expands the other three.
      return { layer: 'front', rate: rateParam };
    case 'composite':
      return { rate: rateParam };
    case 'music': {
      // Real music params (task P6.09): the P6.02 node takes the picked
      // section in source seconds (it crosses the bridge edge to the
      // Python tool), stamps the edit frame rate for its hit frames, and
      // receives the compiled timeline duration so the bed loops whole
      // bars to the reel instead of ending mid-reel (fix round, finding
      // 3); the source audio arrives on its wired audio port.
      const bedSection = edit.sound?.bed?.section;
      return {
        fps: rate.num / rate.den,
        durationSeconds: timelineSeconds,
        ...(bedSection === undefined
          ? {}
          : { sectionStartSeconds: bedSection[0], sectionEndSeconds: bedSection[1] }),
      };
    }
    case 'sfx':
      return {
        sfx: (edit.sound?.sfx ?? []).map((effect) => ({
          at: compileAnchor(effect.at, rate),
          sound: effect.sound,
          gainDb: effect.gain_db,
        })),
        libraryDir: sfxLibraryDir,
        segments: timelineSegmentSpans,
        markers: (edit.markers ?? []).map((marker) => ({
          name: marker.name,
          frame: secondsToFrame(marker.at, rate, 'nearest'),
        })),
      };
    case 'audio-chain': {
      // The audio-chain defaults (highpass 80 Hz, per-shot fades 0.02 s
      // in and 0.04 s out) are node defaults, not preset keys: the
      // preset `sound.bed.highpass_hz` is the music bed EQ, a different
      // filter. The loudness master and limiter
      // ceiling come from the preset. Shot spans are NOT tiled here:
      // the compiler emits the declared camera-shot blueprint and
      // the node recomputes spans from the measured cut-plan
      // timeline when run wiring wires its `timeline` input (task
      // P3.08 fix round, finding 3). The declared tiling still runs
      // as the fade-fit proof below, refusing spans too short for
      // the fades at compile time.
      //
      // The preset master fields are unbounded numbers, but the node
      // schema bounds them: refuse out-of-range values here at their
      // `sound.master.*` key paths instead of failing after the
      // upstream work (task P3.08 review, finding 5).
      const masterBounds: readonly {
        value: number;
        min: number;
        max: number;
        keyPath: string;
        unit: string;
      }[] = [
        {
          value: master.lufs,
          min: AUDIO_CHAIN_MIN_LUFS,
          max: AUDIO_CHAIN_MAX_LUFS,
          keyPath: 'sound.master.lufs',
          unit: 'LUFS',
        },
        {
          value: master.true_peak,
          min: AUDIO_CHAIN_MIN_TRUE_PEAK_DB,
          max: AUDIO_CHAIN_MAX_TRUE_PEAK_DB,
          keyPath: 'sound.master.true_peak',
          unit: 'dBTP',
        },
        {
          value: master.limiter,
          min: AUDIO_CHAIN_MIN_LIMITER,
          max: AUDIO_CHAIN_MAX_LIMITER,
          keyPath: 'sound.master.limiter',
          unit: 'linear gain',
        },
      ];
      for (const bound of masterBounds) {
        if (bound.value < bound.min || bound.value > bound.max) {
          throw compileError(
            `Preset master value ${String(bound.value)} (${bound.unit}) at ${bound.keyPath} is outside the audio-chain range ${String(bound.min)}..${String(bound.max)}.`,
            `Set ${bound.keyPath} in the preset to a value between ${String(bound.min)} and ${String(bound.max)}.`,
            bound.keyPath,
            { value: bound.value, min: bound.min, max: bound.max },
          );
        }
      }
      // Fade-fit proof on the declared tiling (see the case comment):
      // throws CR-E4601 for a trim-to-nothing segment or a span too
      // short for both fades; the spans themselves are superseded by
      // the measured timeline at run time.
      declaredAudioShots(compiledSegments, rate);
      return {
        rate: rateParam,
        highpassHz: AUDIO_CHAIN_DEFAULT_HIGHPASS_HZ,
        fadeInSeconds: AUDIO_CHAIN_DEFAULT_FADE_IN_SECONDS,
        fadeOutSeconds: AUDIO_CHAIN_DEFAULT_FADE_OUT_SECONDS,
        loudness: {
          integratedLufs: master.lufs,
          truePeakDb: master.true_peak,
          loudnessRange: AUDIO_CHAIN_DEFAULT_LOUDNESS_RANGE_LU,
        },
        limiter: { limit: master.limiter },
        declaredShots: declaredShotBlueprint(compiledSegments),
      };
    }
    case 'mix': {
      // The real mix params (audit #1, major 2): the preset bed block
      // places the bed under the voice. The preset numbers are
      // unbounded, so values the node schema refuses stop here. No
      // preset or edit key carries bed EQ bands, dips or bed fades
      // yet, so the bands and dips are explicitly empty and the fades
      // stay off rather than inventing values.
      const bedBounds = [
        {
          value: bed.under_voice_lu,
          min: MIX_MIN_UNDER_VOICE_LU,
          max: MIX_MAX_UNDER_VOICE_LU,
          keyPath: 'sound.bed.under_voice_lu',
          unit: 'LU',
        },
        {
          value: bed.highpass_hz,
          min: 0,
          max: MIX_MAX_HIGHPASS_HZ,
          keyPath: 'sound.bed.highpass_hz',
          unit: 'Hz',
        },
      ];
      for (const bound of bedBounds) {
        if (!Number.isFinite(bound.value) || bound.value < bound.min || bound.value > bound.max) {
          throw compileError(
            `Preset bed value ${String(bound.value)} (${bound.unit}) at ${bound.keyPath} is outside the mix range ${String(bound.min)}..${String(bound.max)}.`,
            `Set ${bound.keyPath} in the preset to a value between ${String(bound.min)} and ${String(bound.max)}.`,
            bound.keyPath,
            { value: bound.value, min: bound.min, max: bound.max },
          );
        }
      }
      return {
        underVoiceLu: bed.under_voice_lu,
        highpassHz: bed.highpass_hz,
        eqBands: [],
        dips: [],
      };
    }
    case 'loudness':
      return {
        master: {
          lufs: master.lufs,
          truePeakDb: master.true_peak,
          limiter: master.limiter,
        },
      };
    case 'encode': {
      // Profile params the real `encode` kind accepts (audit #5b
      // M4, unified with P6.05 export publishing under R-25): the
      // chosen profile resolved against the preset format and
      // `render` section, plus final export preset/publishing params
      // whenever a final edit declares explicit `export` entries.
      const profile = context.renderProfile ?? 'final';
      const baseParams = resolveProfileEncodeParams(
        profile,
        { width: format.width, height: format.height },
        preset.render,
      );
      const requestedExports = (edit.export ?? []).map((entry) =>
        typeof entry === 'string' ? entry : entry.preset,
      );
      if (profile === 'final' && requestedExports.length > 0) {
        const folderSlug = basename(editDir);
        const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(folderSlug) ? folderSlug : 'edit';
        return {
          ...baseParams,
          format: format.export,
          exports: requestedExports,
          slug,
          rendersDir: join(editDir, 'renders'),
        };
      }
      return baseParams;
    }
    case 'encode-final': {
      // Fail early (constitution C4): an export profile the node does
      // not implement, or a libass engine without the fonts directory
      // run wiring must pass, refuses the compile here instead of
      // failing CR-E3003 after all upstream work (finding 2 and 6).
      if (format.export !== 'story' && format.export !== 'reel' && format.export !== 'youtube') {
        throw compileError(
          `Export profile "${format.export}" is not implemented by the final encode.`,
          'Set format.export to story, reel or youtube in the preset.',
          'format.export',
          { exportProfile: format.export },
        );
      }
      // A blank fontsDir is missing, not a folder (finding 5): the
      // node schema refuses empty strings, so emitting one here would
      // only defer the failure to after the upstream work.
      if (
        captions.engine === 'libass' &&
        (context.fontsDir === undefined || context.fontsDir.trim() === '')
      ) {
        throw compileError(
          'The libass caption engine needs a fonts directory to burn captions at the final encode.',
          'Run the edit through cutwright lint or plan, which pass the install assets/fonts folder automatically, or set captions.engine to hyperframes in the preset.',
          'captions.engine',
          { captionsEngine: captions.engine },
        );
      }
      return {
        profile: format.export,
        width: format.width,
        height: format.height,
        rate: rateParam,
        captionsEngine: captions.engine,
        ...(captions.engine === 'libass' ? { fontsDir: context.fontsDir } : {}),
        ...(captions.engine === 'libass' && context.fontsManifest !== undefined
          ? { fontsManifest: context.fontsManifest }
          : {}),
      };
    }
    case 'chapters': {
      if (edit.chapters === undefined) {
        throw compileError(
          'Chapters are enabled but the edit has no chapters.',
          'Add a chapters list starting at 0 seconds, or set youtube.chapters_enabled to false.',
          'chapters',
          {},
        );
      }
      const chapters = edit.chapters.map(({ title, at }) => ({
        title,
        startFrame: secondsToFrame(at, rate, 'nearest'),
      }));
      const overlapIndex = chapters.findIndex(
        (chapter, index) => chapter.startFrame === chapters[index - 1]?.startFrame,
      );
      if (overlapIndex !== -1) {
        throw compileError(
          `Chapters ${String(overlapIndex)} and ${String(overlapIndex + 1)} start on the same frame.`,
          'Space the chapter starts so each rounds to a different frame at the preset frame rate.',
          'chapters',
          { chapterIndex: overlapIndex },
        );
      }
      return { chapters };
    }
    case 'thumbnail': {
      const youtube = preset.youtube;
      // Presets without a YouTube section use the thumbnail node's defaults.
      return youtube === undefined
        ? {}
        : {
            width: youtube.thumbnail_width,
            height: youtube.thumbnail_height,
            atFrame: secondsToFrame(youtube.thumbnail_at_s, rate, 'nearest'),
          };
    }
    case 'export-qa':
      // Flat real-node params (task P3.09), mirroring the export-QA
      // request model: the delivery size and rate from the preset
      // format, and the generic gate tolerances above.
      return {
        width: format.width,
        height: format.height,
        fps: rate.num / rate.den,
        loudness: master.lufs,
        loudnessTolerance: EXPORT_QA_LOUDNESS_TOLERANCE_LU,
        truePeakMaxDb: EXPORT_QA_TRUE_PEAK_MAX_DB,
      };
    case 'cue-qa':
      return { rate: rateParam };
    case 'stills':
      return { stills: review.stills };
    case 'contact-sheet':
      return { stills: review.stills };
    case 'cover':
      return { format: format.export };
    case 'review-pack':
      return { critic: review.critic, stills: review.stills };
    default:
      return undefined;
  }
}
