import { join } from 'node:path';

import type { Edit } from '@cutwright/schema';

import { frameToSeconds, toFrame } from '../time.js';
import type { Frame, Rate } from '../time.js';

import type { CompletePreset } from './errors.js';
import { compiledTimelineFrames } from './node-params-context.js';
import type { NodeParamsContext } from './node-params-context.js';
import type { CompiledSegment } from './segments.js';

/** One compiled segment as the node params carry it. */
export interface PreparedSegmentParams {
  id: string;
  source: string;
  sourcePath: string;
  startFrame: Frame;
  endFrame: Frame;
  skipBeforeFrames: Frame;
  skipAfterFrames: Frame;
  setup?: boolean;
  atempo?: number;
  expectFrames?: { startFrame: Frame; endFrame: Frame };
  shots: { startFrame: Frame; layout?: 'F' | 'S'; zoom?: number }[];
}

/** Everything the per-kind params builders share for one compile call. */
export interface PreparedNodeParams {
  context: NodeParamsContext;
  edit: Edit;
  preset: CompletePreset;
  rate: Rate;
  editDir: string;
  compiledSegments: CompiledSegment[];
  sourcePathsById: ReadonlyMap<string, string>;
  cut: CompletePreset['cut'];
  transcribe: CompletePreset['transcribe'];
  sound: CompletePreset['sound'];
  matte: CompletePreset['matte'];
  captions: CompletePreset['captions'];
  graphics: CompletePreset['graphics'];
  review: CompletePreset['review'];
  grade: CompletePreset['grade'];
  camera: CompletePreset['camera'];
  format: CompletePreset['format'];
  render: CompletePreset['render'];
  master: CompletePreset['sound']['master'];
  bed: CompletePreset['sound']['bed'];
  firstSourceId: string;
  firstSourcePath: string;
  totalTimelineFrames: number;
  timelineSeconds: number;
  workspaceBlocksDir: string | undefined;
  sfxLibraryDir: string;
  timelineSegmentSpans: { id: string; startFrame: number; endFrame: number }[];
  segmentParams: PreparedSegmentParams[];
  rateParam: { num: number; den: number };
}

/**
 * Computes the shared values every node params builder reads once per
 * compile call: preset sections, the frame conversions and the segment
 * params blueprint.
 *
 * @param context - Everything a params builder reads for this node.
 * @returns The prepared params context.
 */
export function prepareNodeParams(context: NodeParamsContext): PreparedNodeParams {
  const { edit, preset, rate, editDir, compiledSegments, sourcePathsById } = context;
  const {
    cut,
    transcribe,
    sound,
    matte,
    captions,
    graphics,
    review,
    grade,
    camera,
    format,
    render,
  } = preset;
  const master = sound.master;
  const bed = sound.bed;
  const firstSourceId = edit.sources[0]?.id ?? '';
  const firstSourcePath = edit.sources[0]?.path ?? '';
  const totalTimelineFrames = compiledTimelineFrames(compiledSegments);
  const timelineSeconds = frameToSeconds(toFrame(totalTimelineFrames), rate);
  const workspaceBlocksDir =
    context.workspaceDir === undefined || context.workspaceBlocksPath === undefined
      ? undefined
      : join(context.workspaceDir, context.workspaceBlocksPath);
  const sfxLibraryDir =
    context.workspaceDir === undefined ? 'sound/sfx' : join(context.workspaceDir, 'sound', 'sfx');
  const timelineSegmentSpans: { id: string; startFrame: number; endFrame: number }[] = [];
  let spanCursor = 0;
  for (const segment of compiledSegments) {
    const span =
      segment.endFrame - segment.startFrame - segment.skipBeforeFrames - segment.skipAfterFrames;
    const frames = Math.max(1, span);
    timelineSegmentSpans.push({
      id: segment.id,
      startFrame: spanCursor,
      endFrame: spanCursor + frames,
    });
    spanCursor += frames;
  }

  const segmentParams = compiledSegments.map((segment) => ({
    id: segment.id,
    source: segment.source,
    // Resolved per-segment source file (task P3.08 review, finding
    // 4): cut-plan measures each segment's own file instead of
    // falling back to one video input for every source.
    sourcePath: sourcePathsById.get(segment.source) ?? '',
    startFrame: segment.startFrame,
    endFrame: segment.endFrame,
    skipBeforeFrames: segment.skipBeforeFrames,
    skipAfterFrames: segment.skipAfterFrames,
    ...(segment.setup === undefined ? {} : { setup: segment.setup }),
    ...(segment.atempo === undefined ? {} : { atempo: segment.atempo }),
    ...(segment.expectFrames === undefined ? {} : { expectFrames: segment.expectFrames }),
    shots: segment.shots.map((shot) => ({
      startFrame: shot.startFrame,
      ...(shot.layout === undefined ? {} : { layout: shot.layout }),
      ...(shot.zoom === undefined ? {} : { zoom: shot.zoom }),
    })),
  }));
  const rateParam = { num: rate.num, den: rate.den };
  return {
    context,
    edit,
    preset,
    rate,
    editDir,
    compiledSegments,
    sourcePathsById,
    cut,
    transcribe,
    sound,
    matte,
    captions,
    graphics,
    review,
    grade,
    camera,
    format,
    render,
    master,
    bed,
    firstSourceId,
    firstSourcePath,
    totalTimelineFrames,
    timelineSeconds,
    workspaceBlocksDir,
    sfxLibraryDir,
    timelineSegmentSpans,
    segmentParams,
    rateParam,
  };
}
