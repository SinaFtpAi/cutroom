import type { Frame } from '@cutwright/core';

/**
 * Shared types for the `cutwright check` page and media audits (task
 * P7.01). The pages are generated HyperFrames layer pages (or fixture
 * HTML pages in tests); the browser session turns each sampled frame
 * into a {@link PageSnapshot}, and the pure audit functions turn those
 * snapshots into registered findings. The snapshot boundary stays
 * plain JSON so the browser session can be tested with a fake and the
 * audits stay deterministic (constitution C3).
 */

/** Registered finding code for text overflowing its box. */
export const CHECK_TEXT_OVERFLOW_CODE = 'CR-E7501' as const;
/** Registered finding code for an element outside an export safe zone. */
export const CHECK_SAFE_ZONE_CODE = 'CR-E7502' as const;
/** Registered finding code for caption contrast below WCAG AA. */
export const CHECK_CONTRAST_CODE = 'CR-E7503' as const;
/** Registered finding code for wrong Persian caption run order. */
export const CHECK_PERSIAN_ORDER_CODE = 'CR-E7504' as const;
/** Registered finding code for overlapping caption boxes. */
export const CHECK_CAPTION_OVERLAP_CODE = 'CR-E7505' as const;
/** Registered finding code for a missing or failed page font. */
export const CHECK_MISSING_FONT_CODE = 'CR-E7506' as const;
/** Registered finding code for a black render head or tail. */
export const CHECK_BLACK_EDGE_CODE = 'CR-E7601' as const;
/** Registered finding code for a frozen render head or tail. */
export const CHECK_FROZEN_EDGE_CODE = 'CR-E7602' as const;
/** Registered finding code for a loudness pre-check failure. */
export const CHECK_LOUDNESS_CODE = 'CR-E7603' as const;
/** Registered finding code for a failed check browser session. */
export const CHECK_BROWSER_FAILED_CODE = 'CR-E7604' as const;
/** Registered finding code for a failed render media audit. */
export const CHECK_MEDIA_FAILED_CODE = 'CR-E7605' as const;

/** Axis-aligned rectangle in composition pixels. */
export interface CheckRect {
  /** Left edge in pixels. */
  x: number;
  /** Top edge in pixels. */
  y: number;
  /** Width in pixels. */
  width: number;
  /** Height in pixels. */
  height: number;
}

/** One export preset whose safe zone the page must respect. */
export interface ExportSafeZone {
  /** Export preset name, such as `reel` or `feed45`. */
  preset: string;
  /** Output frame size the preset delivers. */
  width: number;
  /** Output frame height the preset delivers. */
  height: number;
  /** Safe rectangle in output pixels. */
  safe: CheckRect;
}

/** One visual direction run collected from a caption line. */
export interface PageRun {
  /** Run text as the browser sees it. */
  text: string;
  /** Resolved reading direction of the run. */
  dir: 'ltr' | 'rtl';
  /** Left edge of the run's first visual line fragment in page pixels. */
  x: number;
  /** Top edge of the run's first visual line fragment in page pixels. */
  lineY: number;
}

/** Semantic framing role a page element declares for the P7.13 guards. */
export type PageFramingRole = 'label' | 'panel' | 'shape' | 'band';

/** One layout's measured matte scale as the framing guard reads it. */
export interface PageMatteScaleSample {
  /** Layout id the sample belongs to, such as `F`. */
  layoutId: string;
  /** Matte scale measured for that layout. */
  matteScale: number;
}

/** One frame's rendered scale as the framing guard reads it. */
export interface PageFrameScaleSample {
  /** Timeline frame of the sample. */
  frame: number;
  /** Rendered scale at that frame; 1 is full scale. */
  scale: number;
}

/** One static span the framing guard checks against the 3 second limit. */
export interface PageStaticHold {
  /** Span label recorded in findings, such as `band`. */
  label: string;
  /** First frame of the hold, inclusive. */
  startFrame: number;
  /** First frame after the hold, exclusive. */
  endFrame: number;
}

/** One motion position sample the framing guard checks for jerk. */
export interface PageMotionSample {
  /** Timeline frame of the sample. */
  frame: number;
  /** Horizontal position in composition pixels. */
  x: number;
  /** Vertical position in composition pixels. */
  y: number;
  /** Contiguous shot key; acceleration restarts when the key changes at a cut. */
  run?: string;
}

/** Per-frame head track values the lip and head gap guards read. */
export interface PageHeadTrack {
  /** Lower lip y in composition pixels. */
  lowerLipY: number;
  /** Head top y in composition pixels. */
  headTopY: number;
}

/**
 * Optional render-pipeline framing measurements a checked page
 * publishes on `window.__CUTWRIGHT_FRAMING__`. DOM elements carry boxes
 * and font sizes; matte alpha, the head track, matte scale, background
 * treatment, first-frame scale, static holds and motion samples come
 * from the render side and are absent when no measurement exists, so
 * the guards skip what was never measured instead of guessing.
 */
export interface PageFramingFacts {
  /** Matte scale measured per layout across the reel. */
  matteScales?: readonly PageMatteScaleSample[];
  /** Background treatment names used by the reel's shots. */
  backgroundTreatments?: readonly string[];
  /** Rendered scale samples across sampled frames. */
  frameScales?: readonly PageFrameScaleSample[];
  /** Static picture holds across the reel. */
  staticHolds?: readonly PageStaticHold[];
  /** Motion position samples in frame order. */
  motionSamples?: readonly PageMotionSample[];
  /** Head track values at this frame. */
  headTrack?: PageHeadTrack;
}

/** Computed style facts the page audits read for one visible element. */
export interface PageElementStyle {
  /** Computed text colour as `rgb(...)` or `rgba(...)`. */
  color: string;
  /** Effective opaque background behind the text as `rgb(...)`. */
  background: string;
  /** Font size in CSS pixels. */
  fontSizePx: number;
  /** Font weight (100 to 900). */
  fontWeight: number;
  /** First font family in the computed font stack. */
  fontFamily: string;
  /** Computed CSS direction. */
  direction: 'ltr' | 'rtl';
  /** Computed `unicode-bidi` value. */
  unicodeBidi: string;
}

/** One visible element captured from a page at one frame. */
export interface PageElement {
  /** Stable CSS selector for finding locations. */
  selector: string;
  /** Visible text content, trimmed. */
  text: string;
  /** Bounding box in page pixels. */
  rect: CheckRect;
  /** Horizontal overflow in pixels (`scrollWidth - clientWidth`). */
  overflowX: number;
  /** Vertical overflow in pixels (`scrollHeight - clientHeight`). */
  overflowY: number;
  /** Computed style facts of this element. */
  style: PageElementStyle;
  /** True when the element is a caption line or box root or a text descendant inside one. */
  isCaption: boolean;
  /** Stable selector of the caption line or box root for every caption element. */
  captionBoxId?: string;
  /** Direction runs of a caption line, in DOM order. */
  runs?: readonly PageRun[];
  /** Framing role declared with `data-framing-role`, when present. */
  framingRole?: PageFramingRole;
  /** Selector of the panel or card ancestor a nested label sits on. */
  parentPanelSelector?: string;
  /** Matte alpha fraction declared with `data-matte-alpha`, 0 to 1. */
  matteAlphaFraction?: number;
}

/** One declared `@font-face` font as the browser loaded it. */
export interface PageFont {
  /** Declared font family. */
  family: string;
  /** Declared weight. */
  weight: string;
  /** FontFaceSet status, such as `loaded`, `unloaded` or `error`. */
  status: string;
  /** First element selector that uses this family, when present. */
  selector?: string;
}

/** Everything the page audits read from one page at one frame. */
export interface PageSnapshot {
  /** Page label or URL the snapshot came from. */
  page: string;
  /** Timeline frame the snapshot was taken at. */
  frame: number;
  /** Composition width in pixels. */
  width: number;
  /** Composition height in pixels. */
  height: number;
  /** Visible elements in DOM order. */
  elements: readonly PageElement[];
  /** Declared fonts and their load status. */
  fonts: readonly PageFont[];
  /** Render-side framing measurements the page published, when any. */
  framing?: PageFramingFacts;
}

/** Options shared by the page audit functions. */
export interface PageAuditOptions {
  /** Export safe zones the page must respect. */
  safeZones: readonly ExportSafeZone[];
  /**
   * Still image path for this frame when `--snapshots` captured one.
   * The finding keeps it under `data.still` so every visual problem
   * points at the frame the reviewer can open.
   */
  stillPath?: string;
}

/** One media sample frame used by the render edge audits. */
export interface MediaEdgeSample {
  /** Whether the sample belongs to the head or the tail. */
  region: 'head' | 'tail';
  /** Timeline frame number of the sample. */
  frame: Frame;
  /** Mean luminance of the frame, 0 (black) to 255 (white). */
  meanLuma: number;
  /** Mean absolute pixel difference from the previous sample in the same region. */
  differenceFromPrevious: number | null;
}

/** Options for the render edge and loudness audits. */
export interface MediaAuditOptions {
  /** Mean luma at or below which a frame counts as black. */
  blackLumaThreshold?: number;
  /** Mean absolute difference at or below which two samples are frozen. */
  frozenDifferenceThreshold?: number;
}

/** Result of the loudness pre-check measurement. */
export interface LoudnessReading {
  /** Measured integrated loudness in LUFS. */
  integratedLufs: number;
  /** Measured true peak in dBTP. */
  truePeakDb: number;
}
