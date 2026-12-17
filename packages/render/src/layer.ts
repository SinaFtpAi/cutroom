/**
 * Layer render (task P5.09): one generated layer composition is
 * checked with `hyperframes check`, then rendered headless on
 * the CPU by the pinned HyperFrames CLI with `--strict` always
 * on and telemetry off (constitution C15), across the worker
 * count `hyperframes/api` sizes for the frame count. Output is
 * a transparent layer movie (ProRes 4444, WebM alpha, or a PNG
 * sequence inside the spool). The `front` layer may render only
 * its unique caption keyframes (see `keyframes.ts`) and hold
 * them. Per-layer HyperFrames caches are cleaned afterwards
 * (see `cleanup.ts`). The process runner is an injection seam:
 * tests fake it, production spawns the pinned CLI capped.
 *
 * D-49 split: shared types and schemas live in `layer-types.ts`,
 * constants and error helpers in `layer-support.ts`, the process
 * runner and `@hf-` parsing in `layer-runner.ts`, CLI arguments and
 * still capture in `layer-args.ts`, and the render flow in
 * `layer-render.ts`. This file re-exports the public surface
 * unchanged.
 */

export { HfDiagnosticLineSchema, HfResultLineSchema } from './layer-types.js';
export type {
  HfDiagnosticLine,
  HfLines,
  HfResultLine,
  HyperframesRunOutcome,
  HyperframesRunner,
  LayerRenderFormat,
  LayerRenderRequest,
  LayerRenderResult,
} from './layer-types.js';
export {
  createSystemHyperframesRunner,
  hyperframesBinPath,
  hyperframesChildEnv,
  parseHfLines,
} from './layer-runner.js';
export type {
  BuildFrontEncodeArgsOptions,
  BuildFrontSnapshotArgsOptions,
  BuildLayerRenderArgsOptions,
  FrameRangePlan,
  SnapshotProjectRequest,
} from './layer-args.js';
export {
  buildFrontEncodeArgs,
  buildFrontSnapshotArgs,
  buildLayerCheckArgs,
  buildLayerRenderArgs,
  planFrameRanges,
  resolveLayerWorkers,
  snapshotProjectStills,
} from './layer-args.js';
export { renderLayer } from './layer-render.js';
