import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { CutroomError, finding } from '@cutroom/core';
import type { Asset, NodeContext, NodeKind } from '@cutroom/core';
import { EXPORT_QA_MEMORY_MB, checkExportQa } from '@cutroom/qa';
import type { ExportQaOptions, ExportQaResult, ExportQaTarget } from '@cutroom/qa';
import { z } from 'zod';

import { hashFileSha256, tempSiblingPath } from './internal/media-helpers.js';

export { EXPORT_QA_MEMORY_MB };

/**
 * The `export-qa` node kind (task P6.06): runs the TypeScript export
 * QA port in-process over the finished video and stamps its JSON
 * report as a `report` asset. A QA failure is data, not a node
 * failure: every mapped `CR-E7xxx` finding is forwarded to the run
 * while the report still returns so the failure evidence survives in
 * the work folder. Only a tool failure or a report write failure
 * throws.
 */

/**
 * Version of this node kind; bumped when its output can change, and
 * part of every cache key and of each produced asset's provenance.
 */
const EXPORT_QA_NODE_VERSION = '2' as const;

/**
 * Params of the `export-qa` node kind, mirroring the delivery profile
 * the compiler emits from the preset: 1080x1920, 30 fps, yuv420p,
 * H.264/AAC 48 kHz stereo, -14 LUFS within 1 LU and true peak at most
 * -1 dBTP. Colour tags, square pixels and the 0.5 s head/tail windows
 * use the Studio gate defaults inside `@cutroom/qa`.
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

/** Parsed params of the `export-qa` node kind. */
export type ExportQaParams = z.infer<typeof ExportQaParamsSchema>;

/** The QA profile fields the node derives from its params. */
export type ExportQaTargetOverrides = Partial<ExportQaTarget>;

/**
 * Runs export QA over one rendered file. The real
 * {@link checkExportQa} by default, or a fake in tests so the node's
 * report stamping and finding forwarding are pinned without spawning
 * media programs.
 */
export type ExportQaChecker = (
  filePath: string,
  target: ExportQaTargetOverrides,
  options: ExportQaOptions,
) => Promise<ExportQaResult>;

/**
 * Creates the `export-qa` node kind around one QA checker.
 *
 * Execution maps params onto the QA target, runs the checker under the
 * node's memory cap and cancellation signal, forwards every finding,
 * and writes the report atomically under `tmpDir` before stamping it
 * as the `report` asset.
 *
 * @param checker - QA implementation to invoke; defaults to `checkExportQa`.
 * @returns The `export-qa` node kind.
 */
export function createExportQaNode(
  checker: ExportQaChecker = checkExportQa,
): NodeKind<ExportQaParams, { report: 'report' }> {
  return {
    kind: 'export-qa',
    version: EXPORT_QA_NODE_VERSION,
    params: ExportQaParamsSchema,
    inputs: { video: 'video' },
    outputs: { report: 'report' },
    // The QA scans decode the video head/tail windows, so a 4K final
    // takes the executor's single 4K decoder slot (C9).
    resources: { heavy: true, memoryMb: EXPORT_QA_MEMORY_MB, decoders4k: 1 },
    deterministic: true,
    async execute(ctx: NodeContext<ExportQaParams>): Promise<Record<'report', Asset>> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw new CutroomError(
          finding('CR-E7000', {
            message: 'The export-qa node has no video input.',
            hint: 'Connect the finished video asset to the video input of the export-qa node.',
            data: { reason: 'missing-input', input: 'video' },
          }),
        );
      }
      const target: ExportQaTargetOverrides = {
        width: ctx.params.width,
        height: ctx.params.height,
        fps: ctx.params.fps,
        pixelFormat: ctx.params.pixelFormat,
        videoCodec: ctx.params.videoCodec,
        audioCodec: ctx.params.audioCodec,
        sampleRate: ctx.params.sampleRate,
        channels: ctx.params.channels,
        loudness: ctx.params.loudness,
        loudnessTolerance: ctx.params.loudnessTolerance,
        truePeakMax: ctx.params.truePeakMaxDb,
      };
      const result = await checker(video.path, target, {
        signal: ctx.signal,
        memoryMb: EXPORT_QA_MEMORY_MB,
      });
      for (const item of result.findings) {
        ctx.findings.add(item);
      }
      const reportPath = join(ctx.tmpDir, 'export-qa-report.json');
      const temporaryPath = tempSiblingPath(reportPath);
      let hashed: { sha256: string; bytes: number };
      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        await writeFile(temporaryPath, `${JSON.stringify(result.report, null, 2)}\n`, {
          encoding: 'utf8',
          signal: ctx.signal,
        });
        await rename(temporaryPath, reportPath);
        hashed = await hashFileSha256(reportPath);
      } catch (error) {
        await rm(temporaryPath, { force: true }).catch(() => undefined);
        const detail = error instanceof Error ? error.message : String(error);
        throw new CutroomError(
          finding('CR-E8004', {
            message: `Could not write the export QA report to ${reportPath}: ${detail}.`,
            hint: 'Check that the run folder is writable and has enough free space, then run again.',
            location: { file: reportPath },
            data: { path: reportPath },
          }),
          { cause: error },
        );
      }
      return {
        report: {
          key: hashed.sha256,
          type: 'report',
          path: reportPath,
          sha256: hashed.sha256,
          bytes: hashed.bytes,
          producedBy: {
            node: 'export-qa',
            kind: 'export-qa',
            kindVersion: EXPORT_QA_NODE_VERSION,
            inputs: [video.key],
          },
        },
      };
    },
  };
}

/**
 * The `export-qa` node kind with the real TypeScript checker: the
 * shared instance planners and executors register.
 */
export const exportQaNode: NodeKind<ExportQaParams, { report: 'report' }> = createExportQaNode();
