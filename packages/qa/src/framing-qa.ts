import { finding, toFrame } from '@cutwright/core';
import type { Finding } from '@cutwright/core';

import type { CheckRect } from './check/types.js';

/**
 * Framing QA (task P7.13, R-24 lessons of 2026-12-16): pure visual and
 * layout guards over measured facts the render pipeline already
 * produces (block boxes, matte alpha, head track rows, motion samples,
 * caption and transcript text). Each guard returns registered
 * `CR-E77xx` findings with the frame and selector the reviewer needs,
 * so `cutwright check` and future snapshot wiring share one vocabulary
 * instead of restating thresholds per caller.
 *
 * File-size reason (quality section 1): the guards share one rect,
 * frame and finding vocabulary and one threshold table; splitting
 * them would duplicate those types and helpers across modules. The
 * thresholds are the R-24 lesson values named at each constant.
 */

/** Finding code for a block overlapping the person matte above alpha 0.1. */
export const MATTE_ALPHA_OVERLAP_CODE = 'CR-E7710' as const;
/** Finding code for two labels overlapping each other. */
export const LABEL_LABEL_OVERLAP_CODE = 'CR-E7711' as const;
/** Finding code for a label overlapping a panel or shape. */
export const LABEL_PANEL_OVERLAP_CODE = 'CR-E7712' as const;
/** Finding code for label text under 36 px. */
export const LABEL_SIZE_CODE = 'CR-E7713' as const;
/** Finding code for panel text under 32 px. */
export const PANEL_SIZE_CODE = 'CR-E7714' as const;
/** Finding code for a graphic band filling under half its safe zone. */
export const SAFE_ZONE_FILL_CODE = 'CR-E7715' as const;
/** Finding code for a caption closer than 30 px under the lower lip. */
export const LIP_CAPTION_GAP_CODE = 'CR-E7716' as const;
/** Finding code for a panel closer than 40 px above the head top. */
export const HEAD_PANEL_GAP_CODE = 'CR-E7717' as const;
/** Finding code for one layout measured at two matte scales. */
export const MATTE_SCALE_CODE = 'CR-E7718' as const;
/** Finding code for more than one background treatment in one reel. */
export const BACKGROUND_TREATMENT_CODE = 'CR-E7719' as const;
/** Finding code for consecutive takes punched in by the same zoom. */
export const SAME_ZOOM_SPLICE_CODE = 'CR-E7720' as const;
/** Finding code for frame 0 rendered below full scale. */
export const FIRST_FRAME_SCALE_CODE = 'CR-E7721' as const;
/** Finding code for a static hold longer than 3 seconds. */
export const STATIC_HOLD_CODE = 'CR-E7722' as const;
/** Finding code for motion whose jerk spikes past the guard threshold. */
export const MOTION_JERK_CODE = 'CR-E7723' as const;
/** Finding code for a caption number the transcript never speaks. */
export const UNSPOKEN_NUMBER_CODE = 'CR-E7724' as const;
/** Finding code for a cue starting inside the last 150 ms before a cut. */
export const CUE_BEFORE_CUT_CODE = 'CR-E7725' as const;
/** Finding code for captions that highlight no word anywhere in the reel. */
export const CAPTION_HIGHLIGHTS_CODE = 'CR-E7726' as const;
/** Finding code for a picture layer following audio outside its picture window. */
export const LAYER_FOLLOWS_PICTURE_CODE = 'CR-E7727' as const;

/** Matte alpha share a block may cover before it counts as over the person (R-24). */
const MATTE_ALPHA_LIMIT = 0.1;
/** Smallest readable label text in composition pixels (R-24). */
const MIN_LABEL_FONT_PX = 36;
/** Smallest readable panel text in composition pixels (R-24). */
const MIN_PANEL_FONT_PX = 32;
/** Smallest graphic-band share of its safe zone (R-24). */
const MIN_SAFE_ZONE_FILL = 0.5;
/** Smallest gap from lower lip to caption top in pixels (R-24). */
const MIN_LIP_CAPTION_GAP_PX = 30;
/** Smallest gap from panel bottom to head top in pixels (R-24). */
const MIN_HEAD_PANEL_GAP_PX = 40;
/** Longest allowed static hold in seconds before the picture must move (R-24). */
const MAX_STATIC_HOLD_SECONDS = 3;
/**
 * Largest allowed jerk (change of acceleration) in pixels per frame
 * cubed. Eased quadratic motion has constant acceleration and zero
 * jerk at any speed; a teleport-then-stop sample spikes past this.
 */
const MAX_MOTION_JERK = 25;
/** Cue start window before a cut that leaves no readable hold (R-24). */
const CUE_BEFORE_CUT_MS = 150;

/**
 * Builds one framing finding at one frame with an optional selector.
 *
 * @param code - Registered framing code.
 * @param frame - Timeline frame the fault shows on.
 * @param selector - Element selector, when the fault names an element.
 * @param message - One sentence naming what is wrong.
 * @param hint - One sentence naming the exact fix.
 * @param data - Machine-readable detail for tooling.
 * @returns The finding.
 */
function framingFinding(
  code: string,
  frame: number,
  selector: string | undefined,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): Finding {
  return finding(code, {
    message,
    hint,
    location: {
      frame: toFrame(Math.max(0, frame)),
      ...(selector === undefined ? {} : { selector }),
    },
    data: { frame, ...(selector === undefined ? {} : { selector }), ...data },
  });
}

/**
 * Tests whether two rectangles share a positive area. Touching edges
 * share no pixels and pass, matching the page overlap audits.
 *
 * @param first - First rectangle.
 * @param second - Second rectangle.
 * @returns True when the boxes overlap with positive area.
 */
function rectsOverlap(first: CheckRect, second: CheckRect): boolean {
  const overlapWidth =
    Math.min(first.x + first.width, second.x + second.width) - Math.max(first.x, second.x);
  const overlapHeight =
    Math.min(first.y + first.height, second.y + second.height) - Math.max(first.y, second.y);
  return overlapWidth > 0 && overlapHeight > 0;
}

/**
 * Input to {@link auditMatteAlphaOverlap}.
 */
export interface MatteAlphaOverlapInput {
  /** Timeline frame the block shows on. */
  frame: number;
  /** Block selector as the page audit recorded it. */
  selector: string;
  /** Block bounding box in composition pixels. */
  rect: CheckRect;
  /** Share of the block box covered by person matte alpha, 0 to 1. */
  matteAlphaFraction: number;
}

/**
 * Fails a block whose box covers the person matte beyond alpha 0.1:
 * graphics over the face or hands read as pasted on, so the block
 * must move clear of the person.
 *
 * @param input - Block box and its measured matte coverage.
 * @returns One finding when coverage exceeds 0.1, else none.
 */
export function auditMatteAlphaOverlap(input: MatteAlphaOverlapInput): Finding[] {
  if (input.matteAlphaFraction <= MATTE_ALPHA_LIMIT) {
    return [];
  }
  return [
    framingFinding(
      MATTE_ALPHA_OVERLAP_CODE,
      input.frame,
      input.selector,
      `${input.selector} covers the person matte at ${String(input.matteAlphaFraction)} alpha share, above the ${String(MATTE_ALPHA_LIMIT)} limit.`,
      `Move ${input.selector} clear of the person so its box covers at most ${String(MATTE_ALPHA_LIMIT)} of the matte.`,
      { rect: input.rect, matteAlphaFraction: input.matteAlphaFraction },
    ),
  ];
}

/**
 * One labelled box at one frame.
 */
export interface LabelBox {
  /** Element selector. */
  selector: string;
  /** Bounding box in composition pixels. */
  rect: CheckRect;
  /** Selector of the panel ancestor this label sits on, when any. */
  parentPanelSelector?: string;
}

/**
 * Input to {@link auditLabelOverlaps}.
 */
export interface LabelOverlapsInput {
  /** Timeline frame both box sets were measured on. */
  frame: number;
  /** Label boxes. */
  labels: readonly LabelBox[];
  /** Panel and shape boxes labels must not cross. */
  shapes: readonly LabelBox[];
}

/**
 * Fails label-label overlaps and label-over-panel overlaps at one
 * frame, each under its own code so a report can tell a colliding
 * label pair from a label straying onto a panel.
 *
 * @param input - Frame, label boxes and shape boxes.
 * @returns One finding per overlapping pair, label pairs first.
 */
export function auditLabelOverlaps(input: LabelOverlapsInput): Finding[] {
  const findings: Finding[] = [];
  for (let leftIndex = 0; leftIndex < input.labels.length; leftIndex += 1) {
    const left = input.labels[leftIndex];
    if (left === undefined) {
      continue;
    }
    for (let rightIndex = leftIndex + 1; rightIndex < input.labels.length; rightIndex += 1) {
      const right = input.labels[rightIndex];
      if (right === undefined || !rectsOverlap(left.rect, right.rect)) {
        continue;
      }
      findings.push(
        framingFinding(
          LABEL_LABEL_OVERLAP_CODE,
          input.frame,
          left.selector,
          `Labels ${left.selector} and ${right.selector} overlap at frame ${String(input.frame)}.`,
          `Move one label so ${left.selector} and ${right.selector} no longer share pixels.`,
          { otherSelector: right.selector, rect: left.rect, otherRect: right.rect },
        ),
      );
    }
    for (const shape of input.shapes) {
      // A label chip inside a card is composed on that panel by design;
      // only overlap with another panel or shape reads as a collision.
      if (shape.selector === left.parentPanelSelector) {
        continue;
      }
      if (!rectsOverlap(left.rect, shape.rect)) {
        continue;
      }
      findings.push(
        framingFinding(
          LABEL_PANEL_OVERLAP_CODE,
          input.frame,
          left.selector,
          `Label ${left.selector} overlaps panel ${shape.selector} at frame ${String(input.frame)}.`,
          `Move ${left.selector} off ${shape.selector}, or move the panel clear of the label.`,
          { otherSelector: shape.selector, rect: left.rect, otherRect: shape.rect },
        ),
      );
    }
  }
  return findings;
}

/**
 * One text element whose font size the framing guard measures.
 */
export interface LabelSizeInput {
  /** Element selector. */
  selector: string;
  /** Whether it is a free label or panel body text. */
  kind: 'label' | 'panel';
  /** Computed font size in composition pixels. */
  fontSizePx: number;
}

/**
 * Fails label text under 36 px and panel text under 32 px, the R-24
 * readability floors for a phone-sized reel frame.
 *
 * @param input - Frame and measured text elements.
 * @returns One finding per undersized element, in input order.
 */
export function auditLabelSizes(input: {
  frame: number;
  labels: readonly LabelSizeInput[];
}): Finding[] {
  const findings: Finding[] = [];
  for (const label of input.labels) {
    const minimum = label.kind === 'label' ? MIN_LABEL_FONT_PX : MIN_PANEL_FONT_PX;
    if (label.fontSizePx >= minimum) {
      continue;
    }
    findings.push(
      framingFinding(
        label.kind === 'label' ? LABEL_SIZE_CODE : PANEL_SIZE_CODE,
        input.frame,
        label.selector,
        `${label.selector} text is ${String(label.fontSizePx)}px, below the ${String(minimum)}px minimum for ${label.kind} text.`,
        `Raise ${label.selector} to at least ${String(minimum)}px, or shorten its text so the larger size fits.`,
        { fontSizePx: label.fontSizePx, kind: label.kind, minimumPx: minimum },
      ),
    );
  }
  return findings;
}

/**
 * Input to {@link auditSafeZoneFill}.
 */
export interface SafeZoneFillInput {
  /** Timeline frame the band was measured on. */
  frame: number;
  /** Safe zone rectangle the graphic band must fill. */
  safeZone: CheckRect;
  /** Graphic band rectangles that sit inside the safe zone. */
  bandRects: readonly CheckRect[];
}

/**
 * Fails a graphic band that fills under half of its safe zone: a
 * small sticker in a large safe band wastes the frame the zone
 * reserves for graphics.
 *
 * @param input - Frame, safe zone and band rectangles.
 * @returns One finding when the clipped fill share is under 0.5.
 */
export function auditSafeZoneFill(input: SafeZoneFillInput): Finding[] {
  const safeArea = input.safeZone.width * input.safeZone.height;
  if (safeArea <= 0) {
    return [];
  }
  // Clip each band to the safe zone first so paint outside the zone
  // cannot inflate the fill share past what the viewer receives.
  let filledArea = 0;
  for (const rect of input.bandRects) {
    const overlapWidth =
      Math.min(rect.x + rect.width, input.safeZone.x + input.safeZone.width) -
      Math.max(rect.x, input.safeZone.x);
    const overlapHeight =
      Math.min(rect.y + rect.height, input.safeZone.y + input.safeZone.height) -
      Math.max(rect.y, input.safeZone.y);
    if (overlapWidth > 0 && overlapHeight > 0) {
      filledArea += overlapWidth * overlapHeight;
    }
  }
  const fillFraction = Math.min(1, filledArea / safeArea);
  if (fillFraction >= MIN_SAFE_ZONE_FILL) {
    return [];
  }
  return [
    framingFinding(
      SAFE_ZONE_FILL_CODE,
      input.frame,
      undefined,
      `The graphic band fills ${String(Math.round(fillFraction * 100))}% of its safe zone, below the ${String(MIN_SAFE_ZONE_FILL * 100)}% minimum.`,
      'Widen or lengthen the graphic band so it fills at least half of its safe zone.',
      { fillFraction, safeZone: input.safeZone },
    ),
  ];
}

/**
 * One head-track row measured at one frame.
 */
export interface HeadTrackRow {
  /** Timeline frame of the measurement. */
  frame: number;
  /** Lower lip y in composition pixels. */
  lowerLipY: number;
  /** Caption top y in composition pixels, when a caption shows. */
  captionTopY?: number;
  /** Head top y in composition pixels. */
  headTopY: number;
  /** Panel bottom y in composition pixels, when a panel shows. */
  panelBottomY?: number;
}

/**
 * Fails captions closer than 30 px under the lower lip and panels
 * closer than 40 px above the head top. A gap is only judged on
 * frames where the caption or panel actually shows, so bare talking
 * frames never report a gap to nothing.
 *
 * @param rows - Head-track rows in frame order.
 * @returns One finding per too-small gap, lip findings before head findings per row.
 */
export function auditHeadTrackGaps(rows: readonly HeadTrackRow[]): Finding[] {
  const findings: Finding[] = [];
  for (const row of rows) {
    if (row.captionTopY !== undefined) {
      const lipGapPx = row.captionTopY - row.lowerLipY;
      if (lipGapPx < MIN_LIP_CAPTION_GAP_PX) {
        findings.push(
          framingFinding(
            LIP_CAPTION_GAP_CODE,
            row.frame,
            undefined,
            `Caption sits ${String(lipGapPx)}px under the lower lip at frame ${String(row.frame)}, below the ${String(MIN_LIP_CAPTION_GAP_PX)}px minimum.`,
            `Move the caption down so it starts at least ${String(MIN_LIP_CAPTION_GAP_PX)}px below the lower lip.`,
            { lowerLipY: row.lowerLipY, captionTopY: row.captionTopY, gapPx: lipGapPx },
          ),
        );
      }
    }
    if (row.panelBottomY !== undefined) {
      const headGapPx = row.headTopY - row.panelBottomY;
      if (headGapPx < MIN_HEAD_PANEL_GAP_PX) {
        findings.push(
          framingFinding(
            HEAD_PANEL_GAP_CODE,
            row.frame,
            undefined,
            `Panel sits ${String(headGapPx)}px above the head top at frame ${String(row.frame)}, below the ${String(MIN_HEAD_PANEL_GAP_PX)}px minimum.`,
            `Move the panel up so it ends at least ${String(MIN_HEAD_PANEL_GAP_PX)}px above the head top.`,
            { headTopY: row.headTopY, panelBottomY: row.panelBottomY, gapPx: headGapPx },
          ),
        );
      }
    }
  }
  return findings;
}

/**
 * One matte-scale measurement for one layout.
 */
export interface MatteScaleSample {
  /** Layout id the sample belongs to, such as `F`. */
  layoutId: string;
  /** Matte scale measured for that layout. */
  matteScale: number;
}

/**
 * Fails a layout measured at two matte scales in one reel: the
 * person must not change size between shots of the same layout, or
 * every cut pops.
 *
 * @param samples - Matte-scale samples in measurement order.
 * @returns One finding per layout with conflicting scales.
 */
export function auditSingleMatteScalePerLayout(samples: readonly MatteScaleSample[]): Finding[] {
  const findings: Finding[] = [];
  const scaleByLayout = new Map<string, number>();
  const reported = new Set<string>();
  for (const sample of samples) {
    const known = scaleByLayout.get(sample.layoutId);
    if (known === undefined) {
      scaleByLayout.set(sample.layoutId, sample.matteScale);
      continue;
    }
    if (known !== sample.matteScale && !reported.has(sample.layoutId)) {
      reported.add(sample.layoutId);
      findings.push(
        finding(MATTE_SCALE_CODE, {
          message: `Layout ${sample.layoutId} is measured at matte scales ${String(known)} and ${String(sample.matteScale)} in one reel.`,
          hint: `Render every ${sample.layoutId} shot at the single matte scale ${String(known)}.`,
          location: { file: sample.layoutId },
          data: { layoutId: sample.layoutId, matteScales: [known, sample.matteScale] },
        }),
      );
    }
  }
  return findings;
}

/**
 * Fails a reel whose shots use more than one background treatment:
 * one reel gets one backdrop decision, or the cuts look assembled
 * from different shoots.
 *
 * @param treatments - Background treatment name per shot, in order.
 * @returns One finding when more than one distinct treatment appears.
 */
export function auditSingleBackgroundTreatment(treatments: readonly string[]): Finding[] {
  const distinct = [...new Set(treatments)];
  if (distinct.length <= 1) {
    return [];
  }
  return [
    finding(BACKGROUND_TREATMENT_CODE, {
      message: `The reel uses background treatments ${distinct.join(', ')} instead of one.`,
      hint: `Keep one background treatment for the whole reel; first seen is ${distinct[0] ?? ''}.`,
      data: { treatments: distinct },
    }),
  ];
}

/**
 * One punched-in take in timeline order.
 */
export interface ZoomSpliceLine {
  /** Segment or line id of the take. */
  lineId: string;
  /** Zoom ratio of the take; 1 means wide. */
  zoom?: number;
}

/**
 * Fails consecutive takes punched in by the same zoom: splicing two
 * same-zoom punches together reads as a jump cut at one size, while
 * the wide and punch alternation cuts on a size change. Plain wide
 * takes at zoom 1 splice normally and never report.
 *
 * @param lines - Takes in timeline order.
 * @returns One finding per same-zoom punched splice.
 */
export function auditSameZoomSplice(lines: readonly ZoomSpliceLine[]): Finding[] {
  const findings: Finding[] = [];
  for (let index = 1; index < lines.length; index += 1) {
    const previous = lines[index - 1];
    const current = lines[index];
    if (previous === undefined || current === undefined) {
      continue;
    }
    if (
      previous.zoom === undefined ||
      current.zoom === undefined ||
      previous.zoom !== current.zoom ||
      previous.zoom <= 1
    ) {
      continue;
    }
    findings.push(
      finding(SAME_ZOOM_SPLICE_CODE, {
        message: `Takes ${previous.lineId} and ${current.lineId} splice at the same ${String(current.zoom)}x punch zoom.`,
        hint: 'Reframe one take wide or at a different zoom so the splice changes size.',
        location: { file: current.lineId },
        data: { fromLineId: previous.lineId, toLineId: current.lineId, zoom: current.zoom },
      }),
    );
  }
  return findings;
}

/**
 * One scale sample at one frame.
 */
export interface FrameScaleSample {
  /** Timeline frame of the sample. */
  frame: number;
  /** Rendered scale at that frame; 1 is full scale. */
  scale: number;
}

/**
 * Fails a frame 0 rendered off full scale: the reel must open at the
 * size every later frame assumes, or the first cut already jumps.
 *
 * @param samples - Scale samples in frame order.
 * @returns One finding when a frame 0 sample is not at scale 1.
 */
export function auditFirstFrameFullScale(samples: readonly FrameScaleSample[]): Finding[] {
  const findings: Finding[] = [];
  for (const sample of samples) {
    if (sample.frame === 0 && Math.abs(sample.scale - 1) > 1e-9) {
      findings.push(
        framingFinding(
          FIRST_FRAME_SCALE_CODE,
          sample.frame,
          undefined,
          `Frame 0 renders at ${String(sample.scale)}x scale instead of full scale.`,
          'Start the reel at scale 1 on frame 0 so the opening matches the layout size.',
          { scale: sample.scale },
        ),
      );
    }
  }
  return findings;
}

/**
 * One named static span of the picture.
 */
export interface StaticHoldSpan {
  /** Span label recorded in findings, such as `band`. */
  label: string;
  /** First frame of the hold, inclusive. */
  startFrame: number;
  /** First frame after the hold, exclusive. */
  endFrame: number;
}

/**
 * Fails a static picture hold longer than 3 seconds: a frozen band
 * or panel that long reads as a stall, so the layout must move,
 * cut, or breathe before then.
 *
 * @param spans - Static spans to audit.
 * @param fps - Timeline frame rate in frames per second.
 * @returns One finding per over-long hold.
 */
export function auditStaticHolds(spans: readonly StaticHoldSpan[], fps: number): Finding[] {
  const findings: Finding[] = [];
  const limitFrames = MAX_STATIC_HOLD_SECONDS * fps;
  for (const span of spans) {
    const holdFrames = span.endFrame - span.startFrame;
    if (holdFrames <= limitFrames) {
      continue;
    }
    findings.push(
      framingFinding(
        STATIC_HOLD_CODE,
        span.startFrame,
        span.label,
        `Static hold ${span.label} lasts ${String(holdFrames)} frames, over the ${String(MAX_STATIC_HOLD_SECONDS)}s limit.`,
        `Move, cut, or animate ${span.label} within ${String(MAX_STATIC_HOLD_SECONDS)} seconds of its start.`,
        {
          label: span.label,
          startFrame: span.startFrame,
          endFrame: span.endFrame,
          holdFrames,
        },
      ),
    );
  }
  return findings;
}

/**
 * One motion sample at one frame.
 */
export interface MotionSample {
  /** Timeline frame of the sample. */
  frame: number;
  /** Horizontal position in composition pixels. */
  x: number;
  /** Vertical position in composition pixels. */
  y: number;
  /** Contiguous shot key; acceleration resets when the key changes at a cut. */
  run?: string;
}

/**
 * Fails motion whose jerk (change of acceleration, per axis) spikes
 * past the guard threshold. Eased motion keeps constant acceleration
 * and zero jerk at any speed, so only a teleport, snap or stop-start
 * reports. One teleport spikes jerk on two consecutive samples (the
 * jump and the landing), so a run of spiking samples reports once,
 * at its first frame.
 *
 * @param samples - Motion samples in frame order at consecutive frames.
 * @returns One finding per jerk episode, at its first frame.
 */
export function auditMotionJerk(samples: readonly MotionSample[]): Finding[] {
  const findings: Finding[] = [];
  let previousAcceleration: { x: number; y: number } | undefined;
  let previousSampleSpiked = false;
  for (let index = 2; index < samples.length; index += 1) {
    const beforePrevious = samples[index - 2];
    const previous = samples[index - 1];
    const current = samples[index];
    if (beforePrevious === undefined || previous === undefined || current === undefined) {
      continue;
    }
    // A cut resets the camera transport, so acceleration must not carry
    // across a shot boundary or a missing frame into the next shot.
    const contiguous =
      current.frame === previous.frame + 1 &&
      previous.frame === beforePrevious.frame + 1 &&
      current.run === previous.run &&
      previous.run === beforePrevious.run;
    if (!contiguous) {
      previousAcceleration = undefined;
      previousSampleSpiked = false;
      continue;
    }
    const acceleration = {
      x: current.x - 2 * previous.x + beforePrevious.x,
      y: current.y - 2 * previous.y + beforePrevious.y,
    };
    let spiked = false;
    if (previousAcceleration !== undefined) {
      const jerkX = Math.abs(acceleration.x - previousAcceleration.x);
      const jerkY = Math.abs(acceleration.y - previousAcceleration.y);
      spiked = jerkX > MAX_MOTION_JERK || jerkY > MAX_MOTION_JERK;
      if (spiked && !previousSampleSpiked) {
        findings.push(
          framingFinding(
            MOTION_JERK_CODE,
            current.frame,
            undefined,
            `Motion jerks at frame ${String(current.frame)} (jerk ${String(Math.max(jerkX, jerkY))}px per frame cubed, limit ${String(MAX_MOTION_JERK)}).`,
            'Ease the motion through this frame instead of teleporting or stopping in one frame.',
            { jerkX, jerkY, limit: MAX_MOTION_JERK },
          ),
        );
      }
    }
    previousSampleSpiked = spiked;
    previousAcceleration = acceleration;
  }
  return findings;
}

/**
 * Normalises every digit run in one text to its Latin digit string,
 * so a Persian caption number matches the same number spoken as
 * Latin digits in the transcript and the other way round.
 *
 * @param text - Caption or transcript text.
 * @returns The normalised number strings, in text order.
 */
function numbersInText(text: string): string[] {
  const runs =
    text.match(
      /[0-9\u0660-\u0669\u06F0-\u06F9]{1,3}(?:[٬,][0-9\u0660-\u0669\u06F0-\u06F9]{3})+(?![0-9\u0660-\u0669\u06F0-\u06F9])|[0-9\u0660-\u0669\u06F0-\u06F9]+/gu,
    ) ?? [];
  return runs.map((run) => {
    // Grouping separators are typography, not value: `۱٬۴۰۰` and
    // `1,400` speak the same 1400 as `۱۴۰۰` and `1400`.
    const ungrouped = run.replace(/[٬,]/gu, '');
    // Iterate code points so Persian and Arabic-Indic digits map by
    // value; a UTF-16 split would mishandle astral characters.
    let normalised = '';
    for (const character of ungrouped) {
      const codePoint = character.codePointAt(0) ?? 0;
      if (codePoint >= 0x06f0 && codePoint <= 0x06f9) {
        normalised += String(codePoint - 0x06f0);
      } else if (codePoint >= 0x0660 && codePoint <= 0x0669) {
        normalised += String(codePoint - 0x0660);
      } else {
        normalised += character;
      }
    }
    return normalised.replace(/^0+(?=\d)/u, '');
  });
}

/**
 * One aligned transcript word scoped to the edit-list line it was
 * spoken on, so a number spoken on one line cannot justify text shown
 * on another line (F-60 / B5 per-line rule).
 */
export interface ScopedTranscriptWord {
  /** Edit-list line id the word belongs to. */
  lineId: string;
  /** Spoken word text. */
  text: string;
}

/**
 * One on-screen text sample the unspoken-number guard reads: caption
 * text or a graphic block's variable/rendered text, scoped to its line.
 */
export interface UnspokenNumberLine {
  /** Edit-list line id the text belongs to. */
  lineId: string;
  /** Visible caption or graphic text. */
  text: string;
  /** Where the text came from, so the finding names the fix site. */
  source: 'caption' | 'graphic';
}

/**
 * Fails every number shown in caption or graphic text that the aligned
 * transcript never speaks on the same line: a number on screen with no
 * spoken source is wrong copy, in either digit script, and a number
 * spoken on a different line does not justify it.
 *
 * @param lines - Line-scoped caption and graphic text samples to audit.
 * @param transcriptWords - Aligned transcript words with their line ids.
 * @returns One finding per unspoken number, in text order.
 */
export function auditUnspokenNumbers(
  lines: readonly UnspokenNumberLine[],
  transcriptWords: readonly ScopedTranscriptWord[],
): Finding[] {
  const spokenByLine = new Map<string, Set<string>>();
  for (const word of transcriptWords) {
    const spoken = spokenByLine.get(word.lineId) ?? new Set<string>();
    for (const numberText of numbersInText(word.text)) {
      spoken.add(numberText);
    }
    spokenByLine.set(word.lineId, spoken);
  }
  const findings: Finding[] = [];
  for (const line of lines) {
    const spoken = spokenByLine.get(line.lineId) ?? new Set<string>();
    for (const numberText of numbersInText(line.text)) {
      if (spoken.has(numberText)) {
        continue;
      }
      findings.push(
        finding(UNSPOKEN_NUMBER_CODE, {
          message: `Number ${numberText} in ${line.source} text of line ${line.lineId} is never spoken on that line in the transcript.`,
          hint: `Speak ${numberText} on line ${line.lineId}, or remove it from the ${line.source} text.`,
          location: { file: line.lineId },
          data: {
            spokenMissingNumber: numberText,
            text: line.text,
            lineId: line.lineId,
            source: line.source,
          },
        }),
      );
    }
  }
  return findings;
}

/**
 * One cue start the before-cut guard reads.
 */
export interface CueStart {
  /** Block name of the cue. */
  block: string;
  /** First timeline frame the cue shows on. */
  startFrame: number;
}

/**
 * Fails a cue that starts inside the last 150 ms before a cut: the
 * graphic flashes for a few frames and dies at the splice, so it
 * must land earlier or wait for the next shot.
 *
 * @param cues - Cue starts to audit.
 * @param cutFrames - Timeline frames where a new segment starts.
 * @param fps - Timeline frame rate in frames per second.
 * @returns One finding per cue starting too close before a cut.
 */
export function auditCuesBeforeCuts(
  cues: readonly CueStart[],
  cutFrames: readonly number[],
  fps: number,
): Finding[] {
  const findings: Finding[] = [];
  for (const cue of cues) {
    for (const cutFrame of cutFrames) {
      const framesBeforeCut = cutFrame - cue.startFrame;
      if (framesBeforeCut <= 0) {
        continue;
      }
      const millisecondsBeforeCut = (framesBeforeCut * 1000) / fps;
      if (millisecondsBeforeCut > CUE_BEFORE_CUT_MS) {
        continue;
      }
      findings.push(
        framingFinding(
          CUE_BEFORE_CUT_CODE,
          cue.startFrame,
          cue.block,
          `Cue ${cue.block} starts ${String(Math.round(millisecondsBeforeCut))}ms before the cut at frame ${String(cutFrame)}.`,
          `Move ${cue.block} to start at least ${String(CUE_BEFORE_CUT_MS)}ms before the cut, or anchor it after the cut.`,
          { block: cue.block, cutFrame, millisecondsBeforeCut },
        ),
      );
    }
  }
  return findings;
}

/**
 * One caption line with its highlight count.
 */
export interface CaptionHighlightLine {
  /** Visible caption text. */
  text: string;
  /** Number of highlighted words in the line. */
  highlightCount: number;
}

/**
 * Fails a reel whose captions highlight no word at all: the series
 * caption style spends its colour on the keyword, so a reel with
 * zero highlights has lost the emphasis the preset promises. An
 * empty caption list has no reel to judge and passes.
 *
 * @param captions - Caption lines with highlight counts.
 * @returns One finding when no caption highlights any word.
 */
export function auditCaptionHighlights(captions: readonly CaptionHighlightLine[]): Finding[] {
  if (captions.length === 0 || captions.some((caption) => caption.highlightCount > 0)) {
    return [];
  }
  return [
    finding(CAPTION_HIGHLIGHTS_CODE, {
      message: 'No caption in this reel highlights a word.',
      hint: 'Highlight the keyword of at least one caption line with the preset highlight swatches.',
      data: { captionCount: captions.length },
    }),
  ];
}

/**
 * One picture layer span on one line.
 */
export interface PictureLayerSpan {
  /** Layer name: `back`, `front`, `wall` or `full`. */
  layer: string;
  /** First timeline frame the layer shows, inclusive. */
  startFrame: number;
  /** First timeline frame after the layer, exclusive. */
  endFrame: number;
}

/**
 * One edit-list line with its picture and audio windows and layers.
 */
export interface LayerPictureLine {
  /** Segment or line id of the line. */
  lineId: string;
  /** First picture frame of the line, inclusive. */
  pictureStartFrame: number;
  /** First frame after the picture, exclusive. */
  pictureEndFrame: number;
  /** First audio frame of the line; a J-cut starts before the picture. */
  audioStartFrame: number;
  /** First frame after the audio; an L-cut ends after the picture. */
  audioEndFrame: number;
  /** Layer spans placed on this line. */
  layers: readonly PictureLayerSpan[];
}

/**
 * Fails picture layers that follow the audio outside the picture
 * window on J and L cuts. The `front` layer carries captions and
 * effects that legitimately follow speech, so it may lead or trail
 * the picture; `back`, `wall` and `full` are picture panels and must
 * stay clipped inside `[pictureStartFrame, pictureEndFrame]`.
 *
 * @param lines - Lines with picture windows, audio windows and layers.
 * @returns One finding per picture layer escaping its picture window.
 */
export function auditLayersFollowPicture(lines: readonly LayerPictureLine[]): Finding[] {
  const findings: Finding[] = [];
  for (const line of lines) {
    for (const layer of line.layers) {
      if (layer.layer === 'front') {
        continue;
      }
      if (layer.startFrame >= line.pictureStartFrame && layer.endFrame <= line.pictureEndFrame) {
        continue;
      }
      findings.push(
        finding(LAYER_FOLLOWS_PICTURE_CODE, {
          message: `Layer ${layer.layer} on line ${line.lineId} runs ${String(layer.startFrame)}-${String(layer.endFrame)} outside its picture ${String(line.pictureStartFrame)}-${String(line.pictureEndFrame)}.`,
          hint: `Clamp layer ${layer.layer} to the picture window of line ${line.lineId}; let only front captions follow the audio lead or tail.`,
          location: { file: line.lineId },
          data: {
            lineId: line.lineId,
            layer: layer.layer,
            pictureStartFrame: line.pictureStartFrame,
            pictureEndFrame: line.pictureEndFrame,
            audioStartFrame: line.audioStartFrame,
            audioEndFrame: line.audioEndFrame,
          },
        }),
      );
    }
  }
  return findings;
}
