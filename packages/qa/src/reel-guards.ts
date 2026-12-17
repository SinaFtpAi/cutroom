import { finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';

/**
 * Reel guards (task P7.13, R-24 lessons of 2026-12-16): the pure
 * edit-list completeness, reel-local renderer and review sign-off
 * checks `cutwright check` runs before any heavy work. Every failure is
 * a registered `CR-E77xx` finding naming the line, so a reel cannot
 * ship half-planned (no layout, block, motion, sound or caption) or
 * signed off by nobody.
 */

/** Finding code for a reel line with no in frame, no out frame, or an empty span. */
export const REEL_INOUT_MISSING_CODE = 'CR-E7701' as const;
/** Finding code for a reel line with no camera layout. */
export const REEL_LAYOUT_MISSING_CODE = 'CR-E7702' as const;
/** Finding code for a reel line with no graphic block. */
export const REEL_BLOCK_MISSING_CODE = 'CR-E7703' as const;
/** Finding code for a reel line with no motion. */
export const REEL_MOTION_MISSING_CODE = 'CR-E7704' as const;
/** Finding code for a reel line with no sound cue. */
export const REEL_SOUND_CUE_MISSING_CODE = 'CR-E7705' as const;
/** Finding code for a reel line with neither a caption nor a kinetic block. */
export const REEL_CAPTION_MISSING_CODE = 'CR-E7706' as const;
/** Finding code for a graphic block placed with no block variables. */
export const REEL_VARS_MISSING_CODE = 'CR-E7707' as const;
/** Finding code for a reel-local `render.mjs` renderer shipped in the edit folder. */
export const REEL_LOCAL_RENDERER_CODE = 'CR-E7708' as const;
/** Finding code for a rendered final with no review sign-off. */
export const REVIEW_SIGNOFF_CODE = 'CR-E7709' as const;

/**
 * One edit-list line as the reel guards read it: the segment span, the
 * camera layout, the graphic block and its variables, the motion, the
 * sound cue and the caption or kinetic block. Every field past
 * `lineId` is optional at this boundary so one missing field reports
 * its own finding instead of failing the whole audit.
 */
export interface ReelLineRecord {
  /** Edit-list line id, usually the segment id such as `L01`. */
  lineId: string;
  /** First timeline frame of the line, inclusive. */
  inFrame?: number | undefined;
  /** First timeline frame after the line, exclusive. */
  outFrame?: number | undefined;
  /** Camera layout of the line, such as `F` or `S`. */
  layout?: string | undefined;
  /** Graphic block manifest name placed on this line. */
  block?: string | undefined;
  /** True when the block was placed with at least one variable value. */
  hasBlockVars?: boolean | undefined;
  /** Motion name for this line, such as `pop`. */
  motion?: string | undefined;
  /** Sound cue name or path landing on this line. */
  soundCue?: string | undefined;
  /** Caption or kinetic treatment on this line: `caption`, `kinetic`, or a block name. */
  captionOrKinetic?: string | undefined;
}

/**
 * Builds one completeness finding for one missing field of one line.
 *
 * @param code - Registered `CR-E77xx` completeness code.
 * @param line - The incomplete edit-list line.
 * @param field - Machine-readable field name recorded in the finding data.
 * @param message - One sentence naming what is missing on this line.
 * @param hint - One sentence naming the exact fix.
 * @returns The finding.
 */
function lineFinding(
  code: string,
  line: ReelLineRecord,
  field: string,
  message: string,
  hint: string,
): Finding {
  return finding(code, {
    message,
    hint,
    location: { file: line.lineId },
    data: {
      lineId: line.lineId,
      field,
      ...(line.block === undefined ? {} : { block: line.block }),
    },
  });
}

/**
 * Audits every edit-list line for completeness: in and out frames, a
 * layout, a graphic block with variables, motion, a sound cue and a
 * caption or kinetic block. One finding per missing field, in field
 * order, so a bare line reports every gap in one pass instead of
 * failing one field per run.
 *
 * @param lines - Edit-list lines to audit.
 * @returns One finding per missing field, in line and field order.
 */
export function auditReelLineCompleteness(lines: readonly ReelLineRecord[]): Finding[] {
  const findings: Finding[] = [];
  for (const line of lines) {
    // An empty or reversed span cannot anchor layout, cues or sound,
    // so it reports under the same in/out field as a missing frame.
    if (
      line.inFrame === undefined ||
      line.outFrame === undefined ||
      !Number.isInteger(line.inFrame) ||
      !Number.isInteger(line.outFrame) ||
      line.outFrame <= line.inFrame
    ) {
      findings.push(
        lineFinding(
          REEL_INOUT_MISSING_CODE,
          line,
          'inOut',
          `Reel line ${line.lineId} has no usable in and out frame.`,
          `Give line ${line.lineId} an in frame before its out frame so layout, cues and sound can anchor to it.`,
        ),
      );
    }
    if (line.layout === undefined || line.layout.trim() === '') {
      findings.push(
        lineFinding(
          REEL_LAYOUT_MISSING_CODE,
          line,
          'layout',
          `Reel line ${line.lineId} has no camera layout.`,
          `Set a layout such as F or S on a shot of line ${line.lineId}.`,
        ),
      );
    }
    if (line.block === undefined || line.block.trim() === '') {
      findings.push(
        lineFinding(
          REEL_BLOCK_MISSING_CODE,
          line,
          'block',
          `Reel line ${line.lineId} has no graphic block.`,
          `Place a graphic block cue on line ${line.lineId}.`,
        ),
      );
    } else if (line.hasBlockVars !== true) {
      findings.push(
        lineFinding(
          REEL_VARS_MISSING_CODE,
          line,
          'vars',
          `Reel line ${line.lineId} places block ${line.block} with no variables.`,
          `Give the ${line.block} cue on line ${line.lineId} the variable values its manifest needs.`,
        ),
      );
    }
    if (line.motion === undefined || line.motion.trim() === '') {
      findings.push(
        lineFinding(
          REEL_MOTION_MISSING_CODE,
          line,
          'motion',
          `Reel line ${line.lineId} has no motion.`,
          `Add a motion effect, such as a pop direction, to the cue on line ${line.lineId}.`,
        ),
      );
    }
    if (line.soundCue === undefined || line.soundCue.trim() === '') {
      findings.push(
        lineFinding(
          REEL_SOUND_CUE_MISSING_CODE,
          line,
          'soundCue',
          `Reel line ${line.lineId} has no sound cue.`,
          `Anchor a sound effect from sound.sfx to line ${line.lineId}.`,
        ),
      );
    }
    if (line.captionOrKinetic === undefined || line.captionOrKinetic.trim() === '') {
      findings.push(
        lineFinding(
          REEL_CAPTION_MISSING_CODE,
          line,
          'captionOrKinetic',
          `Reel line ${line.lineId} has neither a caption nor a kinetic block.`,
          `Place a caption or kinetic cue on line ${line.lineId}, or add caption overrides for it.`,
        ),
      );
    }
  }
  return findings;
}

/**
 * Audits edit-folder file paths for a reel-local renderer. Cutwright is
 * the one pipeline (constitution C2): a reel folder that ships its
 * own `render.mjs` forks rendering per reel, so any file with that
 * exact name anywhere in the edit folder fails.
 *
 * @param relativePaths - File paths of the edit folder, relative or absolute.
 * @returns One finding per `render.mjs` file, in input order.
 */
export function auditReelLocalRenderers(relativePaths: readonly string[]): Finding[] {
  const findings: Finding[] = [];
  for (const filePath of relativePaths) {
    // Separator-agnostic basename so Windows-style paths in fixtures
    // and saved reports match the same name.
    const segments = filePath.split(/[\\/]/);
    if (segments[segments.length - 1] !== 'render.mjs') {
      continue;
    }
    findings.push(
      finding(REEL_LOCAL_RENDERER_CODE, {
        message: `Reel folder ships its own renderer at ${filePath}.`,
        hint: 'Delete render.mjs from the reel folder and render through the shared Cutwright pipeline with cutwright run.',
        location: { file: filePath },
        data: { file: filePath, field: 'render.mjs' },
      }),
    );
  }
  return findings;
}

/**
 * Input to {@link auditReviewSignoff}.
 */
export interface ReviewSignoffInput {
  /** True when the edit claims a final: a rendered final counts as final. */
  claimsFinal: boolean;
  /** Variant id the final claims, when the edit names one. */
  variantId?: string;
  /** Variant ids a reviewer approved in `review_notes.json`. */
  approvals: readonly string[];
}

/**
 * Requires a review sign-off before a rendered final counts as final
 * (constitution C13: a person approves every station). A non-final
 * edit needs no approval; a final needs the approval of its own
 * variant when one is named, or any recorded approval otherwise.
 *
 * @param input - Final claim, variant and recorded approvals.
 * @returns One sign-off finding, or none when the final is approved.
 */
export function auditReviewSignoff(input: ReviewSignoffInput): Finding[] {
  if (!input.claimsFinal) {
    return [];
  }
  const approved =
    input.variantId === undefined
      ? input.approvals.length > 0
      : input.approvals.includes(input.variantId);
  if (approved) {
    return [];
  }
  return [
    finding(REVIEW_SIGNOFF_CODE, {
      message:
        input.variantId === undefined
          ? 'The rendered final has no review sign-off in review_notes.json.'
          : `Variant ${input.variantId} has no review sign-off in review_notes.json.`,
      hint: 'Approve the draft in review_notes.json before its render counts as final.',
      data: {
        field: 'reviewSignoff',
        ...(input.variantId === undefined ? {} : { variantId: input.variantId }),
        approvals: [...input.approvals],
      },
    }),
  ];
}
