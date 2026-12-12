import { toFrame } from '@cutroom/core';
import type { Finding } from '@cutroom/core';

/**
 * Cue QA (task P5.03): the frame-exact checks the Studio series cue
 * list QA ran (`system/studio/tools/cues.py`, playbook 2026-11-06
 * anchor lessons), ported to resolved Cutroom cues. Word-anchored
 * cues must land within one frame of their spoken word, cues on one
 * layer must not overlap unless the layer allows it, and a cue crop
 * must stay inside the export safe area. Every failure is a finding
 * with the offending frame, so a seeded fault names the exact frame
 * a cue writer has to move.
 *
 * Finding codes are built directly instead of through the registry
 * helper because `packages/core/src/findings/registry.ts` does not
 * register the graphics cue range yet (the same local pattern as the
 * media filter errors): `CR-E6107` to `CR-E6109` keep one meaning
 * each until the root registers them with docs pages.
 *
 * File-size reason (quality section 1): the three checks stay
 * together because they share the finding builder, the cue shape,
 * and the check ordering callers report in; a fourth check would
 * only thread the same options through a new module.
 */

/**
 * Finding code for two cues overlapping on one layer that does not
 * allow overlap.
 */
export const CUE_OVERLAP_CODE = 'CR-E6107' as const;

/**
 * Finding code for a cue crop reaching outside the safe area.
 */
export const CUE_SAFE_AREA_CODE = 'CR-E6108' as const;

/**
 * Finding code for a word-anchored cue landing more than one frame
 * from its spoken word, or naming a word the timeline never speaks.
 */
export const CUE_WORD_TIMING_CODE = 'CR-E6109' as const;

/**
 * An axis-aligned rectangle in composition pixels: `x` and `y` are
 * the top-left corner, `width` and `height` the size.
 */
export interface CueQaRect {
  /** Left edge in pixels. */
  x: number;
  /** Top edge in pixels. */
  y: number;
  /** Width in pixels. */
  width: number;
  /** Height in pixels. */
  height: number;
}

/**
 * The 9:16 reel safe area from the Studio cue QA defaults
 * (`DEFAULT_SAFE_AREA` in `system/studio/tools/cues.py`): it keeps
 * graphics clear of the top status bar, the bottom captions, and
 * the side action rail on a 1080 by 1920 export.
 */
export const REEL_SAFE_AREA: CueQaRect = Object.freeze({
  x: 60,
  y: 240,
  width: 960,
  height: 1380,
});

/**
 * One spoken word in frame space, as the QA caller holds it from the
 * resolved timeline. Word timing compares cue starts against these
 * frames exactly as aligned, with no normalisation.
 */
export interface CueQaWord {
  /** Segment the word was spoken in, such as `L04`. */
  segmentId: string;
  /** Word text exactly as spoken. */
  text: string;
  /** First frame of the word, inclusive. */
  startFrame: number;
  /** First frame after the word, exclusive. */
  endFrame: number;
}

/**
 * The anchor facts cue QA checks a resolved cue against. `kind`
 * mirrors the resolver kinds (`word`, `segment`, `frame`, `marker`);
 * only `word` anchors take part in the timing check.
 */
export interface CueQaAnchor {
  /** Anchor kind the cue landed through. */
  kind: string;
  /** Segment the anchor names, for word and segment anchors. */
  segmentId?: string;
  /** Spoken word the anchor landed on, for a word anchor. */
  word?: string;
  /** Occurrence of a repeated word, for a word anchor. */
  occurrence?: number;
}

/**
 * One resolved cue as cue QA sees it: the frame span the resolver
 * produced, its anchor facts, and its crop when the caller measured
 * one (the frozen cue schema carries no crop, so the generator or a
 * migrated cue set supplies it).
 */
export interface CueQaCue {
  /** Block manifest name, as written in the edit. */
  block: string;
  /** Graphics layer the cue renders on, such as `back`. */
  layer: string;
  /** First frame of the cue, inclusive. */
  startFrame: number;
  /** First frame after the cue, exclusive. */
  endFrame: number;
  /** Anchor facts the timing check resolves the word against. */
  anchor: CueQaAnchor;
  /** Crop rectangle in composition pixels, when measured. */
  crop?: CueQaRect;
}

/**
 * Options for {@link runCueQa}: the aligned words for the timing
 * check, the safe area crops must stay inside, and layers whose
 * cues may overlap by design (for example a wall layer under
 * captions).
 */
export interface CueQaOptions {
  /** Aligned words timing is checked against; without them the check is skipped. */
  words?: readonly CueQaWord[];
  /** Safe area crops must fit inside; without it the check is skipped. */
  safeArea?: CueQaRect;
  /** Layers on which overlapping cues are allowed. */
  allowOverlappingLayers?: readonly string[];
}

/**
 * Builds one cue QA finding at one frame.
 *
 * @param code - One of the `CR-E6107` to `CR-E6109` codes above.
 * @param message - One sentence, what is wrong, naming the frames.
 * @param hint - One sentence, the exact fix.
 * @param frame - Frame the failure sits on.
 * @param data - Machine-readable detail for tooling.
 * @returns The finding.
 */
function qaFinding(
  code: string,
  message: string,
  hint: string,
  frame: number,
  data: Record<string, unknown>,
): Finding {
  return {
    code,
    severity: 'error',
    message,
    hint,
    location: { frame: toFrame(frame) },
    data,
  };
}

/**
 * Checks every word-anchored cue against its spoken word: the cue
 * must start within one frame of the word start for the requested
 * occurrence, because anything wider reads as the graphic arriving
 * on the wrong syllable (the 2026-11-06 anchor lesson).
 *
 * @param cues - Resolved cues in caller order.
 * @param words - Aligned words on the timeline.
 * @returns One timing finding per offending cue, in cue order.
 */
function wordTimingFindings(cues: readonly CueQaCue[], words: readonly CueQaWord[]): Finding[] {
  const findings: Finding[] = [];
  cues.forEach((cue, cueIndex) => {
    if (
      cue.anchor.kind !== 'word' ||
      cue.anchor.word === undefined ||
      cue.anchor.segmentId === undefined
    ) {
      return;
    }
    const occurrence = cue.anchor.occurrence ?? 0;
    const matches = words.filter(
      (word) => word.segmentId === cue.anchor.segmentId && word.text === cue.anchor.word,
    );
    const word = matches[occurrence];
    if (word === undefined) {
      findings.push(
        qaFinding(
          CUE_WORD_TIMING_CODE,
          `Cue ${String(cueIndex)} of block '${cue.block}' anchors to word '${cue.anchor.word}' occurrence ${String(occurrence)} in segment '${cue.anchor.segmentId}', which the timeline never speaks.`,
          `Anchor the cue to a word segment '${cue.anchor.segmentId}' actually speaks, or fix its occurrence index.`,
          cue.startFrame,
          {
            block: cue.block,
            cueIndex,
            segmentId: cue.anchor.segmentId,
            word: cue.anchor.word,
            occurrence,
            actualFrame: cue.startFrame,
          },
        ),
      );
      return;
    }
    const deltaFrames = Math.abs(cue.startFrame - word.startFrame);
    if (deltaFrames > 1) {
      findings.push(
        qaFinding(
          CUE_WORD_TIMING_CODE,
          `Cue ${String(cueIndex)} of block '${cue.block}' starts at frame ${String(cue.startFrame)}, ${String(deltaFrames)} frames from its word '${cue.anchor.word}' at frame ${String(word.startFrame)}.`,
          `Move the cue start to frame ${String(word.startFrame)} (within one frame of it).`,
          cue.startFrame,
          {
            block: cue.block,
            cueIndex,
            segmentId: cue.anchor.segmentId,
            word: cue.anchor.word,
            occurrence,
            expectedFrame: word.startFrame,
            actualFrame: cue.startFrame,
            deltaFrames,
          },
        ),
      );
    }
  });
  return findings;
}

/**
 * Checks cues on each layer for frame overlap. Spans are half-open,
 * so a cue starting exactly where another ends only touches and
 * passes; layers the caller allows to overlap are skipped entirely.
 * Pairs come out in timeline order because the sweep sorts by start
 * frame first, so lint output never depends on cue list order.
 *
 * @param cues - Resolved cues in caller order.
 * @param allowOverlappingLayers - Layers whose cues may overlap.
 * @returns One overlap finding per overlapping pair.
 */
function overlapFindings(
  cues: readonly CueQaCue[],
  allowOverlappingLayers: readonly string[],
): Finding[] {
  const findings: Finding[] = [];
  const allowedLayers = new Set(allowOverlappingLayers);
  const cuesByLayer = new Map<string, { cue: CueQaCue; cueIndex: number }[]>();
  cues.forEach((cue, cueIndex) => {
    if (allowedLayers.has(cue.layer)) {
      return;
    }
    const layerCues = cuesByLayer.get(cue.layer) ?? [];
    layerCues.push({ cue, cueIndex });
    cuesByLayer.set(cue.layer, layerCues);
  });
  for (const [layer, layerCues] of cuesByLayer) {
    const ordered = [...layerCues].sort(
      (left, right) =>
        left.cue.startFrame - right.cue.startFrame || left.cue.endFrame - right.cue.endFrame,
    );
    for (let leftIndex = 0; leftIndex < ordered.length; leftIndex += 1) {
      const left = ordered[leftIndex];
      if (left === undefined) {
        continue;
      }
      for (let rightIndex = leftIndex + 1; rightIndex < ordered.length; rightIndex += 1) {
        const right = ordered[rightIndex];
        if (right === undefined) {
          continue;
        }
        // Sorted by start frame, so once a cue starts at or after
        // this cue ends, no later cue can overlap it either.
        if (right.cue.startFrame >= left.cue.endFrame) {
          break;
        }
        const overlapStartFrame = Math.max(left.cue.startFrame, right.cue.startFrame);
        const overlapEndFrame = Math.min(left.cue.endFrame, right.cue.endFrame);
        if (overlapStartFrame < overlapEndFrame) {
          findings.push(
            qaFinding(
              CUE_OVERLAP_CODE,
              `Cues ${String(left.cueIndex)} and ${String(right.cueIndex)} overlap on layer '${layer}' from frame ${String(overlapStartFrame)} to ${String(overlapEndFrame)}.`,
              `Move one cue so the layer '${layer}' cues no longer share frames, or allow overlap on that layer.`,
              overlapStartFrame,
              {
                layer,
                cueIndexes: [left.cueIndex, right.cueIndex],
                blocks: [left.cue.block, right.cue.block],
                overlapStartFrame,
                overlapEndFrame,
              },
            ),
          );
        }
      }
    }
  }
  return findings;
}

/**
 * Tests whether one crop rectangle fits completely inside the safe
 * area, edges included.
 *
 * @param crop - Crop to test.
 * @param safeArea - Safe area it must stay inside.
 * @returns True when every crop edge is inside the safe area.
 */
function cropInsideSafeArea(crop: CueQaRect, safeArea: CueQaRect): boolean {
  return (
    crop.x >= safeArea.x &&
    crop.y >= safeArea.y &&
    crop.x + crop.width <= safeArea.x + safeArea.width &&
    crop.y + crop.height <= safeArea.y + safeArea.height
  );
}

/**
 * Checks every measured cue crop against the safe area.
 *
 * @param cues - Resolved cues in caller order.
 * @param safeArea - Safe area crops must fit inside.
 * @returns One safe-area finding per offending cue, in cue order.
 */
function safeAreaFindings(cues: readonly CueQaCue[], safeArea: CueQaRect): Finding[] {
  const findings: Finding[] = [];
  cues.forEach((cue, cueIndex) => {
    if (cue.crop === undefined || cropInsideSafeArea(cue.crop, safeArea)) {
      return;
    }
    findings.push(
      qaFinding(
        CUE_SAFE_AREA_CODE,
        `Cue ${String(cueIndex)} of block '${cue.block}' crops to (${String(cue.crop.x)}, ${String(cue.crop.y)}, ${String(cue.crop.width)}, ${String(cue.crop.height)}), outside the safe area (${String(safeArea.x)}, ${String(safeArea.y)}, ${String(safeArea.width)}, ${String(safeArea.height)}).`,
        'Move or shrink the cue crop so it fits inside the safe area.',
        cue.startFrame,
        {
          block: cue.block,
          cueIndex,
          crop: cue.crop,
          safeArea,
          startFrame: cue.startFrame,
          endFrame: cue.endFrame,
        },
      ),
    );
  });
  return findings;
}

/**
 * Runs every cue QA check and returns all findings grouped by check
 * (word timing, then overlap, then safe area), each group in its own
 * deterministic order. An empty result is a pass: migrated reel cue
 * sets must come back with no findings.
 *
 * @param cues - Resolved cues to check, with anchor facts and crops.
 * @param options - Words, safe area, and overlap-allowed layers.
 * @returns Every QA finding, possibly none.
 */
export function runCueQa(cues: readonly CueQaCue[], options: CueQaOptions = {}): Finding[] {
  const findings: Finding[] = [];
  if (options.words !== undefined) {
    findings.push(...wordTimingFindings(cues, options.words));
  }
  findings.push(...overlapFindings(cues, options.allowOverlappingLayers ?? []));
  if (options.safeArea !== undefined) {
    findings.push(...safeAreaFindings(cues, options.safeArea));
  }
  return findings;
}
