import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

import { CutwrightError, finding, toFrame } from '@cutwright/core';
import type { Finding } from '@cutwright/core';
import { loudnormMeasure, parseLoudnormMeasurement, probeMedia, run } from '@cutwright/media';
import type { MediaProbe } from '@cutwright/media';
import {
  CHECK_LOUDNESS_CODE,
  CHECK_MEDIA_FAILED_CODE,
  auditLoudness,
  auditMediaEdges,
  meanAbsoluteDifference,
  meanLuma,
} from '@cutwright/qa';
import type { MediaEdgeSample } from '@cutwright/qa';
import type { Preset } from '@cutwright/schema';

import type { CommandContext } from '../render.js';
import {
  CHECK_FFMPEG_MEMORY_MB,
  EDGE_SAMPLE_BYTES,
  EDGE_SAMPLE_FRAMES,
  EDGE_SAMPLE_SIZE,
} from './check-shared.js';

/**
 * Hashes one file through SHA-256 without reading it whole into memory,
 * matching the review notes store's render fingerprint.
 *
 * @param filePath - File to hash.
 * @returns Lowercase hex SHA-256 digest.
 */
export async function hashFileSha256(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(filePath), hash);
  return hash.digest('hex');
}
/**
 * Builds the edge samples of one rendered final: ffmpeg extracts the
 * first and last few frames as 32 by 32 grayscale thumbnails, and each
 * sample carries its mean luma and pixel difference from the previous
 * sample in the same region.
 *
 * @param finalPath - Rendered final media file.
 * @param probe - Probe result giving the frame total.
 * @param scratchDir - Scratch folder for the raw frame dump.
 * @param context - Run context for the memory cap and abort signal.
 * @returns Head and tail samples.
 */
async function edgeSamplesOf(
  finalPath: string,
  probe: MediaProbe,
  scratchDir: string,
  context: CommandContext,
): Promise<MediaEdgeSample[]> {
  const totalFrames = Number(probe.durationFrames);
  const sampleCount = Math.min(EDGE_SAMPLE_FRAMES, Math.max(1, totalFrames));
  const headFrames = Array.from({ length: sampleCount }, (_, index) => index);
  const tailFrames = Array.from(
    { length: sampleCount },
    (_, index) => totalFrames - sampleCount + index,
  );
  const selectedFrames = [
    ...new Set([...headFrames, ...tailFrames].filter((frame) => frame >= 0)),
  ].sort((left, right) => left - right);
  const rawPath = join(scratchDir, 'edge-samples.gray');
  const select =
    `select='lt(n,${String(sampleCount)})+gte(n,${String(totalFrames - sampleCount)})',` +
    `scale=${String(EDGE_SAMPLE_SIZE)}:${String(EDGE_SAMPLE_SIZE)},format=gray`;
  await run(
    'ffmpeg',
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      finalPath,
      '-vf',
      select,
      '-fps_mode',
      'passthrough',
      '-f',
      'rawvideo',
      rawPath,
    ],
    {
      memoryMb: CHECK_FFMPEG_MEMORY_MB,
      ...(context.signal === undefined ? {} : { signal: context.signal }),
    },
  );
  const raw = readFileSync(rawPath);
  const samples: MediaEdgeSample[] = [];
  const previousByRegion = new Map<'head' | 'tail', { frame: number; pixels: Uint8Array }>();
  for (let index = 0; index < selectedFrames.length; index += 1) {
    const frame = selectedFrames[index];
    if (frame === undefined || (index + 1) * EDGE_SAMPLE_BYTES > raw.length) {
      break;
    }
    const pixels = raw.subarray(index * EDGE_SAMPLE_BYTES, (index + 1) * EDGE_SAMPLE_BYTES);
    const regions: ('head' | 'tail')[] = [];
    if (headFrames.includes(frame)) {
      regions.push('head');
    }
    if (tailFrames.includes(frame)) {
      regions.push('tail');
    }
    for (const region of regions) {
      const previous = previousByRegion.get(region);
      samples.push({
        region,
        frame: toFrame(frame),
        meanLuma: meanLuma(pixels),
        differenceFromPrevious:
          previous === undefined ? null : meanAbsoluteDifference(previous.pixels, pixels),
      });
      previousByRegion.set(region, { frame, pixels });
    }
  }
  return samples;
}

/**
 * Runs the media audits on an existing rendered final: black or frozen
 * head and tail frames plus the loudness pre-check against the preset
 * master. A missing render skips these audits silently; media or
 * probe failures become `CR-E7605`.
 *
 * @param finalPath - Resolved published final path.
 * @param preset - Resolved preset with the loudness master.
 * @param scratchDir - Scratch folder for frame dumps.
 * @param context - Run context.
 * @returns Media findings, audited final path and probed frame count when present.
 */
export async function mediaAuditFindings(
  finalPath: string,
  preset: Preset,
  scratchDir: string,
  context: CommandContext,
): Promise<{ findings: Finding[]; auditedFinal?: string; durationFrames?: number }> {
  if (!existsSync(finalPath)) {
    return { findings: [] };
  }
  // Findings accumulate as each measurement completes so a later
  // loudnorm failure keeps the edge findings already computed.
  const findings: Finding[] = [];
  let durationFrames: number | undefined;
  try {
    const probe = await probeMedia(finalPath, {
      ...(context.signal === undefined ? {} : { signal: context.signal }),
    });
    durationFrames = Number(probe.durationFrames);
    const samples = await edgeSamplesOf(finalPath, probe, scratchDir, context);
    findings.push(...auditMediaEdges(samples));
    if (probe.audio === null) {
      findings.push(
        finding(CHECK_LOUDNESS_CODE, {
          message: 'The rendered final has no audio track to measure.',
          hint: 'Re-master the final audio to the preset loudness and true-peak ceiling, then render it again.',
          data: { final: finalPath, reason: 'no-audio' },
        }),
      );
    } else {
      const target = {
        integratedLufs: preset.sound?.master?.lufs ?? -14,
        truePeakDb: preset.sound?.master?.true_peak ?? -1.5,
      };
      const measured = await run(
        'ffmpeg',
        [
          '-nostdin',
          '-hide_banner',
          '-i',
          finalPath,
          '-vn',
          '-af',
          loudnormMeasure(target),
          '-f',
          'null',
          '-',
        ],
        {
          memoryMb: CHECK_FFMPEG_MEMORY_MB,
          ...(context.signal === undefined ? {} : { signal: context.signal }),
        },
      );
      const reading = parseLoudnormMeasurement(measured.stderrTail);
      findings.push(
        ...auditLoudness(
          {
            integratedLufs: reading.measuredIntegratedLufs,
            truePeakDb: reading.measuredTruePeakDb,
          },
          target,
        ),
      );
    }
    return { findings, auditedFinal: finalPath, durationFrames };
  } catch (error) {
    if (error instanceof CutwrightError) {
      const duration = durationFrames === undefined ? {} : { durationFrames };
      // Silent audio fails the loudnorm report parser; keep the
      // loudness pre-check code rather than the process failure code.
      if (error.finding.code === 'CR-E3003') {
        return {
          findings: [
            ...findings,
            finding(CHECK_LOUDNESS_CODE, {
              message: 'The render audio is silent or too quiet to measure loudness.',
              hint: 'Re-master the final audio to the preset loudness and true-peak ceiling, then render it again.',
              data: { final: finalPath, reason: 'unmeasurable-loudness' },
            }),
          ],
          auditedFinal: finalPath,
          ...duration,
        };
      }
      return {
        findings: [
          ...findings,
          finding(CHECK_MEDIA_FAILED_CODE, {
            message: `The render media audit could not run: ${error.finding.message}`,
            hint: 'Check the rendered final is a complete media file and ffmpeg is installed, then run check again.',
            data: { final: finalPath },
          }),
        ],
        auditedFinal: finalPath,
        ...duration,
      };
    }
    throw error;
  }
}
