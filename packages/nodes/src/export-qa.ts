import type { BridgeResponse, RunBridgeOptions } from '@cutroom/bridge';
import { runBridgeNode } from '@cutroom/bridge';
import type { Asset, NodeContext, NodeKind } from '@cutroom/core';
import { z } from 'zod';

import {
  forwardBridgeLog,
  privateBridgeOutDir,
  processFailure,
  stampJsonAsset,
  throwToolFailure,
} from './internal/bridge-helpers.js';

/**
 * The `export-qa` node kind (task P3.09): a thin bridge caller that
 * runs the Python `export-qa` tool's `check` operation (the interim
 * port of Studio's `export_qa.py` until the TypeScript port replaces
 * it in P6.06, ruling R-15) over the finished video and stamps its
 * JSON report as a `report` asset.
 *
 * A QA failure is data, not a process failure: when the tool answers
 * `ok: false` with check findings and a report, this node still
 * returns the report asset and forwards every finding (errors
 * included) to the run, so the report survives in the work folder
 * for review while the run's findings fail the command. Only a tool
 * failure without a report (or a success without one) throws.
 */

/**
 * Memory cap for one export-QA run, in megabytes: ffprobe reads
 * metadata and ffmpeg decodes the picture and audio once for the
 * head/tail and loudness scans, far inside the planned declaration.
 */
export const EXPORT_QA_MEMORY_MB = 512;

/**
 * Version of this node kind; bumped when its output can change, and
 * part of every cache key and of each produced asset's provenance.
 */
const EXPORT_QA_NODE_VERSION = '1' as const;

/**
 * Params of the `export-qa` node kind, mirroring the Python request
 * model of the bridge operation (the bridge contract test compares
 * their JSON Schemas): the delivery profile defaults spell the
 * Studio gate (1080x1920, 30 fps, yuv420p, H.264/AAC 48 kHz stereo,
 * -14 LUFS within 1 LU, true peak at most -1 dBTP), and the compiler
 * always emits the preset values.
 */
export const ExportQaParamsSchema = z.strictObject({
  width: z.number().int().min(1).default(1080),
  height: z.number().int().min(1).default(1920),
  fps: z.number().positive().default(30),
  pixelFormat: z.string().min(1).default('yuv420p'),
  videoCodec: z.string().min(1).default('h264'),
  audioCodec: z.string().min(1).default('aac'),
  sampleRate: z.number().int().min(1).default(48_000),
  channels: z.number().int().min(1).default(2),
  loudness: z.number().default(-14),
  loudnessTolerance: z.number().min(0).default(1),
  truePeakMaxDb: z.number().default(-1),
});

/**
 * Parsed params of the `export-qa` node kind.
 */
export type ExportQaParams = z.infer<typeof ExportQaParamsSchema>;

/**
 * The bridge runner operations call: the real runner by default, or a
 * fake in tests so the node's mapping can be exercised without
 * spawning Python.
 */
export type ExportQaBridgeRunner = (options: RunBridgeOptions) => Promise<BridgeResponse>;

/**
 * Creates the `export-qa` node kind around one bridge runner.
 *
 * Execution runs the Python `check` operation over the `video`
 * input, forwards its log lines and every finding to the context
 * sinks, stamps the finished report file as the `report` asset, and
 * throws only when the tool failed (or claimed success) without a
 * report to stamp.
 *
 * @param runner - Bridge runner to invoke; defaults to the real runner.
 * @returns The `export-qa` node kind.
 */
export function createExportQaNode(
  runner: ExportQaBridgeRunner = runBridgeNode,
): NodeKind<ExportQaParams, { report: 'report' }> {
  return {
    kind: 'export-qa',
    version: EXPORT_QA_NODE_VERSION,
    params: ExportQaParamsSchema,
    inputs: { video: 'video' },
    outputs: { report: 'report' },
    // The Python tool decodes the video head/tail windows, so a 4K
    // final takes the executor's single 4K decoder slot (C9).
    resources: { heavy: true, memoryMb: EXPORT_QA_MEMORY_MB, decoders4k: 1 },
    deterministic: true,
    async execute(ctx: NodeContext<ExportQaParams>): Promise<Record<'report', Asset>> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw processFailure(
          'The export-qa node has no video input.',
          'Connect the finished video asset to the video input of the export-qa node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      const response = await runner({
        tool: 'export-qa',
        operation: 'check',
        params: { ...ctx.params },
        inputs: { video: video.path },
        outDir: await privateBridgeOutDir(ctx.tmpDir),
        tmpDir: ctx.tmpDir,
        memoryMb: EXPORT_QA_MEMORY_MB,
        signal: ctx.signal,
        onLog: (line) => {
          forwardBridgeLog(line, ctx.log);
        },
      });
      for (const item of response.findings) {
        ctx.findings.add(item);
      }
      const reportPath = response.outputs.report;
      if (reportPath === undefined) {
        if (!response.ok) {
          throwToolFailure(response.findings, 'export-qa', response.stderrTail);
        }
        throw processFailure(
          'The export-qa tool reported success without a report output.',
          'Fix the export-qa tool so it returns its report output, or check its log.',
          { reason: 'missing-output', output: 'report' },
        );
      }
      return {
        report: await stampJsonAsset({
          outputPath: reportPath,
          assetType: 'report',
          node: 'export-qa',
          kind: 'export-qa',
          kindVersion: EXPORT_QA_NODE_VERSION,
          inputs: [video.key],
          outputName: 'report',
          toolName: 'export-qa',
        }),
      };
    },
  };
}

/**
 * The `export-qa` node kind with the real bridge runner: the shared
 * instance planners and executors register.
 */
export const exportQaNode: NodeKind<ExportQaParams, { report: 'report' }> = createExportQaNode();
