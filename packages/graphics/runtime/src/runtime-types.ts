/**
 * One spoken word on the reel timeline, in integer frames. The
 * generator (task P5.04) builds these from the alignment output;
 * `wordFrame` resolves cue anchors against them.
 */
export interface CutwrightWord {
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
export interface CutwrightSegment {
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
export interface CutwrightCameraFrame {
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
export interface CutwrightMarker {
  /** Marker name cues anchor to, such as `punch`. */
  name: string;
  /** Frame the marker sits on. */
  frame: number;
}

/**
 * The `window.__CUTWRIGHT__` context a layer page installs: the timing
 * data a composition needs to draw one frame from the frame number
 * alone. `seek` updates `frame`; every other field is fixed at
 * install. Cue variables are deliberately absent (task P5.14): they
 * reach a block only through HyperFrames' native mechanism (host
 * `data-variable-values`, `data-var-*` bindings, `var(--id)` reads,
 * read back with `getVariables()`), so any registry block works
 * unchanged and Cutwright's runtime helpers stay optional.
 */
export interface CutwrightContext {
  /** Current frame, set by `seek`. Starts at frame 0. */
  frame: number;
  /** Frames per second of the timeline (a plain number at this edge). */
  fps: number;
  /** Output frame width in pixels. */
  width: number;
  /** Output frame height in pixels. */
  height: number;
  /** Aligned words on the reel timeline. */
  words: readonly CutwrightWord[];
  /** Kept segments of the reel timeline. */
  segments: readonly CutwrightSegment[];
  /** Per-frame camera states, one entry per output frame. */
  camera: readonly CutwrightCameraFrame[];
  /** Named colours from the creator preset, such as `brand`. */
  palette: Readonly<Record<string, string>>;
  /** Named time markers cues can anchor to. */
  markers: readonly CutwrightMarker[];
}

/**
 * Caller-provided context data for {@link createCutwrightContext} and
 * {@link installCutwrightRuntime}: every field is optional and falls
 * back to the reel defaults, so a page that only needs timing can
 * install an almost-empty context.
 */
export interface CutwrightContextInit {
  /** Starting frame; defaults to 0. Must be a whole frame in range. */
  frame?: number;
  /** Frames per second; defaults to 30. Must be positive and finite. */
  fps?: number;
  /** Output width in pixels; defaults to 1080. Must be positive. */
  width?: number;
  /** Output height in pixels; defaults to 1920. Must be positive. */
  height?: number;
  /** Aligned words; defaults to none. */
  words?: readonly CutwrightWord[];
  /** Kept segments; defaults to none. */
  segments?: readonly CutwrightSegment[];
  /** Per-frame camera states; defaults to none. */
  camera?: readonly CutwrightCameraFrame[];
  /** Preset colours; defaults to an empty record. */
  palette?: Readonly<Record<string, string>>;
  /** Named markers; defaults to none. */
  markers?: readonly CutwrightMarker[];
}
