/**
 * Export QA report assembly and finding mapping.
 */
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';

import { finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';

import { LOCAL_MEDIA_PROTOCOLS } from '../media-runner.js';

import { audioChecks, videoChecks } from './media-checks.js';
import { floatValue, intValue, parseProbePayload } from './probe.js';
import { qaToolFailure, resolveExportQaTarget, runCommand, runMediaCommand } from './runtime.js';
import { EXPORT_QA_CHECK_CODES, EXPORT_QA_MEMORY_MB } from './types.js';
import type {
  ExportQaCheck,
  ExportQaCommandOptions,
  ExportQaOptions,
  ExportQaReport,
  ExportQaResult,
  ExportQaTarget,
  ParsedProbe,
} from './types.js';

/**
 * Maps failed hard checks to their registered `CR-E7xxx` findings.
 *
 * @param report - Finished QA report.
 * @returns One finding per failed hard check, in check order.
 */
export function exportQaFindings(report: ExportQaReport): Finding[] {
  return report.checks
    .filter((check) => check.hard && !check.ok)
    .map((check) =>
      finding(EXPORT_QA_CHECK_CODES[check.name], {
        message: `Export QA check '${check.name}' failed: ${check.detail}.`,
        data: { check: check.name },
      }),
    );
}

/**
 * Runs every export QA check against one rendered file.
 *
 * @param filePath - Rendered video file to check.
 * @param targetOverrides - Delivery profile values replacing default values.
 * @param options - Signal, memory cap and optional command runner.
 * @returns The measured report and its E7xxx findings.
 * @throws {CutwrightError} CR-E2001 when the file or a media command fails;
 *   CR-E9101 when a capped child dies of its memory cap.
 */
export async function checkExportQa(
  filePath: string,
  targetOverrides: Partial<ExportQaTarget> = {},
  options: ExportQaOptions = {},
): Promise<ExportQaResult> {
  const resolved = resolve(filePath);
  const target = resolveExportQaTarget(targetOverrides);
  const runner = options.runner ?? runMediaCommand;
  const commandOptions: ExportQaCommandOptions = {
    memoryMb: options.memoryMb ?? EXPORT_QA_MEMORY_MB,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
  let isFile = false;
  try {
    isFile = (await stat(resolved)).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) {
    throw qaToolFailure(`video file not found: ${resolved}`, { path: resolved });
  }
  const probeResult = await runCommand(
    runner,
    [
      'ffprobe',
      '-v',
      'error',
      '-protocol_whitelist',
      LOCAL_MEDIA_PROTOCOLS,
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      resolved,
    ],
    commandOptions,
  );
  const payload = parseProbePayload(resolved, probeResult.stdout);
  const videoStreams = payload.streams.filter(
    (stream) => stream.codec_type === 'video' && intValue(stream.disposition?.attached_pic) !== 1,
  );
  const audioStreams = payload.streams.filter((stream) => stream.codec_type === 'audio');
  const durationRaw = floatValue(payload.format?.duration);
  const duration = durationRaw !== null && durationRaw > 0 ? durationRaw : 0;
  const containerName =
    payload.format?.format_name !== undefined && payload.format.format_name !== ''
      ? payload.format.format_name
      : 'unknown';
  const probe: ParsedProbe = {
    file: resolved,
    containerName,
    duration,
    hasContainer: payload.format !== undefined,
    videoStreams,
    audioStreams,
  };
  const checks: ExportQaCheck[] = [
    {
      name: 'container',
      ok: probe.hasContainer && probe.duration > 0,
      detail: `${probe.containerName}, duration ${probe.duration.toFixed(3)}s`,
      hard: true,
    },
  ];
  const video = await videoChecks(probe, target, runner, commandOptions);
  checks.push(...video.metadataChecks, ...video.headTailChecks);
  checks.push(...(await audioChecks(probe, target, runner, commandOptions)));
  const errors = checks.filter((check) => check.hard && !check.ok).map((check) => check.name);
  const warnings = checks.filter((check) => !check.hard && !check.ok).map((check) => check.name);
  const report: ExportQaReport = {
    file: resolved,
    ok: errors.length === 0,
    target,
    checks,
    errors,
    warnings,
  };
  return { report, findings: exportQaFindings(report) };
}
