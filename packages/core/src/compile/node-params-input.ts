import { VOICE_ENHANCE_DEVICES, VOICE_ENHANCE_ENGINE_MODELS } from './constants.js';
import { compileError } from './errors.js';
import { originBeyondBase } from './node-params-context.js';
import type { PreparedNodeParams } from './node-params-shared.js';
import {
  declaredAudioShots,
  declaredPunchBlueprint,
  durationPairToFrames,
  durationToFrames,
  resolveEditPath,
} from './segments.js';

export function inputNodeParams(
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
    cut,
    transcribe,
    camera,
    format,
    segmentParams,
    rateParam,
    firstSourcePath,
  } = prepared;

  switch (kind) {
    case 'ingest':
      return {
        sourceId: context.sourceId ?? '',
        path: context.resolvedSourcePath ?? '',
        rate: rateParam,
      };
    case 'transcribe':
      // Only the keys the transcribe kind's strict params accept: the
      // preset's `align` switch shapes the graph (declaredShape), and
      // the script reaches match-takes, so neither belongs here. The
      // P3 gate's story run (RW-7) failed CR-E4307 on these extras.
      return {
        engine: transcribe.engine,
        ...(transcribe.model === undefined ? {} : { model: transcribe.model }),
      };
    case 'align':
      // The align kind's strict params take no timeline rate (the P3
      // gate's story run failed CR-E4307 on it); defaults apply.
      return {};
    case 'match-takes': {
      // Real match-takes params (task P6.09 fix round, finding 1): the
      // node refuses to write takes.yaml without the presentation
      // fields, so they are derived from the edit itself (title, a
      // filename-safe draft key, the first source and the script path).
      // Picks resolves the proxy relative to reelRoot, so the source
      // path stays edit-relative.
      const titleKey =
        edit.title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '') || 'edit';
      return {
        ...(edit.script === undefined ? {} : { scriptPath: resolveEditPath(editDir, edit.script) }),
        takes: edit.takes === undefined ? { from: 'auto' } : { from: edit.takes.from },
        title: edit.title,
        key: titleKey,
        source: firstSourcePath,
        proxy: firstSourcePath,
        transcript: edit.script ?? firstSourcePath,
      };
    }
    case 'picks':
      return {
        choicesPath:
          edit.choices === undefined
            ? resolveEditPath(editDir, 'edit/choices.json')
            : resolveEditPath(editDir, edit.choices),
        // The takes asset reaches the gate from the executor's
        // work/cache layout, so the reel the document's proxy
        // resolves against is passed explicitly (the folder the
        // edit's relative paths already resolve against).
        reelRoot: editDir,
      };
    case 'cut-plan':
      return {
        rate: rateParam,
        segments: segmentParams,
        cut: {
          gap: durationPairToFrames(cut.gap_s, rate),
          chapterGap: durationPairToFrames(cut.chapter_gap_s, rate),
          // Handles and the silence minimum travel in seconds,
          // unchanged from the preset (Codex review finding 3): the
          // planner subtracts handles before its final floor/ceil and
          // the minimum is the `silencedetect` threshold itself, so
          // quantizing either here would move measured edges.
          handleInSeconds: cut.handle_in_s,
          handleOutSeconds: cut.handle_out_s,
          silenceDb: cut.silence_db,
          silenceMinSeconds: cut.silence_min_s,
          joinFadeFrames: durationToFrames(cut.join_fade_s, rate),
          setupAtempo: cut.setup_atempo,
        },
      };
    case 'cut-reel':
      return { rate: rateParam, segments: segmentParams.map((segment) => segment.id) };
    case 'punch':
      // Real punch params (fix round, finding 6): the declared
      // camera-shot blueprint (segment, source start, zoom) plus the
      // preset output size. The node derives timeline shots from the
      // measured cut-plan timeline wired to its `timeline` input, so
      // measured edges supersede this blueprint exactly as they do
      // for audio-chain. The declared tiling still runs as a proof
      // (segments trimming to nothing refuse here at compile time).
      // Anchors stay centre: the edit schema carries no per-shot
      // anchor, and the preset `camera.anchor` head path needs a head
      // track no node produces yet. A camera anchor or layout set
      // beyond the base preset is an explicit request this compiler
      // cannot honour yet, so it refuses here instead of silently
      // centre-framing (fix round, finding 7); the base preset's own
      // anchor compiles and `run` warns CR-W4309 under it.
      const layoutsRequestedBeyondBase = Object.keys(context.presetOrigin).some(
        (keyPath) =>
          (keyPath === 'camera.layouts' || keyPath.startsWith('camera.layouts.')) &&
          originBeyondBase(context.presetOrigin, keyPath),
      );
      if (camera.anchor !== 'centre' && originBeyondBase(context.presetOrigin, 'camera.anchor')) {
        throw compileError(
          `Camera anchor "${camera.anchor}" is set in the preset, but compiled punch anchors on the centre until the head-track work lands.`,
          'Set camera.anchor to centre in the preset, or remove the anchor so the base default applies.',
          'camera.anchor',
          { anchor: camera.anchor, reason: 'camera-anchor-not-centre' },
        );
      }
      if (Object.keys(camera.layouts).length > 0 && layoutsRequestedBeyondBase) {
        throw compileError(
          'Camera layouts are set in the preset, but compiled punch ignores layouts until the camera work lands.',
          'Clear camera.layouts in the preset, or remove the layouts so the base defaults apply.',
          'camera.layouts',
          { layouts: Object.keys(camera.layouts), reason: 'camera-layouts-unsupported' },
        );
      }
      declaredAudioShots(compiledSegments, rate);
      return {
        rate: rateParam,
        outputWidth: format.width,
        outputHeight: format.height,
        pixelFormat: 'yuv420p',
        declaredShots: declaredPunchBlueprint(compiledSegments),
      };
    case 'voice-clean':
      // The real voice-clean node's strict params carry only its loudnorm
      // switch; the preset clean engine is resolved into the node's
      // existing implementation, so no unknown `engine` key reaches it.
      return { loudnorm: false };
    case 'voice-enhance': {
      // Enhancement is off unless the preset names its engine (task
      // P8.11): declaredShape only plans this node when `preset.nodes`
      // carries an engine for it, so a miss here is an internal bug.
      const enhanceChoice = preset.nodes?.['voice-enhance'];
      if (enhanceChoice?.engine === undefined) {
        throw new Error('internal error: voice-enhance planned without a preset engine');
      }
      // The node's strict params take only the ClearVoice model (audit
      // #1, major 1), so the engine maps to its model here and every
      // preset choice the node cannot honour refuses instead of being
      // dropped or failing CR-E4307 at run time.
      const model = VOICE_ENHANCE_ENGINE_MODELS[enhanceChoice.engine];
      if (model === undefined) {
        throw compileError(
          `Voice-enhance engine "${enhanceChoice.engine}" has no model the voice-enhance node can run.`,
          `Set nodes.voice-enhance.engine in the preset to one of: ${Object.keys(VOICE_ENHANCE_ENGINE_MODELS).join(', ')}.`,
          'nodes.voice-enhance.engine',
          { engine: enhanceChoice.engine, reason: 'voice-enhance-engine-unknown' },
        );
      }
      if (enhanceChoice.device !== undefined && !VOICE_ENHANCE_DEVICES.has(enhanceChoice.device)) {
        throw compileError(
          `Voice-enhance device "${enhanceChoice.device}" is set in the preset, but the voice-enhance node runs on the GPU only.`,
          'Set nodes.voice-enhance.device to auto or cuda in the preset, or remove it.',
          'nodes.voice-enhance.device',
          { device: enhanceChoice.device, reason: 'voice-enhance-device-unsupported' },
        );
      }
      const unsupportedKeys = Object.keys(enhanceChoice).filter(
        (key) => key !== 'engine' && key !== 'device',
      );
      if (unsupportedKeys.length > 0) {
        throw compileError(
          `Voice-enhance engine parameters ${unsupportedKeys.join(', ')} are set in the preset, but the voice-enhance node takes none.`,
          'Remove these keys from nodes.voice-enhance in the preset; only engine and device apply.',
          `nodes.voice-enhance.${unsupportedKeys[0] ?? ''}`,
          { keys: unsupportedKeys, reason: 'voice-enhance-params-unsupported' },
        );
      }
      return { model };
    }
    case 'tighten':
      // Real tighten params (task P6.09 fix round, finding 1): preset
      // gap ranges, chapter gaps, setup tempo, join fade, silence
      // threshold, per-segment blueprint extras and source-second
      // markers, so the tighten node shrinks real speech spans instead
      // of falling back to its schema defaults.
      return {
        rate: rateParam,
        gapFrames: durationPairToFrames(cut.gap_s, rate),
        chapterGapFrames: durationPairToFrames(cut.chapter_gap_s, rate),
        setupAtempo: cut.setup_atempo,
        joinFadeSeconds: cut.join_fade_s,
        silenceDb: cut.silence_db,
        silenceMinSeconds: cut.silence_min_s,
        segments: compiledSegments.map((segment) => ({
          id: segment.id,
          ...(segment.setup === undefined ? {} : { setup: segment.setup }),
          ...(segment.atempo === undefined ? {} : { atempo: segment.atempo }),
          shots: segment.shots.map((shot) => ({
            startFrame: shot.startFrame,
            ...(shot.layout === undefined ? {} : { layout: shot.layout }),
            ...(shot.zoom === undefined ? {} : { zoom: shot.zoom }),
          })),
        })),
        markers: (edit.markers ?? []).map((marker) => ({
          name: marker.name,
          atSeconds: marker.at,
        })),
      };
    default:
      return undefined;
  }
}
