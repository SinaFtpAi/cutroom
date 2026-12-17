/**
 * Cutwright block runtime and motion vocabulary (task P5.02): the single
 * ES module a layer page copies in beside its block compositions
 * (task P5.04). It installs `window.__CUTWRIGHT__` plus a frame-based
 * `window.seek(frame)` (the series engine contract: seek draws one
 * reel frame from the frame number alone), and exports the pure
 * helpers block scripts call: `interpolate`, `spring` with named
 * presets, cubic-bezier easings, `sequence`/`all`/`delay`/`loop`,
 * `wordFrame`, `atMarker`, and a seeded `random`.
 *
 * Determinism (constitution C3): every helper is a pure function of
 * the frame number and its explicit inputs. Nothing here reads the
 * wall clock or an unseeded random source, and importing this module
 * installs nothing: a layer page calls {@link installCutwrightRuntime}
 * deliberately with its generated data, then registers frame
 * callbacks. `blocks lint` rejects compositions that use those APIs.
 *
 * Build: this file is the whole bundle (it has no imports), so the
 * build is one `tsc` pass with no bundler dependency:
 * `pnpm --filter @cutwright/graphics run build:runtime` emits
 * `runtime/dist/index.js`, which the generator copies into each
 * layer page. The file stays in one piece for that reason: splitting
 * it across modules would need a bundler the task does not name,
 * and the parts share only this file (the same documented size
 * reason as the manifest module in P5.01).
 *
 * Errors are {@link CutwrightRuntimeError} values carrying a registered
 * finding code (`CR-E6103` for an invalid argument, `CR-E6104` for a
 * failed lookup) plus a finding-shaped record, so a host can render
 * them like any Cutwright finding. The bundle cannot import the
 * Node-side `@cutwright/core` error type (it pulls in zod, which breaks
 * the single-file browser build), so this module carries its own
 * coded type with the same `finding` shape instead of importing one.
 * Messages still follow the house style: what is wrong, the exact
 * fix, and the offending value.
 *
 * Helper access contract for block scripts (task P5.04): importing
 * installs nothing. A layer page calls {@link installCutwrightRuntime},
 * which publishes the context as `window.__CUTWRIGHT__`, the seek as
 * `window.seek`, and every helper bound to that context as
 * `window.__CUTWRIGHT_RUNTIME__` (for example
 * `window.__CUTWRIGHT_RUNTIME__.random(seed)()`), so plain composition
 * scripts need no module import. The task's `wordFrame(segmentId,
 * text)` and `atMarker(name)` signatures read the installed context;
 * the explicit-context forms stay available as {@link wordFrameInContext}
 * and {@link atMarkerInContext} (and as overloads) for tests and hosts
 * that hold more than one context.
 *
 * D-49 split: coded errors and assertions live in `runtime-errors.ts`,
 * data types in `runtime-types.ts`, the installed context and lookups
 * in `runtime-context.ts`, easings in `runtime-easing.ts`,
 * interpolation in `runtime-interpolate.ts`, springs in
 * `runtime-spring.ts`, timing and random helpers in `runtime-motion.ts`,
 * and the installer in `runtime-install.ts`. `scripts/build-runtime.mjs`
 * flattens these modules into the single import-free
 * `runtime/dist/index.js` bundle the layer page copies.
 */

export type { CutwrightRuntimeFinding } from './runtime-errors.js';
export {
  CutwrightRuntimeError,
  RUNTIME_INVALID_ARGUMENT_CODE,
  RUNTIME_LOOKUP_FAILED_CODE,
} from './runtime-errors.js';
export type {
  CutwrightCameraFrame,
  CutwrightContext,
  CutwrightContextInit,
  CutwrightMarker,
  CutwrightSegment,
  CutwrightWord,
} from './runtime-types.js';
export type { WordFrameOptions } from './runtime-context.js';
export {
  atMarker,
  atMarkerInContext,
  cameraAtFrame,
  createCutwrightContext,
  wordFrame,
  wordFrameInContext,
} from './runtime-context.js';
export type { EasingFunction, EasingPresetName } from './runtime-easing.js';
export {
  EASINGS,
  clamp,
  cubicBezier,
  easeInCubic,
  easeInOutCubic,
  easeOutCubic,
  easeOutQuart,
  lerp,
} from './runtime-easing.js';
export type { InterpolateOptions } from './runtime-interpolate.js';
export { interpolate } from './runtime-interpolate.js';
export type { SpringOptions, SpringPreset, SpringPresetName } from './runtime-spring.js';
export { SPRING_PRESETS, spring } from './runtime-spring.js';
export type { FrameFunction, RandomSeed, SequenceStep } from './runtime-motion.js';
export { all, delay, loop, random, sequence } from './runtime-motion.js';
export type {
  CutwrightRuntimeHandle,
  CutwrightRuntimeHelpers,
  FrameCallback,
} from './runtime-install.js';
export { installCutwrightRuntime, seekTimeToFrame } from './runtime-install.js';
