import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { CutwrightError, finding } from '@cutwright/core';
import type { Asset, NodeContext, NodeKind } from '@cutwright/core';
import { EXPORT_QA_MEMORY_MB, checkExportQa, checkSoundQa } from '@cutwright/qa';
import type {
  ExportQaOptions,
  ExportQaResult,
  ExportQaTarget,
  SoundQaOptions,
  SoundQaResult,
} from '@cutwright/qa';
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
 * Version 3 (task P6.12) adds the voice chain record and sound QA
 * results to the written report.
 */
const EXPORT_QA_NODE_VERSION = '3' as const;

/**
 * Voice chain lock params of the `export-qa` node (task P6.12): the
 * chain the preset declares, the chain the run applied, and whether
 * the preset mandates the raw mic and forbids enhancers. The node
 * records this declaration in its report and fails a silent swap or a
 * forbidden enhancer through `@cutwright/qa`'s sound QA.
 */
export const VoiceChainParamsSchema = z.strictObject({
  declared: z
    .array(z.string().trim().min(1))
    .min(1)
    .describe('Preset-declared voice chain stages in order.'),
  applied: z
    .array(z.string().trim().min(1))
    .min(1)
    .describe('Voice chain stages the run applied, in order.'),
  rawMic: z
    .boolean()
    .default(false)
    .describe('True when the preset mandates the raw mic and forbids voice enhancers.'),
});

/** Parsed voice chain lock params of the `export-qa` node kind. */
export type VoiceChainParams = z.infer<typeof VoiceChainParamsSchema>;

/**
 * Params of the `export-qa` node kind, mirroring the delivery profile
 * the compiler emits from the preset: 1080x1920, 30 fps, yuv420p,
 * H.264/AAC 48 kHz stereo, -14 LUFS within 1 LU and true peak at most
 * -1 dBTP. Colour tags, square pixels and the 0.5 s head/tail windows
 * use the default gate values inside `@cutwright/qa`. The additive
 * `voiceChain` and `rawVoicePath` params turn on the P6.12 voice chain
 * lock and numeric sound quality checks, recording the chain in the
 * report asset.
 */
export const ExportQaParamsSchema = z
  .strictObject({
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
    voiceChain: VoiceChainParamsSchema.optional(),
    rawVoicePath: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe('Raw microphone reference media file for the spectrogram and tail checks.'),
  })
  .superRefine((params, ctx) => {
    // Sound QA always records the declared and applied chain, so a raw
    // reference without a chain declaration must fail at the boundary
    // rather than let the node invent one.
    if (params.rawVoicePath !== undefined && params.voiceChain === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['voiceChain'],
        message: 'voiceChain is required when rawVoicePath is set.',
      });
    }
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
 * Runs sound QA over one rendered file and its raw reference. The real
 * {@link checkSoundQa} by default, or a fake in tests so the node's
 * report stamping and finding forwarding are pinned without decoding
 * audio.
 */
export type SoundQaChecker = (options: SoundQaOptions) => Promise<SoundQaResult>;

/**
 * Raw microphone reference path named by the params, so replacing the
 * raw fixture at the same path misses the cache key.
 *
 * @param params - Unparsed node params.
 * @returns The raw voice path to hash, or an empty list.
 */
export function exportQaParamFilePaths(params: unknown): string[] {
  if (typeof params !== 'object' || params === null) {
    return [];
  }
  const rawVoicePath: unknown = (params as { rawVoicePath?: unknown }).rawVoicePath;
  return typeof rawVoicePath === 'string' && rawVoicePath !== '' ? [rawVoicePath] : [];
}

/**
 * Creates the `export-qa` node kind around one QA checker.
 *
 * Execution maps params onto the QA target, runs the checker under the
 * node's memory cap and cancellation signal, runs sound QA when the
 * params declare a voice chain or raw reference, forwards every
 * finding, and writes the report atomically under `tmpDir` before
 * stamping it as the `report` asset. The written report carries the
 * preset-declared voice chain (`voiceChain`) and the numeric sound QA
 * report (`soundQa`) when sound QA ran.
 *
 * @param checker - Export QA implementation; defaults to `checkExportQa`.
 * @param soundChecker - Sound QA implementation; defaults to `checkSoundQa`.
 * @returns The `export-qa` node kind.
 */
export function createExportQaNode(
  checker: ExportQaChecker = checkExportQa,
  soundChecker: SoundQaChecker = checkSoundQa,
): NodeKind<ExportQaParams, { report: 'report' }> {
  return {
    kind: 'export-qa',
    version: EXPORT_QA_NODE_VERSION,
    params: ExportQaParamsSchema,
    inputs: { video: 'video' },
    outputs: { report: 'report' },
    paramFilePaths: exportQaParamFilePaths,
    // The QA scans decode the video head/tail windows, so a 4K final
    // takes the executor's single 4K decoder slot (C9).
    resources: { heavy: true, memoryMb: EXPORT_QA_MEMORY_MB, decoders4k: 1 },
    deterministic: true,
    async execute(ctx: NodeContext<ExportQaParams>): Promise<Record<'report', Asset>> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw new CutwrightError(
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
      let soundResult: SoundQaResult | undefined;
      const voiceChain = ctx.params.voiceChain;
      if (voiceChain !== undefined) {
        soundResult = await soundChecker({
          processedPath: video.path,
          ...(ctx.params.rawVoicePath === undefined ? {} : { rawPath: ctx.params.rawVoicePath }),
          declaredVoiceChain: voiceChain.declared,
          appliedVoiceChain: voiceChain.applied,
          rawMic: voiceChain.rawMic,
          scratchDir: join(ctx.tmpDir, 'sound-qa'),
          signal: ctx.signal,
          memoryMb: EXPORT_QA_MEMORY_MB,
        });
        for (const item of soundResult.findings) {
          ctx.findings.add(item);
        }
      }
      const reportDocument = {
        ...result.report,
        ok: result.report.ok && (soundResult?.report.ok ?? true),
        errors: [...result.report.errors, ...(soundResult?.report.errors ?? [])],
        ...(soundResult === undefined
          ? {}
          : {
              voiceChain: soundResult.report.voiceChain,
              soundQa: soundResult.report,
            }),
      };
      const reportPath = join(ctx.tmpDir, 'export-qa-report.json');
      const temporaryPath = tempSiblingPath(reportPath);
      let hashed: { sha256: string; bytes: number };
      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        await writeFile(temporaryPath, `${JSON.stringify(reportDocument, null, 2)}\n`, {
          encoding: 'utf8',
          signal: ctx.signal,
        });
        await rename(temporaryPath, reportPath);
        hashed = await hashFileSha256(reportPath);
      } catch (error) {
        await rm(temporaryPath, { force: true }).catch(() => undefined);
        const detail = error instanceof Error ? error.message : String(error);
        throw new CutwrightError(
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
