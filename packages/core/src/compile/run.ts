import type { Edit, Preset } from '@cutwright/schema';

import { buildPlan, topologicalOrder } from '../graph.js';
import type { ExternalAsset, Plan } from '../graph.js';
import type { Resolved } from '../preset.js';

import { MUSIC_BED_ASSET_KEY, OVERLAY_CARD_ASSET_KEY } from './constants.js';
import type { CompileOptions } from './constants.js';
import { compileError, rateFromFps, requireCompletePreset } from './errors.js';
import { validateBedSection } from './node-params-context.js';
import {
  HEAD_TRACK_ASSET_KEY,
  externalAssetKeyHash,
  plannedRegistry,
  sourceAudioAssetKey,
} from './planned-kinds.js';
import {
  compileSegment,
  indexSources,
  resolveEditPath,
  sourceAssetKey,
  validateAnchors,
} from './segments.js';
import { declaredShape, wireChain } from './wiring.js';

/**
 * Compiles an edit spec plus its resolved preset into a run plan (task
 * P1.11): seconds become frames once at the preset rate, paths resolve
 * relative to the edit, node specs follow the declared story, reel or YouTube
 * graph of architecture section 5 with params from the preset, and
 * every kind is referenced by name (unimplemented kinds stay `planned`
 * and stop `run` with `CR-E4401`). The plan is validated through
 * {@link buildPlan} against {@link plannedRegistry} with each source
 * declared as an external asset, so a wiring mistake is an internal
 * graph error here rather than a failed run later. Compile errors are
 * findings with key paths into `edit.yaml`. Segments must be inline in
 * v0; a segments file path is refused at `segments` until a later task
 * loads it. Edit `overrides` are not applied here: the caller merges
 * them into the preset layers before resolving, so origins stay true.
 * This function runs long because validation, conversion and wiring
 * share the one key-path wording, so splitting it would repeat both.
 *
 * @param edit - Edit spec, already schema-validated at its boundary.
 * @param resolvedPreset - Resolved preset with origins, from
 *   `resolvePreset`.
 * @param options - Edit folder and optional workspace.
 * @returns The compiled plan in execution order.
 * @throws {CutwrightError} `CR-E4601` with a key path into `edit.yaml` for
 *   every spec or preset problem compile can see; the planned-kind
 *   refusal `CR-E4401` is raised later by the executor, not here.
 */
export function compile(
  edit: Edit,
  resolvedPreset: Resolved<Preset>,
  options: CompileOptions,
): Plan {
  const preset = requireCompletePreset(resolvedPreset.value);
  const rate = rateFromFps(preset.format.fps);
  const sourcesById = indexSources(edit);
  const sourceIds = [...sourcesById.keys()];

  if (!Array.isArray(edit.segments)) {
    throw compileError(
      'Edit segments must be an inline list to compile.',
      'Inline the segments in edit.yaml, or fix the segments value to a list of segments.',
      'segments',
      {},
    );
  }
  if (edit.segments.length === 0) {
    throw compileError(
      'Edit has no segments to compile.',
      'Add at least one segment with in and out source seconds.',
      'segments',
      {},
    );
  }
  const seenSegmentIds = new Set<string>();
  edit.segments.forEach((segment, index) => {
    if (seenSegmentIds.has(segment.id)) {
      throw compileError(
        `Segment id "${segment.id}" appears twice.`,
        'Give every segment a unique id.',
        `segments[${String(index)}].id`,
        { segment: segment.id },
      );
    }
    seenSegmentIds.add(segment.id);
    if (!sourcesById.has(segment.source)) {
      throw compileError(
        `Segment "${segment.id}" names unknown source "${segment.source}".`,
        'Set the segment source to a source id from the edit sources list.',
        `segments[${String(index)}].source`,
        { segment: segment.id, source: segment.source },
      );
    }
  });

  const compiledSegments = edit.segments.map((segment, index) =>
    compileSegment(segment, rate, index),
  );
  validateAnchors(edit, seenSegmentIds);
  validateBedSection(edit);

  const entries = declaredShape(edit, preset);
  const sourcePathsById = new Map<string, string>();
  for (const sourceId of sourceIds) {
    const source = sourcesById.get(sourceId);
    if (source !== undefined) {
      sourcePathsById.set(sourceId, resolveEditPath(options.editDir, source.path));
    }
  }
  const { nodes, orderingEdges } = wireChain(entries, sourcesById, sourceIds, {
    edit,
    preset,
    rate,
    editDir: options.editDir,
    compiledSegments,
    sourcePathsById,
    presetOrigin: resolvedPreset.origin,
    ...(options.fontsDir === undefined ? {} : { fontsDir: options.fontsDir }),
    ...(options.fontsManifest === undefined ? {} : { fontsManifest: options.fontsManifest }),
    ...(options.renderProfile === undefined ? {} : { renderProfile: options.renderProfile }),
    ...(options.workspaceDir === undefined ? {} : { workspaceDir: options.workspaceDir }),
    ...(options.workspace === undefined
      ? {}
      : { workspaceBlocksPath: options.workspace.paths.blocks }),
    ...(options.builtinBlocksDir === undefined
      ? {}
      : { builtinBlocksDir: options.builtinBlocksDir }),
    ...(options.blockManifests === undefined ? {} : { blockManifests: options.blockManifests }),
  });

  const lastNode = nodes[nodes.length - 1];
  if (lastNode === undefined) {
    throw new Error('internal error: compiled plan has no nodes');
  }
  // Two sources written with one path name one external asset; dedupe
  // by key so buildPlan sees each external asset once. The declared
  // hash is the key itself (a hash of the written path): compile reads
  // no files, so the real content hash replaces it when ingest learns
  // to hash bytes at the P2 boundary.
  const externalAssetByKey = new Map<string, ExternalAsset>();
  for (const sourceId of sourceIds) {
    const source = sourcesById.get(sourceId);
    if (source === undefined) {
      throw new Error(`internal error: no source "${sourceId}" to declare external`);
    }
    const key = sourceAssetKey(source.path);
    if (!externalAssetByKey.has(key)) {
      externalAssetByKey.set(key, { key, type: 'video', sha256: key });
    }
    // Per-source audio externals for transcription and alignment
    // (task P3.09): run wiring points each at its source file, whose
    // audio the bridge tools decode themselves.
    const audioKey = sourceAudioAssetKey(sourceId);
    if (!externalAssetByKey.has(audioKey)) {
      externalAssetByKey.set(audioKey, {
        key: audioKey,
        type: 'audio',
        sha256: externalAssetKeyHash(audioKey),
      });
    }
  }
  // The punch head-track dummy external, declared whenever a punch
  // node is planned (task P3.09).
  if (nodes.some((node) => node.kind === 'punch')) {
    externalAssetByKey.set(HEAD_TRACK_ASSET_KEY, {
      key: HEAD_TRACK_ASSET_KEY,
      type: 'json',
      sha256: externalAssetKeyHash(HEAD_TRACK_ASSET_KEY),
    });
  }
  // The music-source external for the music build's `audio` port,
  // declared whenever a music or mix node is planned (audit #1, major
  // 2; task P6.09 side-branch wiring).
  if (nodes.some((node) => node.kind === 'music' || node.kind === 'mix')) {
    externalAssetByKey.set(MUSIC_BED_ASSET_KEY, {
      key: MUSIC_BED_ASSET_KEY,
      type: 'audio',
      sha256: externalAssetKeyHash(MUSIC_BED_ASSET_KEY),
    });
  }
  // The overlay card external, declared whenever an overlay node is
  // planned (finding 3): run wiring resolves the edit's
  // `overlay.card` file to this key and hashes its bytes.
  if (nodes.some((node) => node.kind === 'overlay')) {
    externalAssetByKey.set(OVERLAY_CARD_ASSET_KEY, {
      key: OVERLAY_CARD_ASSET_KEY,
      type: 'image',
      sha256: externalAssetKeyHash(OVERLAY_CARD_ASSET_KEY),
    });
  }
  const builtPlan = buildPlan(nodes, plannedRegistry, {
    externalAssets: [...externalAssetByKey.values()],
    targets: [lastNode.id],
  });
  if (orderingEdges.length === 0) {
    return builtPlan;
  }
  // The one-input-per-kind wiring can only name one fanned-in source
  // in the shared node's input, so the remaining fan-in lives in the
  // edge list: the executor then waits for every per-source terminal
  // before the shared chain starts, and reachability from every used
  // source to the targets holds. The thumbnail also orders before QA
  // without passing an asset to it. Duplicate edges collapse, and the
  // merged edge list is revalidated as a DAG in buildPlan's sorted order.
  const edgeKeys = new Set(
    builtPlan.edges.map(([fromNodeId, toNodeId]) => `${fromNodeId}\u0000${toNodeId}`),
  );
  for (const [fromNodeId, toNodeId] of orderingEdges) {
    edgeKeys.add(`${fromNodeId}\u0000${toNodeId}`);
  }
  const edges: [from: string, to: string][] = [...edgeKeys]
    .map((edgeKey): [string, string] => {
      const separatorIndex = edgeKey.indexOf('\u0000');
      return [edgeKey.slice(0, separatorIndex), edgeKey.slice(separatorIndex + 1)];
    })
    .sort((firstEdge, secondEdge) =>
      firstEdge[0] < secondEdge[0]
        ? -1
        : firstEdge[0] > secondEdge[0]
          ? 1
          : firstEdge[1] < secondEdge[1]
            ? -1
            : firstEdge[1] > secondEdge[1]
              ? 1
              : 0,
    );
  const nodeById = new Map(builtPlan.nodes.map((node) => [node.id, node]));
  const orderedNodes = topologicalOrder({ ...builtPlan, edges }).map((nodeId) => {
    const node = nodeById.get(nodeId);
    if (node === undefined) {
      throw new Error(`internal error: no compiled node "${nodeId}"`);
    }
    return node;
  });
  return { ...builtPlan, nodes: orderedNodes, edges };
}
