import { CutwrightError } from '@cutwright/core';
import { resolveCueAnchor } from '@cutwright/graphics';
import type {
  CueResolutionContext,
  LayerBlockSource,
  ResolvedCueAnchor,
} from '@cutwright/graphics';
import type { ReelLineRecord, ZoomSpliceLine } from '@cutwright/qa';
import type { Edit } from '@cutwright/schema';

import type { LineAudioWindow } from './check-framing-audit.js';
import type { DeclaredSegmentSpan } from './stills.js';

/** One resolved cue as `checkCommand` maps it, with its edit cue index. */
export interface CheckResolvedCue {
  /** Block manifest name of the cue. */
  block: string;
  /** Graphics layer of the cue. */
  layer: string;
  /** First timeline frame the cue shows on. */
  startFrame: number;
  /** First timeline frame after the cue, exclusive. */
  endFrame: number;
  /** Resolved block variables of the cue. */
  vars: Readonly<Record<string, unknown>>;
  /** Index of the cue in the edit `cues:` list. */
  cueIndex: number;
}

/**
 * Tells whether one cue block is a caption/kinetic cue rather than a
 * graphic block: caption blocks carry `caption` in the name or render
 * the shared `lines_html` variable.
 *
 * @param cue - Cue carrying its block manifest name.
 * @param manifests - Block manifests by name.
 * @returns True when the cue is a caption or kinetic captions block.
 */
export function cueIsCaption(
  cue: { block: string },
  manifests: ReadonlyMap<string, NonNullable<LayerBlockSource['manifest']>>,
): boolean {
  return (
    cue.block.includes('caption') ||
    manifests.get(cue.block)?.variables.some((variable) => variable.id === 'lines_html') === true
  );
}

/**
 * Finds the edit-list line whose audio window, falling back to its
 * picture span, contains one timeline frame.
 *
 * @param frame - Timeline frame to place on a line.
 * @param spans - Declared segment spans in timeline frames.
 * @param audioWindows - Measured audio window per line, when a timeline exists.
 * @returns The line id, or undefined when no line owns the frame.
 */
export function lineIdAtFrame(
  frame: number,
  spans: readonly DeclaredSegmentSpan[],
  audioWindows: ReadonlyMap<string, LineAudioWindow>,
): string | undefined {
  for (const span of spans) {
    const measured = audioWindows.get(span.id);
    const window =
      measured === undefined || measured.endFrame <= measured.startFrame
        ? { startFrame: span.timelineStartFrame, endFrame: span.timelineEndFrame }
        : measured;
    if (frame >= window.startFrame && frame < window.endFrame) {
      return span.id;
    }
  }
  return undefined;
}

/**
 * Builds the edit-list line records and zoom lines for the reel
 * guards from every declared segment. Each reel segment is an
 * edit-list line and must be complete (layout, graphic block with
 * vars, motion, sound cue, caption); a segment without shots still
 * reports its missing layout. Cues join a line by their resolved
 * start frame, motion comes from cue effects, the sound cue from
 * `sound.sfx` anchored to the segment, and the caption treatment from
 * a caption block cue or caption overrides. Caption cues never satisfy
 * the graphic block field, and while no align artifact exists a
 * word-anchored cue or sound effect counts as present and deferred.
 *
 * @param edit - Loaded edit with segments merged in.
 * @param spans - Declared segment spans in timeline frames.
 * @param cues - Resolved cues with edit cue indices.
 * @param manifests - Block manifests by name.
 * @param audioWindows - Real audio window per line, when a timeline was measured.
 * @param resolutionContext - Timeline context the shared cue resolver uses for sound anchors.
 * @param wordsAvailable - True when a persisted align artifact was found.
 * @returns Line records for completeness and lines for the zoom splice guard.
 */
export function reelLinesForEdit(
  edit: Edit,
  spans: readonly DeclaredSegmentSpan[],
  cues: readonly CheckResolvedCue[],
  manifests: ReadonlyMap<string, NonNullable<LayerBlockSource['manifest']>>,
  audioWindows: ReadonlyMap<string, LineAudioWindow>,
  resolutionContext: CueResolutionContext,
  wordsAvailable: boolean,
): { lines: ReelLineRecord[]; zoomLines: ZoomSpliceLine[] } {
  const declared = Array.isArray(edit.segments) ? edit.segments : [];
  const editCues = edit.cues ?? [];
  const effects = edit.sound?.sfx ?? [];
  const lines: ReelLineRecord[] = [];
  const zoomLines: ZoomSpliceLine[] = [];
  for (const segment of declared) {
    const span = spans.find((candidate) => candidate.id === segment.id);
    if (span === undefined) {
      continue;
    }
    const measuredAudio = audioWindows.get(segment.id);
    const audioWindow =
      measuredAudio === undefined || measuredAudio.endFrame <= measuredAudio.startFrame
        ? {
            startFrame: span.timelineStartFrame,
            endFrame: span.timelineEndFrame,
          }
        : measuredAudio;
    const segmentCues = cues.filter(
      (cue) => cue.startFrame >= audioWindow.startFrame && cue.startFrame < audioWindow.endFrame,
    );
    // Word-anchored cues stay unresolved while no align artifact exists;
    // count them on their anchored line so a valid pre-run reel reports
    // only the deferred anchor, not missing block, motion or caption.
    const deferredCues: CheckResolvedCue[] = [];
    if (!wordsAvailable) {
      editCues.forEach((cue, cueIndex) => {
        if (cue.at.word !== undefined && cue.at.segment === segment.id) {
          deferredCues.push({
            block: cue.block,
            layer: cue.layer,
            startFrame: span.timelineStartFrame,
            endFrame: span.timelineStartFrame,
            vars: cue.vars ?? {},
            cueIndex,
          });
        }
      });
    }
    const lineCues = [...segmentCues, ...deferredCues].sort(
      (left, right) => left.cueIndex - right.cueIndex,
    );
    const graphicCues = lineCues.filter((cue) => !cueIsCaption(cue, manifests));
    const firstGraphicCue = graphicCues[0];
    const motionComponent = lineCues
      .map((cue) => editCues[cue.cueIndex]?.effects?.[0]?.component)
      .find((component) => component !== undefined);
    // Resolve every sound anchor through the shared cue resolver so
    // segment, frame, seconds and marker anchors all land on a frame.
    const soundCue = effects.find((effect, effectIndex) => {
      if (!wordsAvailable && effect.at.word !== undefined && effect.at.segment === segment.id) {
        return true;
      }
      let anchor: ResolvedCueAnchor;
      try {
        anchor = resolveCueAnchor(effect.at, resolutionContext, effectIndex);
      } catch (error) {
        if (error instanceof CutwrightError) {
          return false;
        }
        throw error;
      }
      if (anchor.segmentId === segment.id) {
        return true;
      }
      return anchor.frame >= audioWindow.startFrame && anchor.frame < audioWindow.endFrame;
    })?.sound;
    const hasCaptionBlock = lineCues.some((cue) => cueIsCaption(cue, manifests));
    const hasCaptionOverrides = (edit.captions?.overrides[segment.id]?.length ?? 0) > 0;
    const layout = segment.shots?.find((shot) => shot.layout !== undefined)?.layout;
    lines.push({
      lineId: segment.id,
      inFrame: span.timelineStartFrame,
      outFrame: span.timelineEndFrame,
      ...(layout === undefined ? {} : { layout }),
      ...(firstGraphicCue === undefined ? {} : { block: firstGraphicCue.block }),
      ...(firstGraphicCue !== undefined &&
      cueVarsOf(editCues[firstGraphicCue.cueIndex]?.vars) !== undefined
        ? { hasBlockVars: true }
        : {}),
      ...(motionComponent === undefined ? {} : { motion: motionComponent }),
      ...(soundCue === undefined ? {} : { soundCue }),
      ...(hasCaptionBlock || hasCaptionOverrides ? { captionOrKinetic: 'caption' } : {}),
    });
    const zoom = segment.shots?.find((shot) => shot.zoom !== undefined)?.zoom;
    zoomLines.push({ lineId: segment.id, ...(zoom === undefined ? {} : { zoom }) });
  }
  return { lines, zoomLines };
}

/**
 * Returns the authored vars record of one cue when it carries at
 * least one key, so a cue that relies only on manifest defaults
 * still reports its missing variable values to the reel guard.
 *
 * @param vars - Authored cue variables, when present.
 * @returns The vars record, or undefined when absent or empty.
 */
function cueVarsOf(
  vars: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> | undefined {
  return vars === undefined || Object.keys(vars).length === 0 ? undefined : vars;
}
