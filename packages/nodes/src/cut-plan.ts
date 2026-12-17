/**
 * The `cut-plan` node kind (task P3.01): phrase edges measured from
 * silence on the raw microphone audio. For every segment it finds the
 * first speech onset and last speech offset inside the segment window,
 * intersects the speech spans with that window, then places `in` at
 * onset minus `handleInSeconds` floored to the frame grid and `out` at
 * offset plus `handleOutSeconds` ceiled (capped at the file end), and
 * writes `timeline.json` plus `cut-report.json` carrying the RMS of
 * the first and last 0.10 s of every segment as edge proof. Handles
 * travel in seconds and are subtracted before the final floor/ceil
 * (finding 3): pre-quantizing them to frames first would move edges
 * by a frame whenever the handle is not a whole frame count.
 *
 * Skip semantics: `skipBeforeFrames` discards speech already sounding
 * at the skip point (a spoken count-in merged into the phrase at the
 * preset noise floor has no later onset, so the plan stops instead of
 * inventing one — PLAN.md section 2, the PAIX7174 stop); the next
 * measured onset after the skip point is the phrase onset. With no
 * skip, a speech span covering the window start is the phrase (its
 * true onset may sit a frame before the declared segment start).
 * `skipAfterFrames` mirrors this for tail blips.
 *
 * Proofing: `expect` seconds ranges (task P3.01) and the compiler's
 * `expectFrames` point span (architecture section 3.3) both gate the
 * measured edges. A miss throws `CR-E3201` with the silence lines
 * in the finding data before any output is written, so the main model
 * decides the edge instead of the node choosing a new rule silently.
 *
 * Manual pins: the settled Demo2 story edges cannot all reproduce at
 * the preset single noise floor (PLAN.md: PAIX7174 at -40 dB has no
 * onset after its 1.30 s skip, so the run stops; PXHH0466 at -40 dB
 * measures speech to the file end, not the settled 3.92 s out). The
 * operator's settled decision is recorded per segment as
 * `pinFrames`: a pinned edge replaces the measured edge for that side
 * and is still gated by `expect`/`expectFrames`, so a pin encodes a
 * decided edge instead of silently changing the measurement rule.
 * The plan and the report carry `inPinned`/`outPinned` and a null
 * onset/offset on a pinned side, so a decided edge is never
 * presented as measured speech.
 *
 * Runs past 50 lines in `execute` on purpose, like `ingest` and
 * `proxy`: one dispatch must resolve sources, measure every distinct
 * source once, plan, proof RMS edges, validate the timeline and write
 * two artifacts atomically; splitting the orchestration further would
 * only move the bookkeeping between helpers that share the context.
 */
export {
  CUT_PLAN_MEMORY_MB,
  EDGE_PROOF_WINDOW_SECONDS,
  EXPECTED_EDGE_CODE,
  CutPlanSegmentParamsSchema,
  CutPlanSettingsSchema,
  CutPlanParamsSchema,
  cutPlanFinding,
} from './cut-plan-types.js';
export type {
  CutPlanSegmentParams,
  CutPlanSettings,
  CutPlanParams,
  CutPlanSegmentInput,
  PlanHandles,
  CutSourceMeasurement,
  PlannedSegment,
} from './cut-plan-types.js';
export { planSegmentEdges, planCutEdges, buildCutTimeline } from './cut-plan-core.js';
export type { CutReportSegment, CutReport } from './cut-plan-core.js';
export { cutPlanParamFilePaths, resolveSourceDurationSeconds } from './cut-plan-files.js';
export { createCutPlanNode, cutPlanNode } from './cut-plan-node.js';
