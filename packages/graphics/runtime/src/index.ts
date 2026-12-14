/**
 * Cutroom block runtime and motion vocabulary (task P5.02): the single
 * ES module a layer page copies in beside its block compositions
 * (task P5.04). It installs `window.__CUTROOM__` plus a frame-based
 * `window.seek(frame)` (the series engine contract: seek draws one
 * reel frame from the frame number alone), and exports the pure
 * helpers block scripts call: `interpolate`, `spring` with named
 * presets, cubic-bezier easings, `sequence`/`all`/`delay`/`loop`,
 * `wordFrame`, `atMarker`, and a seeded `random`.
 *
 * Determinism (constitution C3): every helper is a pure function of
 * the frame number and its explicit inputs. Nothing here reads the
 * wall clock or an unseeded random source, and importing this module
 * installs nothing: a layer page calls {@link installCutroomRuntime}
 * deliberately with its generated data, then registers frame
 * callbacks. `blocks lint` rejects compositions that use those APIs.
 *
 * Build: this file is the whole bundle (it has no imports), so the
 * build is one `tsc` pass with no bundler dependency:
 * `pnpm --filter @cutroom/graphics run build:runtime` emits
 * `runtime/dist/index.js`, which the generator copies into each
 * layer page. The file stays in one piece for that reason: splitting
 * it across modules would need a bundler the task does not name,
 * and the parts share only this file (the same documented size
 * reason as the manifest module in P5.01).
 *
 * Errors are {@link CutroomRuntimeError} values carrying a registered
 * finding code (`CR-E6103` for an invalid argument, `CR-E6104` for a
 * failed lookup) plus a finding-shaped record, so a host can render
 * them like any Cutroom finding. The bundle cannot import the
 * Node-side `@cutroom/core` error type (it pulls in zod, which breaks
 * the single-file browser build), so this module carries its own
 * coded type with the same `finding` shape instead of importing one.
 * Messages still follow the house style: what is wrong, the exact
 * fix, and the offending value.
 *
 * Helper access contract for block scripts (task P5.04): importing
 * installs nothing. A layer page calls {@link installCutroomRuntime},
 * which publishes the context as `window.__CUTROOM__`, the seek as
 * `window.seek`, and every helper bound to that context as
 * `window.__CUTROOM_RUNTIME__` (for example
 * `window.__CUTROOM_RUNTIME__.random(seed)()`), so plain composition
 * scripts need no module import. The task's `wordFrame(segmentId,
 * text)` and `atMarker(name)` signatures read the installed context;
 * the explicit-context forms stay available as {@link wordFrameInContext}
 * and {@link atMarkerInContext} (and as overloads) for tests and hosts
 * that hold more than one context.
 */

/** Default frame rate when a page provides none (the series engine's 30). */
const DEFAULT_FPS = 30;
/** Default frame width for a reel (1080 px phone portrait). */
const DEFAULT_WIDTH = 1080;
/** Default frame height for a reel (1920 px phone portrait). */
const DEFAULT_HEIGHT = 1920;
/**
 * Spring settle tolerance for position, as a fraction of the travel:
 * 0.1%, five times stricter than the task's 0.5% target check, so a
 * spring stretched to `durationInFrames` sits inside the target long
 * before its exact end frame returns the target value.
 */
const SPRING_SETTLE_POSITION_TOLERANCE = 0.001;
/** Spring settle tolerance for velocity, in travels per second. */
const SPRING_SETTLE_VELOCITY_TOLERANCE = 0.001;
/**
 * Longest spring simulation, in seconds of frames. A spring with
 * zero damping never settles; the cap keeps such a call bounded
 * instead of looping forever (callers get a finite, if still
 * swinging, value).
 */
const SPRING_MAX_SIMULATION_SECONDS = 30;
/** Solver tolerance for the cubic-bezier x-curve inversion. */
const BEZIER_SOLVER_TOLERANCE = 1e-6;

/**
 * Finding code for a runtime helper called with an invalid argument:
 * registered in `@cutroom/core` as `CR-E6103` (task P5.02 review
 * finding 2). The literal lives here too because the single-file
 * browser bundle cannot import the core registry.
 */
export const RUNTIME_INVALID_ARGUMENT_CODE = 'CR-E6103' as const;

/**
 * Finding code for a runtime lookup that found nothing (a word, a
 * marker, a camera frame, or no installed context at all): registered
 * in `@cutroom/core` as `CR-E6104` (task P5.02 review finding 2).
 */
export const RUNTIME_LOOKUP_FAILED_CODE = 'CR-E6104' as const;

/**
 * The finding-shaped record a {@link CutroomRuntimeError} carries. It
 * mirrors the core `Finding` shape (code, severity, message, hint,
 * docs page) so a Node host can render a browser runtime failure
 * without importing browser code into the finding pipeline.
 */
export interface CutroomRuntimeFinding {
  /** Registered finding code, such as `CR-E6103`. */
  code: string;
  /** Always `error`: a thrown runtime failure stops the draw. */
  severity: 'error';
  /** What is wrong, with the offending value. */
  message: string;
  /** The exact fix. */
  hint: string;
  /** Generated docs page for the code. */
  docs: string;
}

/**
 * The one error type this browser bundle throws. It extends
 * `TypeError` so plain-JavaScript callers that probe argument types
 * keep working, and it carries its registered finding code and
 * finding-shaped record for hosts that render findings. It exists
 * here, rather than importing `CutroomError` from `@cutroom/core`,
 * because the bundle must run alone in a layer page with no imports.
 */
export class CutroomRuntimeError extends TypeError {
  /** Registered finding code for this failure. */
  readonly code: string;
  /** Finding-shaped record for this failure. */
  readonly finding: CutroomRuntimeFinding;

  /**
   * Builds one coded runtime failure.
   *
   * @param code - Registered finding code, such as `CR-E6103`.
   * @param message - What is wrong, with the offending value.
   * @param hint - The exact fix.
   */
  constructor(code: string, message: string, hint: string) {
    super(message);
    this.name = 'CutroomRuntimeError';
    this.code = code;
    this.finding = {
      code,
      severity: 'error',
      message,
      hint,
      docs: `docs/findings/${code}.md`,
    };
  }
}

/** Default hint for {@link RUNTIME_INVALID_ARGUMENT_CODE} failures. */
const INVALID_ARGUMENT_HINT =
  'Fix the argument named in the message to a finite, in-range value, then call the helper again.';
/** Default hint for {@link RUNTIME_LOOKUP_FAILED_CODE} failures. */
const LOOKUP_FAILED_HINT =
  'Check the data installed with installCutroomRuntime (words, markers, camera) and fix the segment id, marker name, or frame named in the message.';

/**
 * Builds an invalid-argument runtime error (`CR-E6103`).
 *
 * @param message - What is wrong, with the offending value.
 * @param hint - The exact fix; defaults to the generic argument hint.
 * @returns The coded error to throw.
 */
function invalidArgumentError(
  message: string,
  hint: string = INVALID_ARGUMENT_HINT,
): CutroomRuntimeError {
  return new CutroomRuntimeError(RUNTIME_INVALID_ARGUMENT_CODE, message, hint);
}

/**
 * Builds a failed-lookup runtime error (`CR-E6104`).
 *
 * @param message - What was looked up and not found.
 * @param hint - The exact fix; defaults to the generic lookup hint.
 * @returns The coded error to throw.
 */
function lookupFailedError(
  message: string,
  hint: string = LOOKUP_FAILED_HINT,
): CutroomRuntimeError {
  return new CutroomRuntimeError(RUNTIME_LOOKUP_FAILED_CODE, message, hint);
}

/**
 * One spoken word on the reel timeline, in integer frames. The
 * generator (task P5.04) builds these from the alignment output;
 * `wordFrame` resolves cue anchors against them.
 */
export interface CutroomWord {
  /** Segment the word was spoken in, such as `L04`. */
  segmentId: string;
  /** Word text exactly as aligned (Persian text stays as written). */
  text: string;
  /** First frame of the word, inclusive. */
  startFrame: number;
  /** First frame after the word, exclusive. */
  endFrame: number;
}

/**
 * One kept segment of the reel timeline, in integer frames.
 */
export interface CutroomSegment {
  /** Segment id referenced by words and cues, such as `L04`. */
  id: string;
  /** First frame of the segment, inclusive. */
  startFrame: number;
  /** First frame after the segment, exclusive. */
  endFrame: number;
  /** Spoken line the segment belongs to, when the edit tracks lines. */
  lineId?: string;
}

/**
 * The camera state for one output frame, as the series engine
 * records it (source pixels visible through the crop window).
 */
export interface CutroomCameraFrame {
  /** Scale from source pixels to output pixels. */
  scale: number;
  /** Left edge of the visible source window, in source pixels. */
  x0: number;
  /** Top edge of the visible source window, in source pixels. */
  y0: number;
  /** Layout name for the frame (`F`, `S`, `P`, when the edit uses them). */
  layout?: string;
}

/**
 * One named time marker on the reel timeline, in integer frames.
 */
export interface CutroomMarker {
  /** Marker name cues anchor to, such as `punch`. */
  name: string;
  /** Frame the marker sits on. */
  frame: number;
}

/**
 * The `window.__CUTROOM__` context a layer page installs: the timing
 * data a composition needs to draw one frame from the frame number
 * alone. `seek` updates `frame`; every other field is fixed at
 * install. Cue variables are deliberately absent (task P5.14): they
 * reach a block only through HyperFrames' native mechanism (host
 * `data-variable-values`, `data-var-*` bindings, `var(--id)` reads,
 * read back with `getVariables()`), so any registry block works
 * unchanged and Cutroom's runtime helpers stay optional.
 */
export interface CutroomContext {
  /** Current frame, set by `seek`. Starts at frame 0. */
  frame: number;
  /** Frames per second of the timeline (a plain number at this edge). */
  fps: number;
  /** Output frame width in pixels. */
  width: number;
  /** Output frame height in pixels. */
  height: number;
  /** Aligned words on the reel timeline. */
  words: readonly CutroomWord[];
  /** Kept segments of the reel timeline. */
  segments: readonly CutroomSegment[];
  /** Per-frame camera states, one entry per output frame. */
  camera: readonly CutroomCameraFrame[];
  /** Named colours from the creator preset, such as `brand`. */
  palette: Readonly<Record<string, string>>;
  /** Named time markers cues can anchor to. */
  markers: readonly CutroomMarker[];
}

/**
 * Caller-provided context data for {@link createCutroomContext} and
 * {@link installCutroomRuntime}: every field is optional and falls
 * back to the reel defaults, so a page that only needs timing can
 * install an almost-empty context.
 */
export interface CutroomContextInit {
  /** Starting frame; defaults to 0. Must be a whole frame in range. */
  frame?: number;
  /** Frames per second; defaults to 30. Must be positive and finite. */
  fps?: number;
  /** Output width in pixels; defaults to 1080. Must be positive. */
  width?: number;
  /** Output height in pixels; defaults to 1920. Must be positive. */
  height?: number;
  /** Aligned words; defaults to none. */
  words?: readonly CutroomWord[];
  /** Kept segments; defaults to none. */
  segments?: readonly CutroomSegment[];
  /** Per-frame camera states; defaults to none. */
  camera?: readonly CutroomCameraFrame[];
  /** Preset colours; defaults to an empty record. */
  palette?: Readonly<Record<string, string>>;
  /** Named markers; defaults to none. */
  markers?: readonly CutroomMarker[];
}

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
  /** Installed Cutroom context, read by compositions as `window.__CUTROOM__`. */
  __CUTROOM__?: CutroomContext;
  /** Installed frame seek, callable as `window.seek(frame)`. */
  seek?: (frame: number) => void;
  /** Helpers bound to the installed context, as `window.__CUTROOM_RUNTIME__`. */
  __CUTROOM_RUNTIME__?: CutroomRuntimeHelpers;
  /** Event registration the HyperFrames bridge subscribes with, when available. */
  addEventListener?: (type: string, listener: (event: HyperFramesSeekEvent) => void) => void;
}

/**
 * Asserts one numeric input is a finite number.
 *
 * @param value - Value to check.
 * @param label - Argument name for the message, such as `fps`.
 * @throws {CutroomRuntimeError} When the value is not a finite number.
 */
function assertFiniteNumber(value: number, label: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalidArgumentError(`${label} must be a finite number; got ${String(value)}.`);
  }
}

/**
 * Asserts one numeric input is a positive finite number.
 *
 * @param value - Value to check.
 * @param label - Argument name for the message, such as `width`.
 * @throws {CutroomRuntimeError} When the value is not finite or not above zero.
 */
function assertPositiveNumber(value: number, label: string): void {
  assertFiniteNumber(value, label);
  if (value <= 0) {
    throw invalidArgumentError(`${label} must be greater than 0; got ${String(value)}.`);
  }
}

/**
 * Builds the installed Cutroom context from caller data, copying
 * every collection so later mutation of the caller's arrays or
 * records cannot change what a frame draws (a render must be a pure
 * function of the installed data). Missing fields take the reel
 * defaults: 30 fps, 1080 by 1920, frame 0, empty data.
 *
 * @param init - Context data from the layer page generator.
 * @returns The context to install as `window.__CUTROOM__`.
 * @throws {CutroomRuntimeError} When fps, width, or height is not positive and
 *   finite, or frame is not a whole frame at or after 0.
 */
export function createCutroomContext(init: CutroomContextInit = {}): CutroomContext {
  const fps = init.fps ?? DEFAULT_FPS;
  const width = init.width ?? DEFAULT_WIDTH;
  const height = init.height ?? DEFAULT_HEIGHT;
  const frame = init.frame ?? 0;
  assertPositiveNumber(fps, 'fps');
  assertPositiveNumber(width, 'width');
  assertPositiveNumber(height, 'height');
  if (!Number.isInteger(frame) || frame < 0) {
    throw invalidArgumentError(
      `frame must be a whole frame number greater than or equal to 0; got ${String(frame)}.`,
    );
  }
  return {
    frame,
    fps,
    width,
    height,
    words: [...(init.words ?? [])],
    segments: [...(init.segments ?? [])],
    camera: [...(init.camera ?? [])],
    palette: { ...(init.palette ?? {}) },
    markers: [...(init.markers ?? [])],
  };
}

/**
 * Returns the context {@link installCutroomRuntime} installed on the
 * global scope, for the task-signature forms of `wordFrame` and
 * `atMarker` that read it implicitly.
 *
 * @returns The installed `window.__CUTROOM__` context.
 * @throws {CutroomRuntimeError} `CR-E6104` when nothing is installed:
 *   the caller must install the runtime (or use the explicit-context
 *   helpers) before looking words or markers up.
 */
function requireInstalledContext(): CutroomContext {
  const installedContext = (globalThis as unknown as InstalledGlobalScope).__CUTROOM__;
  if (installedContext === undefined) {
    throw lookupFailedError(
      'No Cutroom context is installed; call installCutroomRuntime(data) first, or use wordFrameInContext / atMarkerInContext with an explicit context.',
      'Install the runtime once per layer page with installCutroomRuntime(data), or pass a context to wordFrameInContext / atMarkerInContext.',
    );
  }
  return installedContext;
}

/**
 * Finds the nth occurrence of one word inside one segment of an
 * explicit context and returns its frame: the start frame by
 * default, or the end frame when `end` is set. Matching is exact
 * text equality against the aligned words (no normalisation here,
 * because the generator owns the word text and a silent rewrite
 * would anchor cues to the wrong word). This explicit-context form
 * is what {@link wordFrame} delegates to, and what tests and hosts
 * holding more than one context call directly.
 *
 * @param context - Cutroom context holding the words.
 * @param segmentId - Segment the word belongs to, such as `L04`.
 * @param text - Word text exactly as aligned.
 * @param options - Occurrence index (from 0) and end-frame choice.
 * @returns The word's start frame, or its end frame with `end: true`.
 * @throws {CutroomRuntimeError} `CR-E6103` when occurrence is not a
 *   whole number at least 0; `CR-E6104` when the segment holds no
 *   such occurrence.
 */
export function wordFrameInContext(
  context: CutroomContext,
  segmentId: string,
  text: string,
  options?: WordFrameOptions,
): number {
  const occurrence = options?.occurrence ?? 0;
  if (!Number.isInteger(occurrence) || occurrence < 0) {
    throw invalidArgumentError(
      `occurrence must be a whole number greater than or equal to 0; got ${String(occurrence)}.`,
    );
  }
  const matches = context.words.filter(
    (word) => word.segmentId === segmentId && word.text === text,
  );
  const match = matches[occurrence];
  if (match === undefined) {
    throw lookupFailedError(
      `Word '${text}' occurrence ${String(occurrence)} was not found in segment '${segmentId}' (${String(matches.length)} matching word(s) there).`,
      `Check the segment id and word text against the words installed in the Cutroom context; segment '${segmentId}' holds ${String(matches.length)} matching word(s).`,
    );
  }
  return options?.end === true ? match.endFrame : match.startFrame;
}

/**
 * Finds a word frame in the installed context: the task signature
 * `wordFrame(segmentId, text)`, modelled on the series engine's
 * `W(seg, w)`, for block scripts running after install. The
 * explicit-context overload keeps the pre-review call shape working
 * for hosts and tests that hold a context directly.
 *
 * @param segmentId - Segment the word belongs to, in the installed context.
 * @param text - Word text exactly as aligned.
 * @param options - Occurrence index (from 0) and end-frame choice.
 * @returns The word's start frame, or its end frame with `end: true`.
 * @throws {CutroomRuntimeError} `CR-E6104` when no context is
 *   installed or the segment holds no such occurrence; `CR-E6103`
 *   when occurrence is invalid.
 */
export function wordFrame(segmentId: string, text: string, options?: WordFrameOptions): number;
/**
 * Finds a word frame in an explicit context (see
 * {@link wordFrameInContext}).
 *
 * @param context - Cutroom context holding the words.
 * @param segmentId - Segment the word belongs to, such as `L04`.
 * @param text - Word text exactly as aligned.
 * @param options - Occurrence index (from 0) and end-frame choice.
 * @returns The word's start frame, or its end frame with `end: true`.
 * @throws {CutroomRuntimeError} When occurrence is invalid or no
 *   such occurrence exists in the context.
 */
export function wordFrame(
  context: CutroomContext,
  segmentId: string,
  text: string,
  options?: WordFrameOptions,
): number;
export function wordFrame(
  contextOrSegmentId: CutroomContext | string,
  segmentIdOrText: string,
  textOrOptions?: string | WordFrameOptions,
  maybeOptions?: WordFrameOptions,
): number {
  // The overloads differ only in whether the first argument is the
  // context object or the segment id string, so one typeof check
  // selects the installed-context task form from the explicit form.
  if (typeof contextOrSegmentId === 'string') {
    return wordFrameInContext(
      requireInstalledContext(),
      contextOrSegmentId,
      segmentIdOrText,
      textOrOptions as WordFrameOptions | undefined,
    );
  }
  return wordFrameInContext(
    contextOrSegmentId,
    segmentIdOrText,
    textOrOptions as string,
    maybeOptions,
  );
}

/**
 * Options for {@link wordFrame}.
 */
export interface WordFrameOptions {
  /** Which matching word in the segment (from 0); defaults to the first. */
  occurrence?: number;
  /** Return the word end frame instead of its start frame. */
  end?: boolean;
}

/**
 * Returns the frame a named marker sits on in an explicit context.
 * Duplicate marker names resolve to the first recorded occurrence,
 * so a generator that emits one marker per name never depends on map
 * ordering. This explicit-context form is what {@link atMarker}
 * delegates to.
 *
 * @param context - Cutroom context holding the markers.
 * @param name - Marker name, such as `punch`.
 * @returns The marker frame.
 * @throws {CutroomRuntimeError} `CR-E6104` when no marker carries
 *   that name in the context.
 */
export function atMarkerInContext(context: CutroomContext, name: string): number {
  const marker = context.markers.find((candidate) => candidate.name === name);
  if (marker === undefined) {
    const knownNames = context.markers.map((candidate) => `'${candidate.name}'`).join(', ');
    throw lookupFailedError(
      `Marker '${name}' was not found in the Cutroom context (known markers: ${knownNames === '' ? 'none' : knownNames}).`,
      `Use one of the marker names installed in the Cutroom context: ${knownNames === '' ? 'none are installed' : knownNames}.`,
    );
  }
  return marker.frame;
}

/**
 * Returns the frame a named marker sits on in the installed
 * context: the task signature `atMarker(name)` for block scripts
 * running after install. The explicit-context overload keeps the
 * pre-review call shape working for hosts and tests.
 *
 * @param name - Marker name in the installed context, such as `punch`.
 * @returns The marker frame.
 * @throws {CutroomRuntimeError} `CR-E6104` when no context is
 *   installed or no marker carries that name.
 */
export function atMarker(name: string): number;
/**
 * Returns the frame a named marker sits on in an explicit context
 * (see {@link atMarkerInContext}).
 *
 * @param context - Cutroom context holding the markers.
 * @param name - Marker name, such as `punch`.
 * @returns The marker frame.
 * @throws {CutroomRuntimeError} `CR-E6104` when no marker carries
 *   that name in the context.
 */
export function atMarker(context: CutroomContext, name: string): number;
export function atMarker(contextOrName: CutroomContext | string, maybeName?: string): number {
  // Same selection rule as wordFrame: a string first argument is the
  // marker name in the installed context, an object is the context.
  if (typeof contextOrName === 'string') {
    return atMarkerInContext(requireInstalledContext(), contextOrName);
  }
  if (maybeName === undefined) {
    // Only a plain-JavaScript caller can reach this: the typed
    // overload always carries the name after the context.
    throw invalidArgumentError('atMarker with an explicit context needs a marker name string.');
  }
  return atMarkerInContext(contextOrName, maybeName);
}

/**
 * Returns the camera state for one frame, clamped to the recorded
 * range exactly like the series engine's `camAt`: frames before the
 * first entry use it, frames past the last reuse it, and fractional
 * frames floor to the frame they fall in.
 *
 * @param context - Installed Cutroom context holding the camera.
 * @param frame - Output frame to look up.
 * @returns The camera state for that frame.
 * @throws {CutroomRuntimeError} When frame is not a finite number.
 * @throws {CutroomRuntimeError} When the context recorded no camera frames.
 */
export function cameraAtFrame(context: CutroomContext, frame: number): CutroomCameraFrame {
  assertFiniteNumber(frame, 'frame');
  if (context.camera.length === 0) {
    throw lookupFailedError(
      'No camera frames are recorded in the Cutroom context; record one camera entry per output frame in the layer data.',
    );
  }
  const lastIndex = context.camera.length - 1;
  const clampedIndex = Math.min(lastIndex, Math.max(0, Math.floor(frame)));
  const cameraFrame = context.camera[clampedIndex];
  if (cameraFrame === undefined) {
    // Unreachable for a dense recorded array; guards sparse arrays a
    // page script could hand in by mistake.
    throw lookupFailedError(
      `Camera frame ${String(clampedIndex)} is missing from the recorded camera array.`,
    );
  }
  return cameraFrame;
}

/**
 * Clamps a value into a range. Defaults match the series engine
 * helper: the unit range, since most animation progress lives there.
 *
 * @param value - Value to clamp.
 * @param minimum - Lower bound; defaults to 0.
 * @param maximum - Upper bound; defaults to 1.
 * @returns The value held inside the range.
 */
export function clamp(value: number, minimum = 0, maximum = 1): number {
  return Math.min(maximum, Math.max(minimum, value));
}

/**
 * Linear interpolation between two values (the series engine helper).
 *
 * @param startValue - Value at progress 0.
 * @param endValue - Value at progress 1.
 * @param progress - Interpolation progress; may pass 0 or 1 to extrapolate.
 * @returns The interpolated value.
 */
export function lerp(startValue: number, endValue: number, progress: number): number {
  return startValue + (endValue - startValue) * progress;
}

/**
 * One easing function: maps segment-local progress (usually inside
 * the unit range, clamped by most easings) to eased progress. The
 * result may leave the unit range for overshoot curves.
 */
export type EasingFunction = (progress: number) => number;

/**
 * Cubic-bezier easing over the unit square, the CSS `cubic-bezier()`
 * curve with fixed endpoints (0, 0) and (1, 1): the returned
 * function inverts the x curve for a given progress and reads the y
 * curve there, using Newton steps with a bisection fallback.
 *
 * Size reason (quality section 1): the axis helpers and the solver
 * stay in this one factory because they share the curve's control
 * points; splitting them out would pass the same four numbers
 * through several calls for no clearer reading.
 *
 * @param x1 - First control point x; must lie between 0 and 1.
 * @param y1 - First control point y; may overshoot either end.
 * @param x2 - Second control point x; must lie between 0 and 1.
 * @param y2 - Second control point y; may overshoot either end.
 * @returns The easing function; inputs outside the unit range clamp
 *   to the endpoints.
 * @throws {CutroomRuntimeError} When an x control point leaves the unit range
 *   or any control point is not finite.
 */
export function cubicBezier(x1: number, y1: number, x2: number, y2: number): EasingFunction {
  for (const [label, controlPoint] of [
    ['x1', x1],
    ['y1', y1],
    ['x2', x2],
    ['y2', y2],
  ] as const) {
    assertFiniteNumber(controlPoint, `cubicBezier ${label}`);
  }
  if (x1 < 0 || x1 > 1 || x2 < 0 || x2 > 1) {
    throw invalidArgumentError(
      `cubicBezier x1 and x2 must lie between 0 and 1; got x1 ${String(x1)} and x2 ${String(x2)}.`,
    );
  }
  /**
   * One axis of the cubic bezier with endpoints fixed at 0 and 1.
   *
   * @param firstControl - First control point on this axis.
   * @param secondControl - Second control point on this axis.
   * @param parameter - Curve parameter, usually between 0 and 1.
   * @returns The axis value at the parameter.
   */
  const axisValue = (firstControl: number, secondControl: number, parameter: number): number => {
    const complement = 1 - parameter;
    return (
      3 * complement * complement * parameter * firstControl +
      3 * complement * parameter * parameter * secondControl +
      parameter * parameter * parameter
    );
  };
  /**
   * The derivative of one bezier axis at a curve parameter.
   *
   * @param firstControl - First control point on this axis.
   * @param secondControl - Second control point on this axis.
   * @param parameter - Curve parameter, usually between 0 and 1.
   * @returns The axis slope at the parameter.
   */
  const axisDerivative = (
    firstControl: number,
    secondControl: number,
    parameter: number,
  ): number => {
    const complement = 1 - parameter;
    return (
      3 * complement * complement * firstControl +
      6 * complement * parameter * (secondControl - firstControl) +
      3 * parameter * parameter * (1 - secondControl)
    );
  };
  return (progress: number): number => {
    assertFiniteNumber(progress, 'easing progress');
    if (progress <= 0) {
      return 0;
    }
    if (progress >= 1) {
      return 1;
    }
    // Newton steps from the progress itself converge for every curve
    // whose control x points stay in range; fall back to bisection
    // when a step leaves the unit interval or stalls.
    let parameter = progress;
    let converged = false;
    for (let iterationIndex = 0; iterationIndex < 8; iterationIndex += 1) {
      const curveError = axisValue(x1, x2, parameter) - progress;
      if (Math.abs(curveError) < BEZIER_SOLVER_TOLERANCE) {
        converged = true;
        break;
      }
      const slope = axisDerivative(x1, x2, parameter);
      if (Math.abs(slope) < BEZIER_SOLVER_TOLERANCE) {
        break;
      }
      parameter -= curveError / slope;
      if (parameter < 0 || parameter > 1) {
        break;
      }
    }
    if (!converged) {
      let lowerBound = 0;
      let upperBound = 1;
      parameter = progress;
      for (let iterationIndex = 0; iterationIndex < 40; iterationIndex += 1) {
        const curveError = axisValue(x1, x2, parameter) - progress;
        if (Math.abs(curveError) < BEZIER_SOLVER_TOLERANCE) {
          break;
        }
        if (curveError < 0) {
          lowerBound = parameter;
        } else {
          upperBound = parameter;
        }
        parameter = (lowerBound + upperBound) / 2;
      }
    }
    return axisValue(y1, y2, parameter);
  };
}

/**
 * The series engine polynomial easings, kept exact (the same curves
 * the hand-built reels used), each clamping its input to the unit
 * range. Blocks that want CSS curves use {@link EASINGS} instead.
 *
 * @param progress - Raw progress, clamped to the unit range.
 * @returns Eased progress.
 */
export function easeOutCubic(progress: number): number {
  return 1 - Math.pow(1 - clamp(progress), 3);
}

/**
 * Ease-in cubic: slow start, fast finish (the series engine curve).
 *
 * @param progress - Raw progress, clamped to the unit range.
 * @returns Eased progress.
 */
export function easeInCubic(progress: number): number {
  return Math.pow(clamp(progress), 3);
}

/**
 * Ease-in-out cubic: slow at both ends (the series engine curve).
 *
 * @param progress - Raw progress, clamped to the unit range.
 * @returns Eased progress.
 */
export function easeInOutCubic(progress: number): number {
  const clampedProgress = clamp(progress);
  return clampedProgress < 0.5
    ? 4 * clampedProgress * clampedProgress * clampedProgress
    : 1 - Math.pow(-2 * clampedProgress + 2, 3) / 2;
}

/**
 * Ease-out quart: a faster-settling ease-out than cubic (the series
 * engine curve).
 *
 * @param progress - Raw progress, clamped to the unit range.
 * @returns Eased progress.
 */
export function easeOutQuart(progress: number): number {
  return 1 - Math.pow(1 - clamp(progress), 4);
}

/**
 * Named cubic-bezier easing presets using the standard CSS keyword
 * curves, so a block can write `EASINGS.easeOut` the way CSS authors
 * write `ease-out`.
 */
export const EASINGS = {
  /** Identity within the unit range (CSS `linear`). */
  linear: (progress: number): number => clamp(progress),
  /** The CSS `ease` curve: cubic-bezier(0.25, 0.1, 0.25, 1). */
  ease: cubicBezier(0.25, 0.1, 0.25, 1),
  /** The CSS `ease-in` curve: cubic-bezier(0.42, 0, 1, 1). */
  easeIn: cubicBezier(0.42, 0, 1, 1),
  /** The CSS `ease-out` curve: cubic-bezier(0, 0, 0.58, 1). */
  easeOut: cubicBezier(0, 0, 0.58, 1),
  /** The CSS `ease-in-out` curve: cubic-bezier(0.42, 0, 0.58, 1). */
  easeInOut: cubicBezier(0.42, 0, 0.58, 1),
} as const;

/** Names of the {@link EASINGS} presets. */
export type EasingPresetName = keyof typeof EASINGS;

/**
 * Options for {@link interpolate}, the task's `{easing, clamp}` pair:
 * one easing for every segment, or one easing per segment.
 */
export interface InterpolateOptions {
  /** Easing for segment-local progress, or one easing per segment. */
  easing?: EasingFunction | readonly EasingFunction[];
  /**
   * Hold the end values outside the input range (the default), or
   * extend with the first and last segment slopes when false.
   */
  clamp?: boolean;
}

/**
 * Validates one interpolate range pair and returns plain copies.
 *
 * @param inputRange - Rising stop positions (usually frames).
 * @param outputRange - Stop values to map between.
 * @returns The validated ranges as plain arrays.
 * @throws {CutroomRuntimeError} When the ranges differ in length, hold fewer
 *   than two stops, contain non-finite numbers, or are not strictly
 *   increasing on the input side.
 */
function validatedInterpolateRanges(
  inputRange: readonly number[],
  outputRange: readonly number[],
): { inputStops: readonly number[]; outputStops: readonly number[] } {
  if (inputRange.length !== outputRange.length) {
    throw invalidArgumentError(
      `interpolate input and output ranges must have the same length; got ${String(inputRange.length)} inputs and ${String(outputRange.length)} outputs.`,
    );
  }
  if (inputRange.length < 2) {
    throw invalidArgumentError(
      `interpolate needs at least two stops; got ${String(inputRange.length)}.`,
    );
  }
  for (const stopValue of [...inputRange, ...outputRange]) {
    assertFiniteNumber(stopValue, 'interpolate stop');
  }
  for (let stopIndex = 1; stopIndex < inputRange.length; stopIndex += 1) {
    const previousStop = inputRange[stopIndex - 1] ?? Number.NaN;
    const currentStop = inputRange[stopIndex] ?? Number.NaN;
    if (currentStop <= previousStop) {
      throw invalidArgumentError(
        `interpolate input stops must be strictly increasing; stop ${String(stopIndex)} (${String(currentStop)}) does not rise past stop ${String(stopIndex - 1)} (${String(previousStop)}).`,
      );
    }
  }
  return { inputStops: inputRange, outputStops: outputRange };
}

/**
 * Maps a frame through a keyframed range, the runtime's version of
 * the researched `interpolate()` semantics: linear between stops,
 * clamped to the end values outside the input range unless `clamp`
 * is false (then the end slopes extend), with one easing applied to
 * each segment's local progress or one easing per segment. Frames
 * may be fractional for sub-frame smoothness; stop positions are
 * usually integer frames.
 *
 * Size reason (quality section 1): range validation, easing
 * resolution, clamping/extension, and segment lookup stay together
 * because they are one ordered pass over the same validated stops;
 * the ends cannot be checked before the ranges exist, and the
 * segment search needs the clamped frame.
 *
 * @param frame - Frame (or other x position) to map.
 * @param inputRange - Strictly increasing stop positions.
 * @param outputRange - Values at the stops, same length as the input.
 * @param options - Easing choice and clamp behaviour.
 * @returns The mapped value.
 * @throws {CutroomRuntimeError} When the ranges are malformed, the frame is
 *   not finite, or a per-segment easing array has the wrong length.
 */
export function interpolate(
  frame: number,
  inputRange: readonly number[],
  outputRange: readonly number[],
  options: InterpolateOptions = {},
): number {
  assertFiniteNumber(frame, 'frame');
  const { inputStops, outputStops } = validatedInterpolateRanges(inputRange, outputRange);
  const segmentCount = inputStops.length - 1;
  const easingOption = options.easing;
  let segmentEasings: readonly EasingFunction[] | undefined;
  let singleEasing: EasingFunction | undefined;
  // typeof narrows the function-or-array union where Array.isArray
  // cannot: a readonly easing array is not an `any[]` to the guard.
  if (typeof easingOption === 'function') {
    singleEasing = easingOption;
  } else if (Array.isArray(easingOption)) {
    if (easingOption.length !== segmentCount) {
      throw invalidArgumentError(
        `interpolate needs one easing per segment (${String(segmentCount)} segments); got ${String(easingOption.length)} easings.`,
      );
    }
    segmentEasings = easingOption;
  }
  const firstInputStop = inputStops[0] ?? 0;
  const firstOutputStop = outputStops[0] ?? 0;
  const lastInputStop = inputStops[segmentCount] ?? firstInputStop;
  const lastOutputStop = outputStops[segmentCount] ?? firstOutputStop;
  const shouldClamp = options.clamp ?? true;
  if (frame <= firstInputStop) {
    if (shouldClamp || frame === firstInputStop) {
      return firstOutputStop;
    }
    const firstSegmentSlope =
      ((outputStops[1] ?? firstOutputStop) - firstOutputStop) /
      ((inputStops[1] ?? firstInputStop) - firstInputStop);
    return firstOutputStop + firstSegmentSlope * (frame - firstInputStop);
  }
  if (frame >= lastInputStop) {
    if (shouldClamp || frame === lastInputStop) {
      return lastOutputStop;
    }
    const lastSegmentSlope =
      (lastOutputStop - (outputStops[segmentCount - 1] ?? lastOutputStop)) /
      (lastInputStop - (inputStops[segmentCount - 1] ?? lastInputStop));
    return lastOutputStop + lastSegmentSlope * (frame - lastInputStop);
  }
  let segmentIndex = 0;
  while (segmentIndex < segmentCount - 1) {
    const nextStop = inputStops[segmentIndex + 1] ?? lastInputStop;
    if (frame < nextStop) {
      break;
    }
    segmentIndex += 1;
  }
  const segmentStartInput = inputStops[segmentIndex] ?? firstInputStop;
  const segmentEndInput = inputStops[segmentIndex + 1] ?? lastInputStop;
  const segmentStartOutput = outputStops[segmentIndex] ?? firstOutputStop;
  const segmentEndOutput = outputStops[segmentIndex + 1] ?? lastOutputStop;
  const localProgress = (frame - segmentStartInput) / (segmentEndInput - segmentStartInput);
  const segmentEasing = segmentEasings?.[segmentIndex] ?? singleEasing;
  const easedProgress = segmentEasing === undefined ? localProgress : segmentEasing(localProgress);
  return segmentStartOutput + (segmentEndOutput - segmentStartOutput) * easedProgress;
}

/** Names of the {@link SPRING_PRESETS} spring physics presets. */
export type SpringPresetName = 'smooth' | 'snappy' | 'bouncy' | 'heavy';

/**
 * One spring's physics: how stiffly it pulls to its target, how
 * strongly it resists velocity, and the mass it moves. Values are
 * Cutroom's own tunings for talking-head graphics (the research
 * recommends shipping our own numbers, inspired by preset names).
 */
export interface SpringPreset {
  /** Spring pull constant; higher snaps faster. */
  stiffness: number;
  /** Velocity resistance; at least the critical value avoids overshoot. */
  damping: number;
  /** Moving mass; higher feels heavier and slower. */
  mass: number;
}

/**
 * Named spring presets: `smooth` settles with no overshoot for text
 * and cards, `snappy` lands fast with a hint of overshoot, `bouncy`
 * overshoots clearly for playful hits, and `heavy` moves a large
 * mass slowly for weighty reveals.
 */
export const SPRING_PRESETS: Record<SpringPresetName, SpringPreset> = {
  smooth: { stiffness: 120, damping: 22, mass: 1 },
  snappy: { stiffness: 220, damping: 18, mass: 1 },
  bouncy: { stiffness: 160, damping: 8, mass: 1 },
  heavy: { stiffness: 60, damping: 14, mass: 2.5 },
};

/**
 * Options for {@link spring}. Physics defaults come from the named
 * preset when one is given, else stiffness 100, damping 10, mass
 * 0.5; explicit physics always wins over a preset.
 */
export interface SpringOptions {
  /** Frame to sample; at or before 0 the spring sits at `from`. */
  frame: number;
  /** Frames per second, used as the physics step rate. */
  fps: number;
  /** Spring pull constant; overrides the preset. */
  stiffness?: number;
  /** Velocity resistance; overrides the preset. */
  damping?: number;
  /** Moving mass; overrides the preset. */
  mass?: number;
  /**
   * Stretch or compress the spring so it reaches its target exactly
   * at this whole frame count (the researched exact-duration
   * behaviour): the natural settle time is measured once, then the
   * frame axis is rescaled onto it.
   */
  durationInFrames?: number;
  /** Named physics preset to start from. */
  preset?: SpringPresetName;
  /** Value before the spring moves; defaults to 0. */
  from?: number;
  /** Value the spring travels to; defaults to 1. */
  to?: number;
}

/**
 * Resolves the effective spring physics from preset plus overrides,
 * validating every value at this public boundary.
 *
 * @param options - Caller spring options.
 * @returns The physics triple to simulate.
 * @throws {CutroomRuntimeError} When a physics value is invalid or the preset
 *   name names no known preset (possible from plain JavaScript).
 */
function resolveSpringPhysics(options: SpringOptions): SpringPreset {
  let preset: SpringPreset | undefined;
  if (options.preset !== undefined) {
    if (!Object.hasOwn(SPRING_PRESETS, options.preset)) {
      throw invalidArgumentError(
        `Unknown spring preset '${options.preset}'; use one of: ${Object.keys(SPRING_PRESETS).sort().join(', ')}.`,
      );
    }
    preset = SPRING_PRESETS[options.preset];
  }
  const physics: SpringPreset = {
    stiffness: options.stiffness ?? preset?.stiffness ?? 100,
    damping: options.damping ?? preset?.damping ?? 10,
    mass: options.mass ?? preset?.mass ?? 0.5,
  };
  assertPositiveNumber(physics.stiffness, 'stiffness');
  assertFiniteNumber(physics.damping, 'damping');
  if (physics.damping < 0) {
    throw invalidArgumentError(
      `damping must be greater than or equal to 0; got ${String(physics.damping)}.`,
    );
  }
  assertPositiveNumber(physics.mass, 'mass');
  return physics;
}

/**
 * The normalized spring (0 to 1, at rest at 0) evaluated in closed
 * form at one elapsed time in seconds. The physics is the damped
 * harmonic oscillator `mass*x'' + damping*x' + stiffness*(x-1) = 0`
 * with `x(0) = x'(0) = 0`, whose solution is analytic in all three
 * damping regimes, so the value is a pure O(1) function of the time:
 * no per-frame stepping (unstable at low frame rates, where one
 * Euler step per frame diverges for stiff presets), no stored
 * samples (a huge frame index stays O(1) in time and memory), and
 * the same value at every frame rate for the same elapsed seconds.
 *
 * @param physics - Spring physics triple.
 * @param seconds - Elapsed time; at or before 0 the spring sits at 0.
 * @returns The normalized position at that instant.
 */
function springNormalizedAtSeconds(physics: SpringPreset, seconds: number): number {
  if (seconds <= 0) {
    return 0;
  }
  const omega0 = Math.sqrt(physics.stiffness / physics.mass);
  const zeta = physics.damping / (2 * Math.sqrt(physics.stiffness * physics.mass));
  if (zeta < 1) {
    const alpha = zeta * omega0;
    const beta = omega0 * Math.sqrt(1 - zeta * zeta);
    return (
      1 -
      Math.exp(-alpha * seconds) *
        (Math.cos(beta * seconds) + (alpha / beta) * Math.sin(beta * seconds))
    );
  }
  if (zeta > 1) {
    const alpha = zeta * omega0;
    const discriminant = omega0 * Math.sqrt(zeta * zeta - 1);
    const slowRoot = -alpha + discriminant;
    const fastRoot = -alpha - discriminant;
    const slowCoefficient = fastRoot / (slowRoot - fastRoot);
    const fastCoefficient = -slowRoot / (slowRoot - fastRoot);
    return (
      1 +
      slowCoefficient * Math.exp(slowRoot * seconds) +
      fastCoefficient * Math.exp(fastRoot * seconds)
    );
  }
  return 1 - (1 + omega0 * seconds) * Math.exp(-omega0 * seconds);
}

/**
 * A conservative settle time in seconds for one spring: the first
 * instant by which an analytic envelope bounds both the position
 * error and the velocity inside the settle tolerances (and therefore
 * stays there, since every envelope decays monotonically past its
 * peak). One envelope pair covers every damping regime with
 * coefficients that stay finite at critical damping; undamped
 * physics (zero damping) never settles and yields Infinity, so
 * exact-duration scaling can refuse it. The bound is frame-rate
 * independent, unlike a stepped simulation.
 *
 * @param physics - Spring physics triple.
 * @returns Seconds until settled by the envelope, or Infinity.
 */
function envelopeSettleSeconds(
  envelope: (seconds: number) => number,
  peakSeconds: number,
  tolerance: number,
  decayRate: number,
): number {
  if (envelope(peakSeconds) <= tolerance) {
    return 0;
  }
  let lower = peakSeconds;
  let upper = peakSeconds + 1 / decayRate;
  let expansions = 0;
  while (envelope(upper) > tolerance && expansions < 200 && upper < 1e9) {
    lower = upper;
    upper = upper * 2 + 1 / decayRate;
    expansions += 1;
  }
  if (envelope(upper) > tolerance) {
    return upper;
  }
  for (let iteration = 0; iteration < 80; iteration += 1) {
    const midpoint = (lower + upper) / 2;
    if (envelope(midpoint) <= tolerance) {
      upper = midpoint;
    } else {
      lower = midpoint;
    }
  }
  return upper;
}

function springSettleSeconds(physics: SpringPreset): number {
  const omega0 = Math.sqrt(physics.stiffness / physics.mass);
  const zeta = physics.damping / (2 * Math.sqrt(physics.stiffness * physics.mass));
  // One envelope pair for every damping regime (Codex R2 finding 4):
  // position error stays under `(1 + C*t) * exp(-lambda*t)` and
  // velocity under `omega0^2 * t * exp(-lambda*t)`, where lambda is
  // the slowest decay rate and C the polynomial coefficient. The
  // underdamped bounds follow from |sin(beta*t)| <= beta*t, the
  // overdamped ones from the same inequality applied to the gap
  // between the slow and fast roots, and critical damping is the
  // common limit. Unlike coefficients that divide by the damped
  // frequency or by the root gap, C and lambda stay finite as zeta
  // approaches 1 from either side, so near-critical springs keep a
  // finite, tight settle bound.
  let decayRate: number;
  let polynomialCoefficient: number;
  if (zeta < 1) {
    const alpha = zeta * omega0;
    if (alpha <= 0) {
      return Number.POSITIVE_INFINITY;
    }
    decayRate = alpha;
    polynomialCoefficient = alpha;
  } else if (zeta > 1) {
    const alpha = zeta * omega0;
    const discriminant = omega0 * Math.sqrt(zeta * zeta - 1);
    decayRate = alpha - discriminant;
    polynomialCoefficient = alpha + discriminant;
  } else {
    decayRate = omega0;
    polynomialCoefficient = omega0;
  }
  if (!(decayRate > 0) || !Number.isFinite(decayRate)) {
    return Number.POSITIVE_INFINITY;
  }
  const positionPeak =
    polynomialCoefficient > decayRate
      ? (polynomialCoefficient - decayRate) / (decayRate * polynomialCoefficient)
      : 0;
  const positionSeconds = envelopeSettleSeconds(
    (seconds) => (1 + polynomialCoefficient * seconds) * Math.exp(-decayRate * seconds),
    positionPeak,
    SPRING_SETTLE_POSITION_TOLERANCE,
    decayRate,
  );
  const velocitySeconds = envelopeSettleSeconds(
    (seconds) => omega0 * omega0 * seconds * Math.exp(-decayRate * seconds),
    1 / decayRate,
    SPRING_SETTLE_VELOCITY_TOLERANCE,
    decayRate,
  );
  return Math.max(0, positionSeconds, velocitySeconds);
}

/**
 * Evaluates a physics spring at one frame, normalized so frame 0 is
 * `from` and the settled value is `to`. With `durationInFrames` the
 * spring is stretched or compressed onto that exact frame count and
 * returns `to` at and after it; without one it runs at its natural
 * physics until it settles (within the simulation cap). The spring
 * is re-simulated from rest on every call, so the result depends on
 * the frame alone: seeking backwards or across parallel renders
 * gives the same value.
 *
 * Physics is validated before the frame-zero early return, so a
 * plain-JavaScript block script with a bad preset or stiffness fails
 * at every frame including frame 0, where the spring sits at `from`.
 * With `durationInFrames`, physics that never settles inside the
 * simulation cap (for example zero damping) is refused instead of
 * scaling a capped mid-swing simulation and jumping to `to` at the
 * duration: stretching needs a measured natural settle time.
 *
 * @param options - Frame, rate, physics, and target range.
 * @returns The spring value at the frame.
 * @throws {CutroomRuntimeError} When fps, physics, frame, or duration values
 *   are invalid, the preset name is unknown, or exact-duration
 *   physics never settles.
 */
export function spring(options: SpringOptions): number {
  assertFiniteNumber(options.frame, 'frame');
  assertPositiveNumber(options.fps, 'fps');
  const fromValue = options.from ?? 0;
  const toValue = options.to ?? 1;
  assertFiniteNumber(fromValue, 'from');
  assertFiniteNumber(toValue, 'to');
  const durationInFrames = options.durationInFrames;
  if (durationInFrames !== undefined) {
    if (!Number.isInteger(durationInFrames) || durationInFrames <= 0) {
      throw invalidArgumentError(
        `durationInFrames must be a whole frame count above 0; got ${String(durationInFrames)}.`,
      );
    }
  }
  // Validate physics before the frame-zero return below: a bad
  // preset or stiffness from a plain-JS block must fail at frame 0
  // too, not silently pass until the spring starts moving.
  const physics = resolveSpringPhysics(options);
  if (options.frame <= 0) {
    return fromValue;
  }
  let normalizedValue: number;
  if (durationInFrames !== undefined) {
    const settleSeconds = springSettleSeconds(physics);
    if (!Number.isFinite(settleSeconds) || settleSeconds > SPRING_MAX_SIMULATION_SECONDS) {
      throw invalidArgumentError(
        `Spring physics (stiffness ${String(physics.stiffness)}, damping ${String(physics.damping)}, mass ${String(physics.mass)}) does not settle within ${String(SPRING_MAX_SIMULATION_SECONDS)} seconds, so it cannot be stretched onto durationInFrames ${String(durationInFrames)}.`,
        'Add damping above 0 (or use a named preset such as smooth) so the spring settles, then stretch it onto durationInFrames.',
      );
    }
    if (options.frame >= durationInFrames) {
      return toValue;
    }
    const scaledSeconds = (options.frame / durationInFrames) * settleSeconds;
    normalizedValue = springNormalizedAtSeconds(physics, scaledSeconds);
  } else {
    normalizedValue = springNormalizedAtSeconds(physics, options.frame / options.fps);
  }
  return fromValue + (toValue - fromValue) * normalizedValue;
}

/**
 * A pure function of one frame: the unit every timing combinator
 * below composes. Block draw code is a frame function of the frame
 * `seek` hands it.
 */
export type FrameFunction<T> = (frame: number) => T;

/**
 * Shifts a frame function later by a whole-or-fractional frame
 * count (negative counts shift it earlier). The wrapped function
 * sees negative local frames before its start, exactly as it would
 * if the page sought there, so entrances can use progress curves
 * that are already defined below zero.
 *
 * @param frameFunction - Function to shift.
 * @param delayFrames - Frames to shift by; may be negative.
 * @returns The shifted frame function.
 * @throws {CutroomRuntimeError} When delayFrames is not a finite number.
 */
export function delay<T>(frameFunction: FrameFunction<T>, delayFrames: number): FrameFunction<T> {
  assertFiniteNumber(delayFrames, 'delay frames');
  return (frame: number) => frameFunction(frame - delayFrames);
}

/**
 * Runs several frame functions at the same frame and collects their
 * values as a tuple, for drawing independent properties together:
 * `all(moveX, fadeIn, scaleIn)(frame)`.
 *
 * @param frameFunctions - Functions to run together.
 * @returns A frame function returning one value per function.
 */
export function all<TFunctions extends readonly FrameFunction<unknown>[]>(
  ...frameFunctions: TFunctions
): FrameFunction<{
  -readonly [FunctionIndex in keyof TFunctions]: ReturnType<TFunctions[FunctionIndex]>;
}> {
  return (frame: number) =>
    frameFunctions.map((frameFunction) => frameFunction(frame)) as unknown as {
      -readonly [FunctionIndex in keyof TFunctions]: ReturnType<TFunctions[FunctionIndex]>;
    };
}

/**
 * One step of a {@link sequence}: what to run, and for how many
 * frames it owns the timeline before the next step starts.
 */
export interface SequenceStep<T> {
  /** Frames this step spans; the step ends at its start plus this. */
  durationInFrames: number;
  /** Draw function receiving the step-local frame (0 at its start). */
  run: FrameFunction<T>;
}

/**
 * Plays steps back to back: each step receives its step-local frame
 * (0 at its own start) while the frame falls inside its span, steps
 * are half-open (a frame exactly at a boundary belongs to the next
 * step), and frames before the first step or at/after the last
 * step's end yield `undefined` so callers can hide the element.
 *
 * @param steps - Ordered steps with their spans.
 * @returns A frame function returning the active step's value.
 * @throws {CutroomRuntimeError} When a step duration is not a positive finite
 *   number of frames.
 */
export function sequence<T>(steps: readonly SequenceStep<T>[]): FrameFunction<T | undefined> {
  for (const step of steps) {
    assertFiniteNumber(step.durationInFrames, 'durationInFrames');
    if (step.durationInFrames <= 0) {
      throw invalidArgumentError(
        `durationInFrames must be greater than 0 for every sequence step; got ${String(step.durationInFrames)}.`,
      );
    }
  }
  return (frame: number) => {
    if (frame < 0) {
      return undefined;
    }
    let stepStartFrame = 0;
    for (const step of steps) {
      const stepEndFrame = stepStartFrame + step.durationInFrames;
      if (frame < stepEndFrame) {
        return step.run(frame - stepStartFrame);
      }
      stepStartFrame = stepEndFrame;
    }
    return undefined;
  };
}

/**
 * Repeats a frame function on a fixed period: the local frame is
 * the frame modulo the period (so each loop restarts at the period
 * boundary), frames before 0 pass through negative to the wrapped
 * function, and with a finite iteration count frames at or after
 * the last loop's end yield `undefined`.
 *
 * @param frameFunction - Function to repeat.
 * @param periodFrames - Frames per loop; must be above 0.
 * @param iterations - Loop count, or Infinity (the default).
 * @returns The looping frame function.
 * @throws {CutroomRuntimeError} When the period is not positive and finite,
 *   or iterations is neither Infinity nor a positive whole number.
 */
export function loop<T>(
  frameFunction: FrameFunction<T>,
  periodFrames: number,
  iterations: number = Number.POSITIVE_INFINITY,
): FrameFunction<T | undefined> {
  assertPositiveNumber(periodFrames, 'period frames');
  if (iterations !== Number.POSITIVE_INFINITY) {
    if (!Number.isInteger(iterations) || iterations <= 0) {
      throw invalidArgumentError(
        `iterations must be a positive whole number or Infinity; got ${String(iterations)}.`,
      );
    }
  }
  const totalFrames =
    iterations === Number.POSITIVE_INFINITY ? undefined : periodFrames * iterations;
  return (frame: number) => {
    assertFiniteNumber(frame, 'frame');
    if (frame < 0) {
      return frameFunction(frame);
    }
    if (totalFrames !== undefined && frame >= totalFrames) {
      return undefined;
    }
    return frameFunction(frame % periodFrames);
  };
}

/**
 * A seed for {@link random}: a number (floored and wrapped to 32
 * bits) or a string (hashed with FNV-1a), so authors can seed from
 * a segment id or a word text.
 */
export type RandomSeed = number | string;

/**
 * Hashes a seed to the PRNG's starting 32-bit state.
 *
 * @param seed - Numeric or string seed.
 * @returns Unsigned 32-bit starting state.
 * @throws {CutroomRuntimeError} When a numeric seed is not finite.
 */
function seedState(seed: RandomSeed): number {
  if (typeof seed === 'string') {
    // FNV-1a: each character folds into the state multiplicatively,
    // so nearby strings such as segment ids still spread apart.
    let state = 2166136261;
    for (let characterIndex = 0; characterIndex < seed.length; characterIndex += 1) {
      state ^= seed.charCodeAt(characterIndex);
      state = Math.imul(state, 16777619);
    }
    return state >>> 0;
  }
  assertFiniteNumber(seed, 'random seed');
  return Math.floor(seed) >>> 0;
}

/**
 * Creates a seeded pseudo-random stream: the same seed always
 * produces the same sequence, on every engine, which is what makes
 * particle layouts and jitter reproducible frame-after-frame and
 * render-after-render. The mulberry32 generator mixes a wrapping
 * counter, so no state is shared between streams.
 *
 * The contract is a stream, not a number (`random(seed)` returns a
 * function), because layouts draw several values from one seed:
 * create the stream once (`const nextValue = random('L04')`) and
 * call it per value. For one frame-pure value inside a draw, seed
 * from the frame and take the first draw: `random(frame)()`. Block
 * scripts reach this as `window.__CUTROOM_RUNTIME__.random(...)`
 * after install (see {@link CutroomRuntimeHelpers}).
 *
 * @param seed - Numeric or string seed for the stream.
 * @returns A function returning the next value in [0, 1) per call.
 * @throws {CutroomRuntimeError} When a numeric seed is not finite.
 */
export function random(seed: RandomSeed): () => number {
  let state = seedState(seed);
  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixedState = state;
    mixedState = Math.imul(mixedState ^ (mixedState >>> 15), mixedState | 1);
    mixedState ^= mixedState + Math.imul(mixedState ^ (mixedState >>> 7), mixedState | 61);
    return ((mixedState ^ (mixedState >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * One frame draw callback, invoked by `seek` in registration order
 * with the frame and the installed context.
 */
export type FrameCallback = (frame: number, context: CutroomContext) => void;

/**
 * The helper surface {@link installCutroomRuntime} publishes as
 * `window.__CUTROOM_RUNTIME__`: the installed context and seek plus
 * every pure helper, with the context-bound lookups (`wordFrame`,
 * `atMarker`, `cameraAtFrame`) pre-bound to the installed context.
 * This is the access contract block scripts use (task P5.04): a
 * plain composition script calls
 * `window.__CUTROOM_RUNTIME__.spring({...})` or
 * `window.__CUTROOM_RUNTIME__.random(seed)()` with no module import,
 * because a copied-in ES module's exports are not globals in a page.
 */
export interface CutroomRuntimeHelpers {
  /** The installed context these helpers are bound to. */
  context: CutroomContext;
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
  cameraAtFrame: (frame: number) => CutroomCameraFrame;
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
  /** Context factory; see {@link createCutroomContext}. */
  createCutroomContext: typeof createCutroomContext;
  /** Replaces the installed runtime; see {@link installCutroomRuntime}. */
  installCutroomRuntime: typeof installCutroomRuntime;
}

/**
 * The handle {@link installCutroomRuntime} returns: the live
 * context, the frame seek, frame-callback registration, and the
 * published helper surface (`runtime`, the same object installed as
 * `window.__CUTROOM_RUNTIME__`).
 */
export interface CutroomRuntimeHandle {
  /** The installed context; its `frame` field follows `seek`. */
  context: CutroomContext;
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
  /** The helper surface published as `window.__CUTROOM_RUNTIME__`. */
  runtime: CutroomRuntimeHelpers;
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
 * @throws {CutroomRuntimeError} When the time or rate is invalid.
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
 * publishes it as `window.__CUTROOM__`, publishes `window.seek`
 * (the frame-based seek contract the series engine uses), bridges
 * HyperFrames seeks by listening for its `hf-seek` events and
 * converting `detail.time` (seconds) to a frame at the configured
 * rate (see {@link seekTimeToFrame}), publishes the helper surface
 * as `window.__CUTROOM_RUNTIME__` (see {@link CutroomRuntimeHelpers}),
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
 * @throws {CutroomRuntimeError} When the context data is invalid (see
 *   {@link createCutroomContext}).
 */
export function installCutroomRuntime(init: CutroomContextInit = {}): CutroomRuntimeHandle {
  const context = createCutroomContext(init);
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
  // block script calling window.__CUTROOM_RUNTIME__.wordFrame(...)
  // reads the same data the page installed, never a stale global.
  const runtime: CutroomRuntimeHelpers = {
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
    createCutroomContext,
    installCutroomRuntime,
  };
  const globalScope = globalThis as unknown as InstalledGlobalScope;
  globalScope.__CUTROOM__ = context;
  globalScope.seek = seek;
  globalScope.__CUTROOM_RUNTIME__ = runtime;
  // The HyperFrames bridge: pinned HyperFrames seeks registered
  // timelines in seconds and dispatches `hf-seek` with detail.time
  // in seconds, never the frame-based window.seek above, so the
  // listener converts each event through seekToSeconds. It only
  // answers while this install is the installed context, which
  // silences listeners left behind by a replaced install.
  const onHyperFramesSeek = (event: HyperFramesSeekEvent): void => {
    if (globalScope.__CUTROOM__ !== context) {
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
