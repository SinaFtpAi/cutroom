import { copyFile, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CutwrightError, finding, rateFromFps } from '@cutwright/core';
import type { Asset, NodeContext, NodeKind } from '@cutwright/core';
import { probeMedia, run } from '@cutwright/media';
import { displayedSize, hashFileSha256, tempSiblingPath } from './internal/media-helpers.js';

import {
  assertExportOutput,
  buildExportArgs,
  needsReframeCrop,
  readReframeWindows,
  requestedExportNames,
  resolveCropPlan,
} from './export-args.js';
import {
  exportCropCommands,
  exportFileName,
  exportParamFilePaths,
  loadExportPresets,
  resolveExportPreset,
} from './export-presets.js';
import type { ExportCropPlan, ExportParams } from './export-types.js';
import {
  DEFAULT_EXPORT_PRESETS_FILE,
  EXPORT_MEMORY_MB,
  EXPORT_NODE_VERSION,
  ExportParamsSchema,
  exportFailure,
} from './export-types.js';

/**
 * Creates the `encode` node kind: the export preset loader, final
 * encoder and render publisher described in the module doc.
 *
 * @returns The `encode` node kind.
 */
export function createExportNode(): NodeKind<ExportParams, { video: 'video' }> {
  return {
    kind: 'encode',
    version: EXPORT_NODE_VERSION,
    params: ExportParamsSchema,
    inputs: { video: 'video' },
    // Reframe windows are only wired when the edit makes a non-9:16
    // export; optional so 9:16-only plans need no head-track or reframe
    // work, and hashed into the cache key when wired (R-17).
    optionalInputs: { windows: 'json' },
    outputs: { video: 'video' },
    resources: { heavy: true, memoryMb: EXPORT_MEMORY_MB, decoders4k: 1 },
    deterministic: true,
    paramFilePaths: exportParamFilePaths,
    async execute(ctx: NodeContext<ExportParams>): Promise<Record<'video', Asset>> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw exportFailure(
          'CR-E2001',
          'The export node has no video input.',
          'Connect the video asset to the video input of the export node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      const presets = await loadExportPresets(
        ctx.params.presetsFile ?? DEFAULT_EXPORT_PRESETS_FILE,
      );
      const exportNames = requestedExportNames(ctx.params);
      // Without a renders folder only the primary export becomes an asset;
      // the executor deletes the other temp files after publication, so
      // reject a multi-export request before encoding drops a requested final.
      if (exportNames.length > 1 && ctx.params.rendersDir === undefined) {
        throw exportFailure(
          'CR-E3003',
          `Exporting ${String(exportNames.length)} profiles (${exportNames.join(', ')}) needs a renders folder.`,
          'Set rendersDir so every requested export is published, or request a single export profile.',
          {
            exports: exportNames,
            rendersDir: null,
            reason: 'multiple-exports-without-renders-dir',
          },
        );
      }
      const selected = exportNames.map((name) => ({
        name,
        // Validate the slug and profile name before any path uses them.
        fileName: exportFileName(ctx.params.slug, name),
        preset: resolveExportPreset(presets, name),
      }));
      const primaryName = exportNames.includes(ctx.params.format)
        ? ctx.params.format
        : (exportNames[0] ?? ctx.params.format);
      const probe = await probeMedia(video.path, { signal: ctx.signal });
      for (const item of probe.findings) {
        ctx.findings.add(item);
      }
      if (probe.video === null || probe.frameRate === null) {
        throw exportFailure(
          'CR-E3002',
          `Media file has no usable video stream to export: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          { path: video.path, reason: probe.video === null ? 'no-video-stream' : 'no-frame-rate' },
        );
      }
      if (probe.durationFrames < 1) {
        throw exportFailure(
          'CR-E3002',
          `Media file has no frames to export: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          { path: video.path, reason: 'no-frames' },
        );
      }
      if (probe.audio === null) {
        throw exportFailure(
          'CR-E3002',
          `Media file has no audio stream to export: ${video.path}.`,
          'Mix or master the edit so its picture carries sound, then run the export again.',
          { path: video.path, reason: 'no-audio-stream' },
        );
      }
      const displayed = displayedSize(probe.width, probe.height, probe.rotation);
      if (displayed === null) {
        throw exportFailure(
          'CR-E3002',
          `Media file reports no picture size to export: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          { path: video.path, reason: 'no-picture-size' },
        );
      }
      const frameCount = probe.durationFrames;
      const needsWindows = selected.some((entry) => needsReframeCrop(entry.preset));
      const windowsDocument = needsWindows ? await readReframeWindows(ctx) : undefined;
      const commandDir = join(ctx.tmpDir, 'crop-commands');
      const cropPlans = new Map<string, ExportCropPlan>();
      if (windowsDocument !== undefined) {
        await mkdir(commandDir, { recursive: true });
        for (const entry of selected) {
          if (!needsReframeCrop(entry.preset)) {
            continue;
          }
          const commandFilePath = join(commandDir, `${entry.name}.sendcmd`);
          const cropPlan = resolveCropPlan(
            entry.name,
            entry.preset,
            windowsDocument,
            displayed.width,
            displayed.height,
            Number(frameCount),
            commandFilePath,
          );
          const presetRate = rateFromFps(entry.preset.fps);
          await writeFile(commandFilePath, exportCropCommands(cropPlan.frames, presetRate), 'utf8');
          cropPlans.set(entry.name, cropPlan);
        }
      }
      const exportsDir = join(ctx.tmpDir, 'exports');
      const passLogDir = join(ctx.tmpDir, 'passlogs');
      await mkdir(exportsDir, { recursive: true });
      await mkdir(passLogDir, { recursive: true });
      const outputs = new Map<string, string>();
      for (const entry of selected) {
        const presetRate = rateFromFps(entry.preset.fps);
        if (probe.frameRate.num * presetRate.den !== presetRate.num * probe.frameRate.den) {
          throw exportFailure(
            'CR-E3002',
            `Video frame rate ${String(probe.frameRate.num)}/${String(probe.frameRate.den)} fps (${video.path}) does not match export "${entry.name}" at ${String(presetRate.num)}/${String(presetRate.den)} fps.`,
            'Re-export the video at the timeline frame rate, or set the export profile fps to the video frame rate.',
            {
              path: video.path,
              exportName: entry.name,
              actualRate: probe.frameRate,
              expectedRate: presetRate,
            },
          );
        }
        const exportDir = join(exportsDir, entry.name);
        await mkdir(exportDir, { recursive: true });
        const outputPath = join(exportDir, entry.fileName);
        const tempPath = tempSiblingPath(outputPath);
        const passLogPath = join(passLogDir, entry.name);
        const common = {
          inputPath: video.path,
          outputPath: tempPath,
          preset: entry.preset,
          passLogPath,
          frameCount,
          rate: presetRate,
          inputWidth: probe.width,
          inputHeight: probe.height,
          ...(cropPlans.has(entry.name) ? { crop: cropPlans.get(entry.name) } : {}),
        };
        try {
          await run('ffmpeg', buildExportArgs({ ...common, pass: 1 }), {
            memoryMb: EXPORT_MEMORY_MB,
            signal: ctx.signal,
          });
          await run('ffmpeg', buildExportArgs({ ...common, pass: 2 }), {
            memoryMb: EXPORT_MEMORY_MB,
            signal: ctx.signal,
          });
          const outputProbe = await probeMedia(tempPath, { signal: ctx.signal });
          assertExportOutput({
            outputPath,
            sourcePath: video.path,
            preset: entry.preset,
            expectedFrameCount: Number(frameCount),
            rate: presetRate,
            outputProbe,
          });
          await rename(tempPath, outputPath);
        } catch (error) {
          await rm(tempPath, { force: true }).catch(() => undefined);
          await rm(outputPath, { force: true }).catch(() => undefined);
          if (error instanceof CutwrightError) {
            throw error;
          }
          throw new CutwrightError(
            finding('CR-E4303', {
              message: `Could not write the export output file: ${outputPath}.`,
              hint: 'Check that the output folder exists, is writable and has enough free space.',
              location: { file: outputPath },
              data: { outputPath, exportName: entry.name, sourcePath: video.path },
            }),
            { cause: error },
          );
        }
        outputs.set(entry.name, outputPath);
      }
      if (ctx.params.rendersDir !== undefined) {
        try {
          await mkdir(ctx.params.rendersDir, { recursive: true });
        } catch (error) {
          throw new CutwrightError(
            finding('CR-E4303', {
              message: `Could not create the renders folder: ${ctx.params.rendersDir}.`,
              hint: 'Check that the renders folder exists, is writable and has enough free space.',
              location: { file: ctx.params.rendersDir },
              data: { rendersDir: ctx.params.rendersDir },
            }),
            { cause: error },
          );
        }
        for (const [name, outputPath] of outputs) {
          const renderPath = join(ctx.params.rendersDir, exportFileName(ctx.params.slug, name));
          const stagedRenderPath = tempSiblingPath(renderPath);
          try {
            await copyFile(outputPath, stagedRenderPath);
            await rename(stagedRenderPath, renderPath);
          } catch (error) {
            await rm(stagedRenderPath, { force: true }).catch(() => undefined);
            throw new CutwrightError(
              finding('CR-E4303', {
                message: `Could not publish the export render file: ${renderPath}.`,
                hint: 'Check that the renders folder exists, is writable and has enough free space.',
                location: { file: renderPath },
                data: { renderPath, exportName: name, outputPath },
              }),
              { cause: error },
            );
          }
        }
      }
      const primaryOutputPath = outputs.get(primaryName);
      if (primaryOutputPath === undefined) {
        throw exportFailure(
          'CR-E3003',
          `Export profile "${primaryName}" did not produce an output file.`,
          'Request at least one valid export profile in format.export or edit.export, then run again.',
          { exportName: primaryName, exports: exportNames },
        );
      }
      let sha256: string;
      let bytes: number;
      try {
        ({ sha256, bytes } = await hashFileSha256(primaryOutputPath));
      } catch (error) {
        throw new CutwrightError(
          finding('CR-E4303', {
            message: `Could not read the finished export output: ${primaryOutputPath}.`,
            hint: 'Check that the output folder exists and is readable, then run the export again.',
            location: { file: primaryOutputPath },
            data: { outputPath: primaryOutputPath },
          }),
          { cause: error },
        );
      }
      const primaryPreset = resolveExportPreset(presets, primaryName);
      const windowsInput = ctx.inputs.windows;
      const usedWindows = needsReframeCrop(primaryPreset) && windowsInput !== undefined;
      ctx.log.info(
        `Exported ${exportNames.join(', ')} (${String(displayed.width)}x${String(displayed.height)} source) as ${String(exportNames.length)} file(s).`,
      );
      return {
        video: {
          key: sha256,
          type: 'video',
          path: primaryOutputPath,
          sha256,
          bytes,
          producedBy: {
            node: 'encode',
            kind: 'encode',
            kindVersion: EXPORT_NODE_VERSION,
            inputs: usedWindows ? [video.key, windowsInput.key] : [video.key],
          },
        },
      };
    },
  };
}

/**
 * The `encode` node kind with the real ffmpeg runner: the shared
 * instance planners and executors register.
 */
export const exportNode: NodeKind<ExportParams, { video: 'video' }> = createExportNode();
