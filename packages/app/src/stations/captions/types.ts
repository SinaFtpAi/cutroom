import type { StationFrameRange } from '../../station/types.js';

/**
 * App-side shapes for the captions station (task P10.07, F-114). The
 * app may import only `@cutwright/schema` among Cutwright packages
 * (`plan/architecture.md` section 2), so the caption chunk fields
 * the server contract carries (the `CaptionGroup` of `@cutwright/text`
 * plus its frame span from `caption-times.ts`, and the frozen
 * `DirectChange` of `@cutwright/server`) are mirrored here as plain
 * numbers and strings, parsed at the boundary in `./api.js`.
 *
 * The frozen direct-change union names only `caption-text`; the
 * highlight, split, merge and style kinds below extend it for this
 * station until the server contract grows them (see the task
 * report's open questions). A text fix still maps to the frozen
 * shape on the wire (`caption` instead of `captionId`).
 */

/**
 * One highlighted phrase inside a caption chunk: the display phrase
 * to colour and, when known, its preset swatch name (bad, safe,
 * blue, brand, or a creator tone).
 */
export interface CaptionHighlightView {
  /** Highlighted phrase, exactly as it appears in the chunk text. */
  text: string;
  /** Preset highlight tone name, when known. */
  tone?: string;
}

/**
 * One editable caption chunk: a run of one segment's words on screen
 * with its end-exclusive frame span at the edit rate, its display
 * text in logical order, its highlights and its caption style.
 */
export interface CaptionChunkView {
  /** Stable chunk id the direct changes name, such as `cap-2`. */
  id: string;
  /** Segment (cut) the chunk belongs to; a chunk never spans two. */
  segmentId?: string | undefined;
  /** First frame the chunk shows, inclusive. */
  startFrame: number;
  /** First frame after the chunk, exclusive. */
  endFrame: number;
  /** Display text in logical order, Persian normalised for display. */
  text: string;
  /** Highlighted phrases inside {@link CaptionChunkView.text}. */
  highlights: readonly CaptionHighlightView[];
  /** Caption style name from the preset, when the chunk names one. */
  style?: string | undefined;
}

/**
 * A person's small exact caption change that needs no agent, applied
 * and re-planned so only its range re-renders (factory section 3.1).
 * `caption-text` is the frozen kind; the other kinds are this
 * station's extension until the server contract grows them.
 */
export type CaptionDirectChange =
  | {
      kind: 'caption-text';
      captionId: string;
      text: string;
      highlights: readonly CaptionHighlightView[];
    }
  | { kind: 'caption-highlight'; captionId: string; highlights: readonly CaptionHighlightView[] }
  | { kind: 'caption-split'; captionId: string; atWordIndex: number }
  | { kind: 'caption-merge'; captionIds: readonly [string, string] }
  | { kind: 'caption-style'; captionId: string; style: string };

/**
 * What the server answers to one direct change: the frame ranges
 * that re-render (for a one-word fix, only that chunk's range), the
 * new chunk list when the server sends it, and the render job id
 * whose log line names the range.
 */
export interface CaptionDirectChangeResult {
  /** Frame ranges the change re-renders, end exclusive. */
  changedRanges: StationFrameRange[];
  /** The chunk list after the change, when the server sends it. */
  chunks?: CaptionChunkView[];
  /** The render job the change started, when the server names it. */
  jobId?: string;
}

/**
 * One successful direct change in the station's job log: what kind
 * of fix it was, on which chunk, and the range that re-rendered.
 */
export interface CaptionJobEntry {
  /** The direct-change kind that was applied. */
  kind: CaptionDirectChange['kind'];
  /** The chunk the change named (the first chunk for a merge). */
  captionId: string;
  /** The render job id, when the server named one. */
  jobId?: string;
  /** One re-rendered range of this change. */
  range: StationFrameRange;
}

/**
 * The preset highlight swatch names a highlight may carry
 * (`CaptionHighlightsSchema` of `@cutwright/schema`).
 */
export const DEFAULT_CAPTION_HIGHLIGHT_TONES = ['bad', 'safe', 'blue', 'brand'] as const;

/**
 * Re-exported so caption callers name a frame range once, matching
 * the station frame's own spelling.
 */
export type { StationFrameRange };
