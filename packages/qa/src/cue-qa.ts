import { finding, matchingWords, toFrame } from '@cutroom/core';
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
 * Finding codes are the registered cue QA range: `CR-E6107` for
 * same-layer overlap, `CR-E6108` for crops outside the safe area,
 * and `CR-E6109` for word timing. Frame spans that are not whole,
 * ordered frame ranges report the shared core time code `CR-E1001`
 * at the `runCueQa` boundary (see {@link CUE_INVALID_FRAME_CODE})
 * instead of throwing or passing silently. Anchor, duration, and
 * variable codes live in `@cutroom/graphics`.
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
 * Finding code for a cue or aligned-word frame span that is not a
 * whole, ordered frame range (negative, fractional, non-finite, a
 * cue `endFrame` at or before its `startFrame`, or a word
 * `endFrame` before its `startFrame`; a word may round to a
 * zero-length span). This reuses the registered core time code
 * `CR-E1001` rather than inventing a QA-only code: an invalid frame
 * is a time-value failure wherever it appears.
 */
export const CUE_INVALID_FRAME_CODE = 'CR-E1001' as const;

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
  /**
   * Position of this cue in the edit cue list, as the resolver recorded
   * it. Callers feeding a filtered resolved list (failed cues dropped)
   * set this so findings name the edit cue, not the filtered position.
   */
  cueIndex?: number;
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
  /**
   * Safe area crops must fit inside; defaults to {@link REEL_SAFE_AREA},
   * the Studio cue QA default, so a caller that forgets the option still
   * gets the check instead of a vacuous pass.
   */
  safeArea?: CueQaRect;
  /** Layers on which overlapping cues are allowed. */
  allowOverlappingLayers?: readonly string[];
}

/**
 * Tests whether one value is a usable frame: a whole, finite frame
 * at or after 0. Cue and word frames arrive as plain `number`, so
 * migrated or boundary data can carry negative, fractional, or NaN
 * values that {@link toFrame} would throw on.
 *
 * @param value - Frame value to test.
 * @returns True when the value is a whole frame at or after 0.
 */
function isValidFrameValue(value: number): boolean {
  return Number.isInteger(value) && value >= 0;
}

/**
 * Describes why one frame span is unusable, naming each offending
 * value: either end is not a whole frame at or after 0, or the end
 * is before the start (inverted). Unless `allowEmpty` is set, an
 * end at the start is also a problem: an empty cue span can never
 * overlap-flag or time correctly, so it is reported, not skipped.
 * Aligned words pass `allowEmpty` because a word shorter than one
 * frame legitimately rounds to a zero-length frame span in the
 * migrated reels, while an inverted word span is still invalid.
 *
 * @param startFrame - First frame of the span, inclusive.
 * @param endFrame - First frame after the span, exclusive.
 * @param allowEmpty - Whether endFrame equal to startFrame is usable.
 * @returns One problem phrase per defect, possibly none.
 */
function frameSpanProblems(startFrame: number, endFrame: number, allowEmpty = false): string[] {
  const problems: string[] = [];
  if (!isValidFrameValue(startFrame)) {
    problems.push(`startFrame ${String(startFrame)} is not a whole frame at or after 0`);
  }
  if (!isValidFrameValue(endFrame)) {
    problems.push(`endFrame ${String(endFrame)} is not a whole frame at or after 0`);
  }
  if (
    isValidFrameValue(startFrame) &&
    isValidFrameValue(endFrame) &&
    (allowEmpty ? endFrame < startFrame : endFrame <= startFrame)
  ) {
    problems.push(`endFrame ${String(endFrame)} is not after startFrame ${String(startFrame)}`);
  }
  return problems;
}

/**
 * Builds one cue QA finding at one frame from its registered code,
 * so every QA failure carries the registry docs page. A frame that
 * is not itself a valid frame (the boundary-validation findings)
 * carries no frame location instead of throwing in `toFrame`: the
 * offending values stay in the message and machine-readable data.
 *
 * @param code - One of the `CR-E6107` to `CR-E6109` codes above, or `CR-E1001`.
 * @param message - One sentence, what is wrong, naming the frames.
 * @param hint - One sentence, the exact fix.
 * @param frame - Frame the failure sits on, when that frame is valid.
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
  return finding(code, {
    message,
    hint,
    ...(isValidFrameValue(frame) ? { location: { frame: toFrame(frame) } } : {}),
    data,
  });
}

/**
 * Names one cue in a finding: its edit-list position when the caller
 * set `cueIndex` (a filtered resolved list drops failed cues, so the
 * array position would mislabel every later cue), else its position
 * in the list handed to QA.
 *
 * @param cue - Cue being reported.
 * @param fallbackIndex - Position of the cue in the QA input list.
 * @returns The cue index findings should carry.
 */
function cueLabel(cue: CueQaCue, fallbackIndex: number): number {
  return cue.cueIndex ?? fallbackIndex;
}

/**
 * Validates cue and word frame spans plus word-anchor facts at the
 * `runCueQa` boundary, where plain-`number` frames from migrated or
 * boundary data first arrive. An invalid span reports `CR-E1001`
 * (never a `toFrame` throw aborting the whole result, and never a
 * silent NaN pass), a word anchor missing its word, segment, or a
 * usable occurrence reports `CR-E6109`; a cue with an invalid span
 * is then excluded from the remaining checks so one bad span cannot
 * mask or duplicate findings on its neighbours. Valid cues get
 * their position pinned as `cueIndex`, so filtering an invalid cue
 * out never relabels the cues behind it.
 *
 * @param cues - Resolved cues in caller order.
 * @param words - Aligned words on the timeline, when supplied.
 * @returns The boundary findings, plus the cues and words the
 *   remaining checks may trust.
 */
function boundaryValidation(
  cues: readonly CueQaCue[],
  words: readonly CueQaWord[] | undefined,
): { findings: Finding[]; validCues: CueQaCue[]; validWords: CueQaWord[] | undefined } {
  const findings: Finding[] = [];
  let validWords: CueQaWord[] | undefined;
  if (words !== undefined) {
    validWords = [];
    for (const word of words) {
      const problems = frameSpanProblems(word.startFrame, word.endFrame, true);
      if (problems.length === 0) {
        validWords.push(word);
        continue;
      }
      findings.push(
        qaFinding(
          CUE_INVALID_FRAME_CODE,
          `Word '${word.text}' in segment '${word.segmentId}' has an invalid frame span: ${problems.join('; ')}.`,
          'Fix the aligned word frames to a whole, ordered frame span.',
          word.startFrame,
          {
            segmentId: word.segmentId,
            word: word.text,
            startFrame: word.startFrame,
            endFrame: word.endFrame,
          },
        ),
      );
    }
  }
  const validCues: CueQaCue[] = [];
  cues.forEach((cue, cueIndex) => {
    const label = cueLabel(cue, cueIndex);
    const spanProblems = frameSpanProblems(cue.startFrame, cue.endFrame);
    if (spanProblems.length > 0) {
      findings.push(
        qaFinding(
          CUE_INVALID_FRAME_CODE,
          `Cue ${String(label)} of block '${cue.block}' has an invalid frame span: ${spanProblems.join('; ')}.`,
          'Fix the cue frames to a whole, ordered frame span with endFrame after startFrame.',
          cue.startFrame,
          {
            block: cue.block,
            cueIndex: label,
            startFrame: cue.startFrame,
            endFrame: cue.endFrame,
          },
        ),
      );
    }
    if (cue.anchor.kind === 'word') {
      const anchorProblems: string[] = [];
      if (cue.anchor.word === undefined || cue.anchor.word === '') {
        anchorProblems.push('the word anchor names no word');
      }
      if (cue.anchor.segmentId === undefined || cue.anchor.segmentId === '') {
        anchorProblems.push('the word anchor names no segment');
      }
      if (
        cue.anchor.occurrence !== undefined &&
        (!Number.isInteger(cue.anchor.occurrence) || cue.anchor.occurrence < 0)
      ) {
        anchorProblems.push(
          `occurrence ${String(cue.anchor.occurrence)} is not a whole number at or after 0`,
        );
      }
      if (anchorProblems.length > 0) {
        findings.push(
          qaFinding(
            CUE_WORD_TIMING_CODE,
            `Cue ${String(label)} of block '${cue.block}' has an incomplete word anchor: ${anchorProblems.join('; ')}.`,
            'Give the word anchor the spoken word and the segment that speaks it.',
            cue.startFrame,
            {
              block: cue.block,
              cueIndex: label,
              segmentId: cue.anchor.segmentId,
              word: cue.anchor.word,
              occurrence: cue.anchor.occurrence,
              actualFrame: cue.startFrame,
            },
          ),
        );
      }
    }
    if (spanProblems.length === 0) {
      validCues.push({ ...cue, cueIndex: label });
    }
  });
  return { findings, validCues, validWords };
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
    // Incomplete word anchors (missing word, segment, or a usable
    // occurrence) were already reported by boundaryValidation, so
    // timing skips them instead of reporting the same cue twice.
    if (
      cue.anchor.kind !== 'word' ||
      cue.anchor.word === undefined ||
      cue.anchor.segmentId === undefined ||
      (cue.anchor.occurrence !== undefined &&
        (!Number.isInteger(cue.anchor.occurrence) || cue.anchor.occurrence < 0))
    ) {
      return;
    }
    const occurrence = cue.anchor.occurrence ?? 0;
    const matches = matchingWords(words, cue.anchor.segmentId, cue.anchor.word);
    const label = cueLabel(cue, cueIndex);
    const word = matches[occurrence];
    if (word === undefined) {
      findings.push(
        qaFinding(
          CUE_WORD_TIMING_CODE,
          `Cue ${String(label)} of block '${cue.block}' anchors to word '${cue.anchor.word}' occurrence ${String(occurrence)} in segment '${cue.anchor.segmentId}', which the timeline never speaks.`,
          `Anchor the cue to a word segment '${cue.anchor.segmentId}' actually speaks, or fix its occurrence index.`,
          cue.startFrame,
          {
            block: cue.block,
            cueIndex: label,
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
          `Cue ${String(label)} of block '${cue.block}' starts at frame ${String(cue.startFrame)}, ${String(deltaFrames)} frames from its word '${cue.anchor.word}' at frame ${String(word.startFrame)}.`,
          `Move the cue start to frame ${String(word.startFrame)} (within one frame of it).`,
          cue.startFrame,
          {
            block: cue.block,
            cueIndex: label,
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
    layerCues.push({ cue, cueIndex: cueLabel(cue, cueIndex) });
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
  // A zero, negative, or non-finite size is an empty or inverted rect,
  // never a crop inside anything: Studio's Rect.from_raw rejects
  // non-positive sizes, and QA reports the same shapes as findings
  // instead of letting them pass vacuously.
  if (
    !Number.isFinite(crop.x) ||
    !Number.isFinite(crop.y) ||
    !Number.isFinite(crop.width) ||
    !Number.isFinite(crop.height) ||
    crop.width <= 0 ||
    crop.height <= 0
  ) {
    return false;
  }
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
    const label = cueLabel(cue, cueIndex);
    findings.push(
      qaFinding(
        CUE_SAFE_AREA_CODE,
        `Cue ${String(label)} of block '${cue.block}' crops to (${String(cue.crop.x)}, ${String(cue.crop.y)}, ${String(cue.crop.width)}, ${String(cue.crop.height)}), outside the safe area (${String(safeArea.x)}, ${String(safeArea.y)}, ${String(safeArea.width)}, ${String(safeArea.height)}).`,
        'Move or shrink the cue crop so it fits inside the safe area.',
        cue.startFrame,
        {
          block: cue.block,
          cueIndex: label,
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
 * (boundary frame and anchor validation, then word timing, then
 * overlap, then safe area), each group in its own deterministic
 * order. An empty result is a pass: migrated reel cue sets must
 * come back with no findings. Frame spans are validated at this
 * boundary and reported as `CR-E1001` findings, so invalid frames
 * never throw out of QA or pass silently; cues with an invalid span
 * are excluded from the later checks, which still run on the rest.
 *
 * @param cues - Resolved cues to check, with anchor facts and crops.
 * @param options - Words, safe area, and overlap-allowed layers.
 * @returns Every QA finding, possibly none.
 */
export function runCueQa(cues: readonly CueQaCue[], options: CueQaOptions = {}): Finding[] {
  const boundary = boundaryValidation(cues, options.words);
  const findings: Finding[] = [...boundary.findings];
  const validCues = boundary.validCues;
  if (options.words !== undefined) {
    findings.push(...wordTimingFindings(validCues, boundary.validWords ?? []));
  }
  findings.push(...overlapFindings(validCues, options.allowOverlappingLayers ?? []));
  // The safe-area check always runs (Studio's run_qa defaults it the
  // same way): omitting the option must not turn QA into a vacuous pass.
  findings.push(...safeAreaFindings(validCues, options.safeArea ?? REEL_SAFE_AREA));
  return findings;
}
