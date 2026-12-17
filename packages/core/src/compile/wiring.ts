import type { Edit } from '@cutwright/schema';

import { outputAssetKey, safeFilesystemName } from '../graph.js';
import type { NodeSpec } from '../graph.js';

import { MUSIC_BED_ASSET_KEY, OVERLAY_CARD_ASSET_KEY } from './constants.js';
import type { CompletePreset } from './errors.js';
import { nodeParams } from './node-params.js';
import type { NodeParamsContext } from './node-params-context.js';
import { HEAD_TRACK_ASSET_KEY, sourceAudioAssetKey } from './planned-kinds.js';
import { compileReelShape } from './reel.js';
import { resolveEditPath, sourceAssetKey } from './segments.js';
import { compileStoryShape } from './story.js';
import type { CompileShapeEntry } from './story.js';

/**
 * One declared shape entry expanded to a concrete node: a templated id
 * has become one id per source, carrying the source it belongs to.
 */
export interface ConcreteNode {
  /** Concrete node id, with every template expanded. */
  id: string;
  /** Node kind registered for this node. */
  kind: string;
  /** Footage source id, for a per-source node. */
  sourceId?: string;
}

/**
 * Expands declared shape entries to concrete nodes: `source-A` becomes
 * `source-<sourceId>` once per footage source, in edit order. A
 * non-templated id stays as itself.
 *
 * @param entries - Declared shape entries in graph order.
 * @param sourceIds - Source ids in edit order.
 * @returns Concrete nodes in declared order.
 */
export function expandEntries(
  entries: readonly CompileShapeEntry[],
  sourceIds: readonly string[],
): ConcreteNode[] {
  const concrete: ConcreteNode[] = [];
  for (const entry of entries) {
    if (!entry.id.includes('source-A')) {
      concrete.push({ id: entry.id, kind: entry.kind });
    } else {
      for (const sourceId of sourceIds) {
        concrete.push({
          // The node id is a filesystem segment for the executor, so
          // the source id rides encoded (injective, separator-free);
          // the raw id still reaches params through `sourceId`.
          id: entry.id.replaceAll('source-A', `source-${safeFilesystemName(sourceId)}`),
          kind: entry.kind,
          sourceId,
        });
      }
    }
  }
  return concrete;
}

/**
 * Wires expanded shape entries into node specs (task P3.09 multi-input
 * wiring): kinds with real nodes wire every declared input to its
 * producer's output ({@link outputAssetKey}, ruling LA-7) or to a
 * declared external asset - per-source audio for transcription and
 * alignment, the dummy head track for punch - while kinds still
 * planned wire their single input to the chain predecessor's output
 * of the matching type. Per-source entries chain within their own
 * source, then the single chain continues from the last per-source
 * node. This helper runs long because the special wirings and the
 * predecessor bookkeeping differ per kind, so splitting it would
 * duplicate the wiring below.
 *
 * @param entries - Declared shape entries in order.
 * @param sourcesById - Sources by id.
 * @param sourceIds - Source ids in edit order.
 * @param context - Params context shared by every node.
 * @returns Node specs in declared order, plus ordering edges that keep
 *   each source terminal and the YouTube thumbnail reachable from
 *   downstream targets without adding an input port.
 */
export function wireChain(
  entries: readonly CompileShapeEntry[],
  sourcesById: ReadonlyMap<string, { id: string; path: string }>,
  sourceIds: readonly string[],
  context: Omit<NodeParamsContext, 'sourceId' | 'resolvedSourcePath'>,
): { nodes: NodeSpec<unknown>[]; orderingEdges: [from: string, to: string][] } {
  const nodes: NodeSpec<unknown>[] = [];
  const orderingEdges: [from: string, to: string][] = [];
  const expandedEntries = expandEntries(entries, sourceIds);
  const firstSourceId = sourceIds[0] ?? '';
  // Precompute every concrete node id by kind so cross-branch inputs
  // (music feeds mix, head-track feeds camera, tighten voice feeds the
  // voice tools) can be wired in one pass regardless of table order.
  const nodeIdByKind = new Map<string, string>();
  for (const concrete of expandedEntries) {
    if (!nodeIdByKind.has(concrete.kind)) {
      nodeIdByKind.set(concrete.kind, concrete.id);
    }
  }
  const ingestBySourceId = new Map<string, string>();
  const transcribeBySourceId = new Map<string, string>();
  const alignBySourceId = new Map<string, string>();
  for (const concrete of expandedEntries) {
    if (concrete.sourceId === undefined) {
      continue;
    }
    if (concrete.kind === 'ingest') {
      ingestBySourceId.set(concrete.sourceId, concrete.id);
    } else if (concrete.kind === 'transcribe') {
      transcribeBySourceId.set(concrete.sourceId, concrete.id);
    } else if (concrete.kind === 'align') {
      alignBySourceId.set(concrete.sourceId, concrete.id);
    }
  }
  const firstSourceNodeId = (kind: string): string | undefined =>
    expandedEntries.find(
      (concrete) => concrete.kind === kind && concrete.sourceId === firstSourceId,
    )?.id ?? nodeIdByKind.get(kind);

  /**
   * Keys one earlier node's output port, failing as an internal error
   * when the declared shape did not produce that node first.
   */
  const outputOf = (nodeId: string | undefined, outputPort: string, consumerId: string): string => {
    if (nodeId === undefined) {
      throw new Error(
        `internal error: node "${consumerId}" needs an earlier node producing output "${outputPort}"`,
      );
    }
    return outputAssetKey(nodeId, outputPort);
  };

  /** Keys one kind's output port in the precomputed id map. */
  const kindOutput = (kind: string, outputPort: string, consumerId: string): string =>
    outputOf(nodeIdByKind.get(kind), outputPort, consumerId);

  /** The first source's aligned words (or transcript when align is off). */
  const wordsOutput = (consumerId: string): string => {
    const alignId = firstSourceNodeId('align');
    if (alignId !== undefined) {
      return outputAssetKey(alignId, 'words');
    }
    return outputOf(
      firstSourceNodeId('transcribe') ?? transcribeBySourceId.get(firstSourceId),
      'transcript',
      consumerId,
    );
  };

  /** The picture output after compositing (or the base when absent). */
  const pictureOutput = (consumerId: string): string =>
    nodeIdByKind.has('composite')
      ? kindOutput('composite', 'video', consumerId)
      : nodeIdByKind.has('overlay')
        ? kindOutput('overlay', 'video', consumerId)
        : kindOutput('base', 'base', consumerId);

  const templateExportName = context.preset.format.export;
  const needsReframeWindows = (context.edit.export ?? []).some((entry) => {
    const exportName = typeof entry === 'string' ? entry : entry.preset;
    return exportName !== templateExportName;
  });

  for (const concrete of expandedEntries) {
    const source = concrete.sourceId === undefined ? undefined : sourcesById.get(concrete.sourceId);
    if (concrete.sourceId !== undefined && source === undefined) {
      throw new Error(
        `internal error: expanded node "${concrete.id}" names unknown source "${concrete.sourceId}"`,
      );
    }
    const resolvedSourcePath =
      source === undefined ? undefined : resolveEditPath(context.editDir, source.path);
    const params = nodeParams(concrete.kind, {
      ...context,
      ...(concrete.sourceId === undefined ? {} : { sourceId: concrete.sourceId }),
      ...(resolvedSourcePath === undefined ? {} : { resolvedSourcePath }),
    });
    const inputs: Record<string, string> = {};
    switch (concrete.kind) {
      case 'ingest': {
        if (source === undefined) {
          throw new Error(`internal error: ingest node "${concrete.id}" has no source`);
        }
        inputs.source = sourceAssetKey(source.path);
        break;
      }
      case 'transcribe':
        inputs.audio = sourceAudioAssetKey(concrete.sourceId ?? firstSourceId);
        break;
      case 'align':
        inputs.audio = sourceAudioAssetKey(concrete.sourceId ?? firstSourceId);
        inputs.transcript = outputOf(
          transcribeBySourceId.get(concrete.sourceId ?? firstSourceId),
          'transcript',
          concrete.id,
        );
        break;
      case 'match-takes':
        inputs.words = wordsOutput(concrete.id);
        inputs.audio = sourceAudioAssetKey(firstSourceId);
        break;
      case 'picks':
        inputs.takes = kindOutput('match-takes', 'takes', concrete.id);
        break;
      case 'cut-plan':
        inputs.video = outputOf(ingestBySourceId.get(firstSourceId), 'video', concrete.id);
        inputs.gate = wordsOutput(concrete.id);
        // Keep every additional source in the target ancestry even
        // though the single gate port carries only the first source's
        // words: each other source's terminal align/transcribe node
        // orders before the shared cut plan.
        for (const sourceId of sourceIds) {
          if (sourceId === firstSourceId) {
            continue;
          }
          const terminalId = alignBySourceId.get(sourceId) ?? transcribeBySourceId.get(sourceId);
          if (terminalId !== undefined) {
            orderingEdges.push([terminalId, concrete.id]);
          }
        }
        break;
      case 'cut-reel':
        inputs.timeline = kindOutput('cut-plan', 'timeline', concrete.id);
        break;
      case 'punch':
        inputs.video = kindOutput('cut-reel', 'video', concrete.id);
        inputs.headTrack = HEAD_TRACK_ASSET_KEY;
        inputs.timeline = kindOutput('cut-plan', 'timeline', concrete.id);
        break;
      case 'tighten':
        inputs.video = kindOutput('punch', 'video', concrete.id);
        inputs.timeline = kindOutput('cut-plan', 'timeline', concrete.id);
        inputs.words = wordsOutput(concrete.id);
        break;
      case 'voice-clean':
        inputs.audio = kindOutput('tighten', 'voice', concrete.id);
        break;
      case 'voice-enhance':
        inputs.audio = kindOutput('voice-clean', 'cleaned', concrete.id);
        break;
      case 'grade':
        inputs.video = kindOutput('punch', 'video', concrete.id);
        break;
      case 'finish':
        inputs.video = kindOutput('grade', 'graded', concrete.id);
        break;
      case 'head-track':
        inputs.video = kindOutput('punch', 'video', concrete.id);
        break;
      case 'matte':
        inputs.video = kindOutput('punch', 'video', concrete.id);
        break;
      case 'camera':
        inputs.timeline = kindOutput('tighten', 'timeline', concrete.id);
        inputs.headTrack = nodeIdByKind.has('head-track')
          ? kindOutput('head-track', 'head', concrete.id)
          : HEAD_TRACK_ASSET_KEY;
        break;
      case 'base':
        inputs.video = nodeIdByKind.has('finish')
          ? kindOutput('finish', 'video', concrete.id)
          : kindOutput('grade', 'graded', concrete.id);
        inputs.camera = kindOutput('camera', 'camera', concrete.id);
        if (nodeIdByKind.has('matte')) {
          inputs.alpha = kindOutput('matte', 'matte', concrete.id);
        }
        break;
      case 'reframe':
        inputs.video = kindOutput('base', 'base', concrete.id);
        inputs.headTrack = nodeIdByKind.has('head-track')
          ? kindOutput('head-track', 'head', concrete.id)
          : HEAD_TRACK_ASSET_KEY;
        break;
      case 'captions':
        inputs.words = wordsOutput(concrete.id);
        inputs.timeline = kindOutput('cut-plan', 'timeline', concrete.id);
        break;
      case 'overlay':
        // The card composes over the base picture (architecture
        // section 5 order: captions, overlay, cues); downstream
        // composite/sfx take the overlay output as their picture.
        inputs.video = kindOutput('base', 'base', concrete.id);
        inputs.card = OVERLAY_CARD_ASSET_KEY;
        break;
      case 'cues':
        inputs.captions = kindOutput('captions', 'captionsAss', concrete.id);
        break;
      case 'compose-layers':
        inputs.cues = kindOutput('cues', 'cues', concrete.id);
        inputs.captions = kindOutput('captions', 'captionsAss', concrete.id);
        break;
      case 'render-layer':
        inputs.composition = kindOutput('compose-layers', 'front', concrete.id);
        break;
      case 'composite': {
        inputs.video = nodeIdByKind.has('overlay')
          ? kindOutput('overlay', 'video', concrete.id)
          : kindOutput('base', 'base', concrete.id);
        if (nodeIdByKind.has('matte')) {
          inputs.matte = kindOutput('matte', 'matte', concrete.id);
        }
        if (nodeIdByKind.has('render-layer')) {
          inputs.front = kindOutput('render-layer', 'video', concrete.id);
        }
        break;
      }
      case 'music':
        inputs.audio = MUSIC_BED_ASSET_KEY;
        break;
      case 'sfx':
        inputs.video = pictureOutput(concrete.id);
        // The processed voice joins the tail here (finding 2): the
        // picture chain drops audio, so the tighten voice (cleaned,
        // then enhanced when planned) is muxed by sfx, the first
        // sound-tail node, and rides its output through mix and
        // loudness (reel) or audio-chain (story).
        if (nodeIdByKind.has('voice-enhance')) {
          inputs.voice = kindOutput('voice-enhance', 'enhanced', concrete.id);
        } else if (nodeIdByKind.has('voice-clean')) {
          inputs.voice = kindOutput('voice-clean', 'cleaned', concrete.id);
        } else if (nodeIdByKind.has('tighten')) {
          inputs.voice = kindOutput('tighten', 'voice', concrete.id);
        }
        break;
      case 'mix':
        inputs.video = kindOutput('sfx', 'video', concrete.id);
        inputs.bed = kindOutput('music', 'bed', concrete.id);
        break;
      case 'loudness':
        inputs.video = nodeIdByKind.has('mix')
          ? kindOutput('mix', 'video', concrete.id)
          : kindOutput('sfx', 'video', concrete.id);
        break;
      case 'encode':
        inputs.video = kindOutput('loudness', 'video', concrete.id);
        if (needsReframeWindows && nodeIdByKind.has('reframe')) {
          inputs.windows = kindOutput('reframe', 'windows', concrete.id);
        }
        break;
      case 'audio-chain':
        inputs.video = kindOutput('sfx', 'video', concrete.id);
        inputs.timeline = kindOutput('cut-plan', 'timeline', concrete.id);
        break;
      case 'encode-final':
        inputs.video = kindOutput('audio-chain', 'video', concrete.id);
        inputs.captionsAss = kindOutput('captions', 'captionsAss', concrete.id);
        break;
      case 'chapters':
        inputs.video = kindOutput('encode-final', 'video', concrete.id);
        break;
      case 'thumbnail':
        inputs.video = nodeIdByKind.has('chapters')
          ? kindOutput('chapters', 'video', concrete.id)
          : kindOutput('encode-final', 'video', concrete.id);
        break;
      case 'export-qa': {
        const priorVideoKind = nodeIdByKind.has('thumbnail')
          ? nodeIdByKind.has('chapters')
            ? 'chapters'
            : 'encode-final'
          : nodeIdByKind.has('encode')
            ? 'encode'
            : 'encode-final';
        inputs.video = kindOutput(priorVideoKind, 'video', concrete.id);
        if (nodeIdByKind.has('thumbnail')) {
          orderingEdges.push([kindOutputId(nodeIdByKind, 'thumbnail'), concrete.id]);
        }
        break;
      }
      case 'cue-qa':
        inputs.report = kindOutput('export-qa', 'report', concrete.id);
        break;
      case 'stills':
        inputs.report = kindOutput('cue-qa', 'report', concrete.id);
        break;
      case 'contact-sheet':
        inputs.image = kindOutput('stills', 'image', concrete.id);
        break;
      case 'cover':
        inputs.image = kindOutput('contact-sheet', 'image', concrete.id);
        break;
      case 'review-pack':
        inputs.image = kindOutput('cover', 'image', concrete.id);
        break;
      default:
        throw new Error(`internal error: compiler has no wiring for kind "${concrete.kind}"`);
    }
    nodes.push({ id: concrete.id, kind: concrete.kind, params, inputs });
    // Ordering edges keep the human gate ahead of all cut work and the
    // music side branch inside its declared place without inventing an
    // input port the consuming kinds do not declare.
    if (concrete.kind === 'cut-plan' && nodeIdByKind.has('picks')) {
      orderingEdges.push([kindOutputId(nodeIdByKind, 'picks'), concrete.id]);
    }
    if (concrete.kind === 'music' && nodeIdByKind.has('composite')) {
      orderingEdges.push([kindOutputId(nodeIdByKind, 'composite'), concrete.id]);
    }
    if (concrete.kind === 'sfx' && nodeIdByKind.has('music')) {
      orderingEdges.push([kindOutputId(nodeIdByKind, 'music'), concrete.id]);
    }
  }
  return { nodes, orderingEdges };
}

/**
 * Reads one precomputed node id from the kind map, failing as an
 * internal error when the entry is missing.
 *
 * @param nodeIdByKind - Concrete node id per kind.
 * @param kind - Node kind to read.
 * @returns The node id.
 */
export function kindOutputId(nodeIdByKind: ReadonlyMap<string, string>, kind: string): string {
  const nodeId = nodeIdByKind.get(kind);
  if (nodeId === undefined) {
    throw new Error(`internal error: no node id for kind "${kind}"`);
  }
  return nodeId;
}

/**
 * Returns the engine the preset names for `voice-enhance`, when it
 * turns enhancement on (task P8.11). Enhancement is off by default, so
 * a missing `nodes` section or a `nodes.voice-enhance` entry with only
 * a device keeps the node out of the plan: a device says where an
 * engine would run, not whether it runs.
 *
 * @param preset - Complete resolved preset.
 * @returns The chosen enhancement engine name, or undefined when off.
 */
export function voiceEnhanceEngine(preset: CompletePreset): string | undefined {
  return preset.nodes?.['voice-enhance']?.engine;
}

/**
 * Tests whether the preset asks for finishing treatments (task P6.11,
 * audit #2 M2): any key set under `look.finish`, by any layer. The
 * finish node is then planned after the grade, so a finish look is
 * never dropped silently; with no key set the node stays out of the
 * plan, because a finish with every treatment off is only a re-encode.
 *
 * @param preset - Complete resolved preset.
 * @returns True when at least one `look.finish` key is set.
 */
export function finishRequested(preset: CompletePreset): boolean {
  const finish = preset.look?.finish;
  return finish !== undefined && Object.values(finish).some((value) => value !== undefined);
}

/**
 * Selects the declared shape entries for one edit kind and preset
 * (architecture section 5): a reel takes the takes gate and the matte
 * chain, a story skips both unless turned on. The preset turns the
 * matte on through `matte.enabled` for either kind, so a preset that
 * disables the matte drops the matte node. The head track is planned
 * either way (task P8.09): the `mediapipe-face` engine reads the base
 * video directly, so camera and reframe never need a matte ancestor;
 * only the `matte-head` engine still needs the matte node ahead of it,
 * because it measures the alpha that node produces. No preset key switches
 * takes list or a choices file; `takes: {from: auto}` and a script
 * alone (both present in `examples/story-min`) keep the gate out.
 * Alignment is optional for stories (task P3.08): `transcribe.align:
 * false` drops the story align entries, and the takes gate inserted
 * after alignment then follows transcription directly. Reels keep
 * their align node (finding 8). The HyperFrames compose chain
 * (`compose-layers`, `render-layer`, `composite`) is planned only
 * for the `hyperframes` caption engine: a libass (or any
 * non-hyperframes) story burns captions at `encode-final`, so
 * planning the compose kinds would stop the run at CR-E4401 before
 * the audio chain for a finish that exists (task P3.08 review
 * round 2, finding 5). The ASS-producing `captions` node that feeds
 * `encode-final` is assigned to P3.09 (R-15 in `decisions.md`).
 * The `voice-enhance` entry joins only when the preset names its
 * engine (task P8.11): enhancement is an opt-in step, while
 * `voice-clean` stays on the default chain. The `finish` entry joins
 * after the grade only when the preset sets a `look.finish` key
 * (task P6.11, audit #2 M2), for reels and stories alike. The
 * `overlay` entry joins only when the edit names a card in its
 * `overlay` block (task P6.09 fix round, finding 3), likewise.
 * YouTube follows the story shape through the final encode, then adds
 * optional chapter metadata and a thumbnail before export QA. Its
 * default pipeline omits matte and head tracking.
 *
 * @param edit - Edit spec being compiled.
 * @param preset - Complete resolved preset.
 * @returns Shape entries in execution order.
 */
export function declaredShape(edit: Edit, preset: CompletePreset): CompileShapeEntry[] {
  // The head track's MediaPipe engine reads the base picture, so reels
  // and stories can plan it with matte off (task P8.09 finding 2).
  // The `matte-head` engine measures the matte node's alpha, so that
  // engine keeps the matte ahead of it even when the preset switch is
  // off: the engine choice itself asks for the matte.
  const matteHeadEngine = preset.nodes?.['head-track']?.engine === 'matte-head';
  const matteEnabled = preset.matte.enabled || matteHeadEngine;
  const alignEnabled = preset.transcribe.align ?? true;
  const enhanceEngine = voiceEnhanceEngine(preset);
  const finishPlanned = finishRequested(preset);
  if (edit.kind === 'reel') {
    // A reel keeps its pre-P3.08 shape here: alignment dropping is a
    // story option only (task P3.08 review, finding 8), so no align
    // filter applies to reels. Only the matte is gated; the head track
    // is always planned. The voice-enhance node joins only when the
    // preset names its engine (task P8.11), and both voice tools sit
    // after cut-reel, so they clean the cut audio rather than the raw
    // takes.
    return (
      compileReelShape
        .filter((entry) => entry.kind !== 'matte' || matteEnabled)
        .filter((entry) => entry.kind !== 'voice-enhance' || enhanceEngine !== undefined)
        .filter((entry) => entry.kind !== 'finish' || finishPlanned)
        // The overlay card joins only when the edit names one
        // (finding 3): with no card there is nothing to composite.
        .filter((entry) => entry.kind !== 'overlay' || edit.overlay !== undefined)
        // A reel with no music bed skips the music build and the mix
        // step: mix places a bed under the voice and the real mix kind
        // refuses a silent bed, so loudness masters the voice directly.
        .filter(
          (entry) =>
            (entry.kind !== 'music' && entry.kind !== 'mix') || edit.sound?.bed !== undefined,
        )
        .map((entry) => ({ id: entry.id, kind: entry.kind }))
    );
  }
  const wantsTakesGate =
    edit.choices !== undefined || (edit.takes !== undefined && edit.takes.from !== 'auto');
  // Only the hyperframes engine plans the compose chain (see the
  // doc comment above): libass burns at encode-final instead.
  const composeChainPlanned = preset.captions.engine === 'hyperframes';
  const entries: CompileShapeEntry[] = [];
  for (const entry of compileStoryShape) {
    if (
      !composeChainPlanned &&
      (entry.kind === 'compose-layers' ||
        entry.kind === 'render-layer' ||
        entry.kind === 'composite')
    ) {
      continue;
    }
    // Enhancement is off unless the preset names its engine (task
    // P8.11); voice-clean stays because it is the default chain.
    if (entry.kind === 'voice-enhance' && enhanceEngine === undefined) {
      continue;
    }
    // Finishing joins only when the preset sets a look.finish key.
    if (entry.kind === 'finish' && !finishPlanned) {
      continue;
    }
    // The overlay card joins only when the edit names one (finding 3).
    if (entry.kind === 'overlay' && edit.overlay === undefined) {
      continue;
    }
    // A non-reel shape carries the music build only when the edit names
    // a bed: with no bed the story/youtube plan must not stop at a
    // multi-port planned music kind (task P6.09 fix round, finding 2).
    // With a bed the music node stays so `run` refuses CR-E4401 early.
    if (entry.kind === 'music' && edit.sound?.bed === undefined) {
      continue;
    }
    entries.push({ id: entry.id, kind: entry.kind });
    if (entry.kind === 'align' && wantsTakesGate) {
      entries.push({ id: 'match-takes', kind: 'match-takes' });
      entries.push({ id: 'picks', kind: 'picks' });
    }
    if (entry.kind === 'base') {
      if (matteEnabled) {
        entries.push({ id: 'matte', kind: 'matte' });
      }
      // Stories always plan head tracking for camera and reframe (P8.09).
      // YouTube preserves P14.01's opt-in matte and head-track chain.
      if (edit.kind === 'story' || matteEnabled) {
        entries.push({ id: 'head-track', kind: 'head-track' });
      }
    }
    if (entry.kind === 'encode-final' && edit.kind === 'youtube') {
      if (preset.youtube?.chapters_enabled !== false) {
        entries.push({ id: 'chapters', kind: 'chapters' });
      }
      entries.push({ id: 'thumbnail', kind: 'thumbnail' });
    }
  }
  return alignEnabled ? entries : entries.filter((entry) => entry.kind !== 'align');
}
