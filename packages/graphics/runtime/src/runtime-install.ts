import {
  assertFiniteNumber,
  assertPositiveNumber,
  invalidArgumentError,
} from './runtime-errors.js';
import {
  atMarkerInContext,
  cameraAtFrame,
  createCutwrightContext,
  wordFrameInContext,
} from './runtime-context.js';
import type { WordFrameOptions } from './runtime-context.js';
import {
  EASINGS,
  clamp,
  cubicBezier,
  easeInCubic,
  easeInOutCubic,
  easeOutCubic,
  easeOutQuart,
  lerp,
} from './runtime-easing.js';
import { interpolate } from './runtime-interpolate.js';
import { all, delay, loop, random, sequence } from './runtime-motion.js';
import { SPRING_PRESETS, spring } from './runtime-spring.js';
import type {
  CutwrightCameraFrame,
  CutwrightContext,
  CutwrightContextInit,
} from './runtime-types.js';

/**
 * The global fields this runtime installs, narrowed for assignment
 * without a DOM lib (this package compiles with the ES2023 lib only).
 */
/**
 * The HyperFrames seek event this runtime bridges: pinned
 * HyperFrames dispatches `hf-seek` on the window with
 * `detail.time` in seconds whenever its player seeks (see
 * {@link seekTimeToFrame}).
 */
interface HyperFramesSeekEvent {
  /** Event detail carrying the seek time in seconds, when well-formed. */
  detail?: { time?: unknown };
}

interface InstalledGlobalScope {
  /** Installed Cutwright context, read by compositions as `window.__CUTWRIGHT__`. */
  __CUTWRIGHT__?: CutwrightContext;
  /** Installed frame seek, callable as `window.seek(frame)`. */
  seek?: (frame: number) => void;
  /** Helpers bound to the installed context, as `window.__CUTWRIGHT_RUNTIME__`. */
  __CUTWRIGHT_RUNTIME__?: CutwrightRuntimeHelpers;
  /** Event registration the HyperFrames bridge subscribes with, when available. */
  addEventListener?: (type: string, listener: (event: HyperFramesSeekEvent) => void) => void;
}

/**
 * One frame draw callback, invoked by `seek` in registration order
 * with the frame and the installed context.
 */
export type FrameCallback = (frame: number, context: CutwrightContext) => void;

/**
 * The helper surface {@link installCutwrightRuntime} publishes as
 * `window.__CUTWRIGHT_RUNTIME__`: the installed context and seek plus
 * every pure helper, with the context-bound lookups (`wordFrame`,
 * `atMarker`, `cameraAtFrame`) pre-bound to the installed context.
 * This is the access contract block scripts use (task P5.04): a
 * plain composition script calls
 * `window.__CUTWRIGHT_RUNTIME__.spring({...})` or
 * `window.__CUTWRIGHT_RUNTIME__.random(seed)()` with no module import,
 * because a copied-in ES module's exports are not globals in a page.
 */
export interface CutwrightRuntimeHelpers {
  /** The installed context these helpers are bound to. */
  context: CutwrightContext;
  /** Seeks the runtime to a whole frame, then draws every callback. */
  seek: (frame: number) => void;
  /** Seeks by seconds (the HyperFrames time base), rounding to a frame. */
  seekToSeconds: (timeSeconds: number) => void;
  /** Registers a draw callback for seeks after this call. */
  onFrame: (callback: FrameCallback) => () => void;
  /** Task-form word lookup in the installed context. */
  wordFrame: (segmentId: string, text: string, options?: WordFrameOptions) => number;
  /** Task-form marker lookup in the installed context. */
  atMarker: (name: string) => number;
  /** Camera lookup in the installed context, clamped like the engine. */
  cameraAtFrame: (frame: number) => CutwrightCameraFrame;
  /** Keyframed range mapping; see {@link interpolate}. */
  interpolate: typeof interpolate;
  /** Physics spring with named presets; see {@link spring}. */
  spring: typeof spring;
  /** Cubic-bezier easing factory; see {@link cubicBezier}. */
  cubicBezier: typeof cubicBezier;
  /** CSS named easing presets; see {@link EASINGS}. */
  EASINGS: typeof EASINGS;
  /** Named spring physics presets; see {@link SPRING_PRESETS}. */
  SPRING_PRESETS: typeof SPRING_PRESETS;
  /** Series-engine polynomial easings; see {@link easeOutCubic}. */
  easeOutCubic: typeof easeOutCubic;
  /** Series-engine polynomial easings; see {@link easeInCubic}. */
  easeInCubic: typeof easeInCubic;
  /** Series-engine polynomial easings; see {@link easeInOutCubic}. */
  easeInOutCubic: typeof easeInOutCubic;
  /** Series-engine polynomial easings; see {@link easeOutQuart}. */
  easeOutQuart: typeof easeOutQuart;
  /** Clamp helper; see {@link clamp}. */
  clamp: typeof clamp;
  /** Linear interpolation helper; see {@link lerp}. */
  lerp: typeof lerp;
  /** Shifts a frame function later; see {@link delay}. */
  delay: typeof delay;
  /** Runs frame functions together; see {@link all}. */
  all: typeof all;
  /** Plays frame functions back to back; see {@link sequence}. */
  sequence: typeof sequence;
  /** Repeats a frame function on a period; see {@link loop}. */
  loop: typeof loop;
  /** Seeded random stream factory returning a stream function. */
  random: typeof random;
  /** Context factory; see {@link createCutwrightContext}. */
  createCutwrightContext: typeof createCutwrightContext;
  /** Replaces the installed runtime; see {@link installCutwrightRuntime}. */
  installCutwrightRuntime: typeof installCutwrightRuntime;
}

/**
 * The handle {@link installCutwrightRuntime} returns: the live
 * context, the frame seek, frame-callback registration, and the
 * published helper surface (`runtime`, the same object installed as
 * `window.__CUTWRIGHT_RUNTIME__`).
 */
export interface CutwrightRuntimeHandle {
  /** The installed context; its `frame` field follows `seek`. */
  context: CutwrightContext;
  /** Seeks the runtime to a whole frame, then draws every callback. */
  seek: (frame: number) => void;
  /**
   * Seeks by a time in seconds (the HyperFrames `hf-seek` time base),
   * converting to the nearest whole frame at the configured rate.
   *
   * @param timeSeconds - Seek time in seconds; must be finite and at least 0.
   */
  seekToSeconds: (timeSeconds: number) => void;
  /**
   * Registers a draw callback for seeks after this call.
   *
   * @param callback - Draw callback run on each seek.
   * @returns An unsubscribe function; later seeks skip the callback.
   */
  onFrame: (callback: FrameCallback) => () => void;
  /** The helper surface published as `window.__CUTWRIGHT_RUNTIME__`. */
  runtime: CutwrightRuntimeHelpers;
}

/**
 * Converts a seek time in seconds (the HyperFrames time base) to
 * the integer frame it falls in at one frame rate, rounding to the
 * nearest frame so a producer seeking to `frame / fps` seconds
 * lands back on exactly that frame.
 *
 * @param timeSeconds - Seek time in seconds.
 * @param fps - Frames per second of the timeline.
 * @returns The whole frame number at or after 0.
 * @throws {CutwrightRuntimeError} When the time or rate is invalid.
 */
export function seekTimeToFrame(timeSeconds: number, fps: number): number {
  assertFiniteNumber(timeSeconds, 'seek time');
  assertPositiveNumber(fps, 'fps');
  if (timeSeconds < 0) {
    throw invalidArgumentError(
      `seek time must be greater than or equal to 0 seconds; got ${String(timeSeconds)}.`,
    );
  }
  return Math.round(timeSeconds * fps);
}

/**
 * Installs the runtime on the global scope: creates the context,
 * publishes it as `window.__CUTWRIGHT__`, publishes `window.seek`
 * (the frame-based seek contract the series engine uses), bridges
 * HyperFrames seeks by listening for its `hf-seek` events and
 * converting `detail.time` (seconds) to a frame at the configured
 * rate (see {@link seekTimeToFrame}), publishes the helper surface
 * as `window.__CUTWRIGHT_RUNTIME__` (see {@link CutwrightRuntimeHelpers}),
 * and returns the handle for registering draw callbacks.
 * Installing twice replaces the previous context, seek, and helper
 * surface; the older install's `hf-seek` listener then goes silent
 * because it only answers while its own context is the installed
 * one. A layer page installs once. Callback errors propagate out
 * of `seek` after the frame has moved, so a broken draw never
 * fails silently; malformed `hf-seek` details are ignored instead,
 * because a throwing event listener would only corrupt the host
 * player's dispatch.
 *
 * @param init - Context data from the layer page generator.
 * @returns The installed runtime handle.
 * @throws {CutwrightRuntimeError} When the context data is invalid (see
 *   {@link createCutwrightContext}).
 */
export function installCutwrightRuntime(init: CutwrightContextInit = {}): CutwrightRuntimeHandle {
  const context = createCutwrightContext(init);
  const frameCallbacks: FrameCallback[] = [];
  const seek = (frame: number): void => {
    if (!Number.isInteger(frame) || frame < 0) {
      throw invalidArgumentError(
        `seek frame must be a whole frame number greater than or equal to 0; got ${String(frame)}.`,
      );
    }
    context.frame = frame;
    // Iterate a copy: a callback may unsubscribe itself mid-draw.
    for (const frameCallback of [...frameCallbacks]) {
      frameCallback(frame, context);
    }
  };
  const seekToSeconds = (timeSeconds: number): void => {
    seek(seekTimeToFrame(timeSeconds, context.fps));
  };
  const onFrame = (callback: FrameCallback): (() => void) => {
    frameCallbacks.push(callback);
    return (): void => {
      const callbackIndex = frameCallbacks.indexOf(callback);
      if (callbackIndex >= 0) {
        frameCallbacks.splice(callbackIndex, 1);
      }
    };
  };
  // The published helpers close over this install's context, so a
  // block script calling window.__CUTWRIGHT_RUNTIME__.wordFrame(...)
  // reads the same data the page installed, never a stale global.
  const runtime: CutwrightRuntimeHelpers = {
    context,
    seek,
    seekToSeconds,
    onFrame,
    wordFrame: (segmentId, text, options) => wordFrameInContext(context, segmentId, text, options),
    atMarker: (name) => atMarkerInContext(context, name),
    cameraAtFrame: (frame) => cameraAtFrame(context, frame),
    interpolate,
    spring,
    cubicBezier,
    EASINGS,
    SPRING_PRESETS,
    easeOutCubic,
    easeInCubic,
    easeInOutCubic,
    easeOutQuart,
    clamp,
    lerp,
    delay,
    all,
    sequence,
    loop,
    random,
    createCutwrightContext,
    installCutwrightRuntime,
  };
  const globalScope = globalThis as unknown as InstalledGlobalScope;
  globalScope.__CUTWRIGHT__ = context;
  globalScope.seek = seek;
  globalScope.__CUTWRIGHT_RUNTIME__ = runtime;
  // The HyperFrames bridge: pinned HyperFrames seeks registered
  // timelines in seconds and dispatches `hf-seek` with detail.time
  // in seconds, never the frame-based window.seek above, so the
  // listener converts each event through seekToSeconds. It only
  // answers while this install is the installed context, which
  // silences listeners left behind by a replaced install.
  const onHyperFramesSeek = (event: HyperFramesSeekEvent): void => {
    if (globalScope.__CUTWRIGHT__ !== context) {
      return;
    }
    const timeSeconds = event.detail?.time;
    if (typeof timeSeconds !== 'number' || !Number.isFinite(timeSeconds) || timeSeconds < 0) {
      return;
    }
    seekToSeconds(timeSeconds);
  };
  globalScope.addEventListener?.('hf-seek', onHyperFramesSeek);
  return { context, seek, seekToSeconds, onFrame, runtime };
}
