import type { FrameRange } from '../time.js';

/**
 * The `render-backend` extension point, reserved (`plan/architecture.md`
 * section 19): render a layer's frame range somewhere other than this
 * machine (for example a cloud renderer). Built in: local only. The shape
 * below is the reservation; its first implementation may widen it under a
 * root ruling.
 */

/**
 * One remote layer render.
 */
export interface RenderRangeRequest {
  /** Path to the generated composition page of the layer. */
  composition: string;
  range: FrameRange;
  /** Render profile name, for example `draft` or `final` (P8.08). */
  profile: string;
}

/**
 * A renderer for layer frame ranges.
 */
export interface RenderBackend {
  readonly name: string;
  /** Renders the range and resolves the SHA-256 of the stored chunk. */
  renderRange(request: RenderRangeRequest, signal: AbortSignal): Promise<{ mediaSha256: string }>;
}
