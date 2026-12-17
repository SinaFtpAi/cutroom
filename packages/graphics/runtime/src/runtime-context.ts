import {
  assertFiniteNumber,
  assertPositiveNumber,
  invalidArgumentError,
  lookupFailedError,
} from './runtime-errors.js';
import type {
  CutwrightCameraFrame,
  CutwrightContext,
  CutwrightContextInit,
} from './runtime-types.js';

/** Default frame rate when a page provides none (the series engine's 30). */
const DEFAULT_FPS = 30;
/** Default frame width for a reel (1080 px phone portrait). */
const DEFAULT_WIDTH = 1080;
/** Default frame height for a reel (1920 px phone portrait). */
const DEFAULT_HEIGHT = 1920;

/**
 * The installed-context slice of the global scope this module reads.
 */
interface InstalledContextScope {
  /** Installed Cutwright context, read by compositions as `window.__CUTWRIGHT__`. */
  __CUTWRIGHT__?: CutwrightContext;
}

/**
 * Builds the installed Cutwright context from caller data, copying
 * every collection so later mutation of the caller's arrays or
 * records cannot change what a frame draws (a render must be a pure
 * function of the installed data). Missing fields take the reel
 * defaults: 30 fps, 1080 by 1920, frame 0, empty data.
 *
 * @param init - Context data from the layer page generator.
 * @returns The context to install as `window.__CUTWRIGHT__`.
 * @throws {CutwrightRuntimeError} When fps, width, or height is not positive and
 *   finite, or frame is not a whole frame at or after 0.
 */
export function createCutwrightContext(init: CutwrightContextInit = {}): CutwrightContext {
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
 * Returns the context {@link installCutwrightRuntime} installed on the
 * global scope, for the task-signature forms of `wordFrame` and
 * `atMarker` that read it implicitly.
 *
 * @returns The installed `window.__CUTWRIGHT__` context.
 * @throws {CutwrightRuntimeError} `CR-E6104` when nothing is installed:
 *   the caller must install the runtime (or use the explicit-context
 *   helpers) before looking words or markers up.
 */
function requireInstalledContext(): CutwrightContext {
  const installedContext = (globalThis as unknown as InstalledContextScope).__CUTWRIGHT__;
  if (installedContext === undefined) {
    throw lookupFailedError(
      'No Cutwright context is installed; call installCutwrightRuntime(data) first, or use wordFrameInContext / atMarkerInContext with an explicit context.',
      'Install the runtime once per layer page with installCutwrightRuntime(data), or pass a context to wordFrameInContext / atMarkerInContext.',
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
 * @param context - Cutwright context holding the words.
 * @param segmentId - Segment the word belongs to, such as `L04`.
 * @param text - Word text exactly as aligned.
 * @param options - Occurrence index (from 0) and end-frame choice.
 * @returns The word's start frame, or its end frame with `end: true`.
 * @throws {CutwrightRuntimeError} `CR-E6103` when occurrence is not a
 *   whole number at least 0; `CR-E6104` when the segment holds no
 *   such occurrence.
 */
export function wordFrameInContext(
  context: CutwrightContext,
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
      `Check the segment id and word text against the words installed in the Cutwright context; segment '${segmentId}' holds ${String(matches.length)} matching word(s).`,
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
 * @throws {CutwrightRuntimeError} `CR-E6104` when no context is
 *   installed or the segment holds no such occurrence; `CR-E6103`
 *   when occurrence is invalid.
 */
export function wordFrame(segmentId: string, text: string, options?: WordFrameOptions): number;
/**
 * Finds a word frame in an explicit context (see
 * {@link wordFrameInContext}).
 *
 * @param context - Cutwright context holding the words.
 * @param segmentId - Segment the word belongs to, such as `L04`.
 * @param text - Word text exactly as aligned.
 * @param options - Occurrence index (from 0) and end-frame choice.
 * @returns The word's start frame, or its end frame with `end: true`.
 * @throws {CutwrightRuntimeError} When occurrence is invalid or no
 *   such occurrence exists in the context.
 */
export function wordFrame(
  context: CutwrightContext,
  segmentId: string,
  text: string,
  options?: WordFrameOptions,
): number;
export function wordFrame(
  contextOrSegmentId: CutwrightContext | string,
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
 * @param context - Cutwright context holding the markers.
 * @param name - Marker name, such as `punch`.
 * @returns The marker frame.
 * @throws {CutwrightRuntimeError} `CR-E6104` when no marker carries
 *   that name in the context.
 */
export function atMarkerInContext(context: CutwrightContext, name: string): number {
  const marker = context.markers.find((candidate) => candidate.name === name);
  if (marker === undefined) {
    const knownNames = context.markers.map((candidate) => `'${candidate.name}'`).join(', ');
    throw lookupFailedError(
      `Marker '${name}' was not found in the Cutwright context (known markers: ${knownNames === '' ? 'none' : knownNames}).`,
      `Use one of the marker names installed in the Cutwright context: ${knownNames === '' ? 'none are installed' : knownNames}.`,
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
 * @throws {CutwrightRuntimeError} `CR-E6104` when no context is
 *   installed or no marker carries that name.
 */
export function atMarker(name: string): number;
/**
 * Returns the frame a named marker sits on in an explicit context
 * (see {@link atMarkerInContext}).
 *
 * @param context - Cutwright context holding the markers.
 * @param name - Marker name, such as `punch`.
 * @returns The marker frame.
 * @throws {CutwrightRuntimeError} `CR-E6104` when no marker carries
 *   that name in the context.
 */
export function atMarker(context: CutwrightContext, name: string): number;
export function atMarker(contextOrName: CutwrightContext | string, maybeName?: string): number {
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
 * @param context - Installed Cutwright context holding the camera.
 * @param frame - Output frame to look up.
 * @returns The camera state for that frame.
 * @throws {CutwrightRuntimeError} When frame is not a finite number.
 * @throws {CutwrightRuntimeError} When the context recorded no camera frames.
 */
export function cameraAtFrame(context: CutwrightContext, frame: number): CutwrightCameraFrame {
  assertFiniteNumber(frame, 'frame');
  if (context.camera.length === 0) {
    throw lookupFailedError(
      'No camera frames are recorded in the Cutwright context; record one camera entry per output frame in the layer data.',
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
