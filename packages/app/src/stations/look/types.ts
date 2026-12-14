/**
 * App-side shapes for the look station (task P10.08, split b). A
 * still is one frame of the proxy draft shown large beside the
 * player: the stills at every cut let the approver judge the grade
 * and framing at each shot boundary (factory section 3, station 4).
 */

/**
 * Whether the preview shows the picture before the grade or after.
 */
export type GradeView = 'before' | 'after';

/**
 * One still of the look station: a frame at a cut, with the
 * ungraded and graded image sources when the draft carries them.
 */
export interface LookStill {
  id: string;
  /** The frame the still shows, at the edit rate. */
  frame: number;
  /** Spoken or file label for the still, when the draft names one. */
  label?: string | undefined;
  /** Image of the frame before the grade. */
  beforeSrc?: string | undefined;
  /** Image of the frame after the grade. */
  afterSrc?: string | undefined;
}
