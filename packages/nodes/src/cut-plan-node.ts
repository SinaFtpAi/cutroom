import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CutwrightError, finding, validateTimeline } from '@cutwright/core';
import type { Asset, NodeContext, NodeKind, Rate } from '@cutwright/core';
import { hashFileSha256, tempSiblingPath } from './internal/media-helpers.js';

import type { CutReport, CutReportSegment } from './cut-plan-core.js';
import { buildCutTimeline, planCutEdges } from './cut-plan-core.js';
import {
  cutPlanParamFilePaths,
  measureSource,
  proofSegmentEdges,
  resolveSegmentPaths,
} from './cut-plan-files.js';
import type { CutPlanParams, CutSourceMeasurement } from './cut-plan-types.js';
import {
  CUT_PLAN_MEMORY_MB,
  CUT_PLAN_NODE_VERSION,
  CutPlanParamsSchema,
} from './cut-plan-types.js';

/**
 * Creates the `cut-plan` node kind.
 *
 * @returns The cut-plan node kind.
 */
export function createCutPlanNode(): NodeKind<
  CutPlanParams,
  { timeline: 'timeline'; report: 'report' }
> {
  return {
    kind: 'cut-plan',
    version: CUT_PLAN_NODE_VERSION,
    params: CutPlanParamsSchema,
    // `gate` is the takes-gate ordering edge (fix round, finding 4):
    // the compiler wires the picks (or alignment) words asset here so
    // no cut work starts before the human gate passes. Direct callers
    // that wire no gate keep working: execute reads only `video`.
    inputs: { video: 'video', gate: 'words' },
    outputs: { timeline: 'timeline', report: 'report' },
    // Contract (fix round): the compiler declares cut-plan video plus
    // gate in, timeline+report out at 512 MB heavy and emits
    // per-segment sourcePath and expect ranges.
    // TODO(#P3.09|lane-b): emit pinFrames from the edit spec; fix when the schema gains a pin field.
    resources: { heavy: true, memoryMb: CUT_PLAN_MEMORY_MB },
    deterministic: true,
    paramFilePaths: cutPlanParamFilePaths,
    async execute(ctx: NodeContext<CutPlanParams>): Promise<Record<'timeline' | 'report', Asset>> {
      const rate: Rate = ctx.params.rate ?? ctx.rate;
      const videoInput = ctx.inputs.video;
      const segments = resolveSegmentPaths(ctx.params.segments, videoInput?.path);

      // Measure each distinct source once, in first-use order, before
      // any planning: an expected-range stop must leave no output
      // behind, and duplicate segments on one file share one pass.
      const measurements = new Map<string, CutSourceMeasurement>();
      const reportSources: CutReport['sources'] = [];
      for (const segment of segments) {
        if (measurements.has(segment.sourcePath)) {
          continue;
        }
        const measured = await measureSource(segment.sourcePath, ctx.params, ctx);
        measurements.set(segment.sourcePath, measured.measurement);
        reportSources.push(measured.report);
      }

      // Planning throws CR-E3201 before anything is written, so a
      // proofing stop never leaves a half-planned run behind (C4).
      const planned = planCutEdges(segments, measurements, rate, {
        handleInSeconds: ctx.params.cut.handleInSeconds,
        handleOutSeconds: ctx.params.cut.handleOutSeconds,
      });
      const reportSegments: CutReportSegment[] = [];
      for (const segment of planned) {
        reportSegments.push(await proofSegmentEdges(segment, ctx.signal));
      }
      const report: CutReport = {
        version: 1,
        rate: { num: rate.num, den: rate.den },
        segments: reportSegments,
        sources: reportSources,
      };
      const timeline = buildCutTimeline(planned, rate);
      for (const item of validateTimeline(timeline)) {
        if (item.severity === 'error') {
          throw new CutwrightError(item);
        }
      }

      // Both documents are complete at temp siblings first and only
      // then renamed under ctx.tmpDir, like the other media nodes.
      const timelinePath = join(ctx.tmpDir, 'timeline.json');
      const reportPath = join(ctx.tmpDir, 'cut-report.json');
      const tempTimelinePath = tempSiblingPath(timelinePath);
      const tempReportPath = tempSiblingPath(reportPath);
      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        await writeFile(tempReportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
        await writeFile(tempTimelinePath, `${JSON.stringify(timeline, null, 2)}\n`, 'utf8');
        await rename(tempReportPath, reportPath);
        await rename(tempTimelinePath, timelinePath);
      } catch (error) {
        await rm(tempTimelinePath, { force: true }).catch(() => undefined);
        await rm(tempReportPath, { force: true }).catch(() => undefined);
        await rm(timelinePath, { force: true }).catch(() => undefined);
        await rm(reportPath, { force: true }).catch(() => undefined);
        if (error instanceof CutwrightError) {
          throw error;
        }
        throw new CutwrightError(
          finding('CR-E4303', {
            message: `Could not write the cut-plan output files: ${reportPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: reportPath },
            data: { outputPath: timelinePath, reportPath },
          }),
          { cause: error },
        );
      }

      // Provenance inputs name the wired video and gate assets when
      // present; params-resolved files (now hashed into `sourceHashes`
      // by run wiring) are already inside the cache key.
      const gateInput = ctx.inputs.gate;
      const producedBy: Asset['producedBy'] = {
        node: 'cut-plan',
        kind: 'cut-plan',
        kindVersion: CUT_PLAN_NODE_VERSION,
        inputs: [
          ...(videoInput === undefined ? [] : [videoInput.key]),
          ...(gateInput === undefined ? [] : [gateInput.key]),
        ],
      };
      let timelineAsset: Asset;
      let reportAsset: Asset;
      try {
        const timelineHash = await hashFileSha256(timelinePath);
        timelineAsset = {
          key: timelineHash.sha256,
          type: 'timeline',
          path: timelinePath,
          sha256: timelineHash.sha256,
          bytes: timelineHash.bytes,
          producedBy,
        };
        const reportHash = await hashFileSha256(reportPath);
        reportAsset = {
          key: reportHash.sha256,
          type: 'report',
          path: reportPath,
          sha256: reportHash.sha256,
          bytes: reportHash.bytes,
          producedBy,
        };
      } catch (error) {
        throw new CutwrightError(
          finding('CR-E4303', {
            message: `Could not read the finished cut-plan output: ${reportPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: reportPath },
            data: { outputPath: timelinePath, reportPath },
          }),
          { cause: error },
        );
      }
      ctx.log.info(
        `Planned ${String(planned.length)} cut segment(s) from ${String(measurements.size)} source file(s).`,
      );
      return { timeline: timelineAsset, report: reportAsset };
    },
  };
}

/**
 * The `cut-plan` node kind: the shared instance planners and
 * executors register.
 */
export const cutPlanNode: NodeKind<CutPlanParams, { timeline: 'timeline'; report: 'report' }> =
  createCutPlanNode();
