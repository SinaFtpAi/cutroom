/**
 * Sound QA runner: decodes the processed and raw voice files, applies
 * the chain audit and quality checks, and builds the report and findings.
 */
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { finding } from '@cutwright/core';
import type { Finding } from '@cutwright/core';

import { LOCAL_MEDIA_PROTOCOLS } from '../media-runner.js';
import type { MediaCommandOptions } from '../media-runner.js';

import { auditVoiceChain } from './chain.js';
import { analyzeVoiceQuality, resolveSoundQaThresholds } from './metrics.js';
import { runCommand, runMediaCommand, soundQaFailure } from './runtime.js';
import {
  SOUND_QA_CHECK_CODES,
  SOUND_QA_MAX_ANALYSIS_SECONDS,
  SOUND_QA_MAX_DECODED_BYTES,
  SOUND_QA_MEMORY_MB,
  SOUND_QA_SAMPLE_RATE,
} from './types.js';
import type {
  SoundQaCheck,
  SoundQaCommandRunner,
  SoundQaOptions,
  SoundQaResult,
  SoundQaThresholds,
  VoiceAudioSamples,
  VoiceQualityMetrics,
} from './types.js';

/**
 * Decodes one media file to interleaved 16 kHz stereo float PCM through
 * FFmpeg under the memory cap, refusing oversized decodes (C9).
 *
 * @param filePath - Media file to decode.
 * @param rawPath - Scratch path for the raw PCM file.
 * @param runner - Command runner.
 * @param options - Signal and memory cap.
 * @returns Decoded stereo samples.
 * @throws {CutwrightError} CR-E2001 when FFmpeg fails or the file has no samples.
 */
async function decodeAudioFile(
  filePath: string,
  rawPath: string,
  runner: SoundQaCommandRunner,
  options: MediaCommandOptions,
): Promise<VoiceAudioSamples> {
  await runCommand(
    runner,
    [
      'ffmpeg',
      '-nostdin',
      '-hide_banner',
      '-v',
      'error',
      '-y',
      '-protocol_whitelist',
      LOCAL_MEDIA_PROTOCOLS,
      '-threads',
      '2',
      '-i',
      filePath,
      '-vn',
      '-ac',
      '2',
      '-ar',
      String(SOUND_QA_SAMPLE_RATE),
      '-t',
      String(SOUND_QA_MAX_ANALYSIS_SECONDS),
      '-f',
      'f32le',
      rawPath,
    ],
    options,
  );
  try {
    const info = await stat(rawPath);
    if (info.size > SOUND_QA_MAX_DECODED_BYTES) {
      throw soundQaFailure(
        `decoded audio for ${filePath} is ${String(info.size)} bytes, over the ${String(SOUND_QA_MAX_DECODED_BYTES)} byte cap`,
        { path: filePath, reason: 'decode-too-large', bytes: info.size },
      );
    }
    let buffer: Buffer;
    try {
      buffer = await readFile(rawPath);
    } catch (error) {
      throw soundQaFailure(
        `could not read the decoded PCM for ${filePath}`,
        { path: filePath, reason: 'decode-unreadable' },
        error,
      );
    }
    const sampleCount = Math.floor(buffer.length / 4);
    if (sampleCount < 2) {
      throw soundQaFailure(`audio file ${filePath} decoded to no stereo samples`, {
        path: filePath,
        reason: 'empty-audio',
      });
    }
    const samples = new Float32Array(sampleCount);
    const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    for (let index = 0; index < sampleCount; index += 1) {
      samples[index] = view.getFloat32(index * 4, true);
    }
    return { sampleRate: SOUND_QA_SAMPLE_RATE, channels: 2, samples };
  } finally {
    await rm(rawPath, { force: true }).catch(() => undefined);
  }
}

/**
 * Formats one metric for a report detail or finding message.
 *
 * @param value - Measured number or null.
 * @returns Two-decimal text, or `n/a` when unmeasured.
 */
function formatMetric(value: number | null): string {
  return value === null ? 'n/a' : value.toFixed(2);
}

/**
 * Builds the three quality check results from measured metrics.
 *
 * @param metrics - Measured voice-quality metrics.
 * @param thresholds - Threshold table in effect.
 * @param hasRawReference - Whether a raw reference was decoded.
 * @returns Gap-tail, correlation and spectral checks in report order.
 */
function qualityChecks(
  metrics: VoiceQualityMetrics,
  thresholds: SoundQaThresholds,
  hasRawReference: boolean,
): SoundQaCheck[] {
  const gapMeasured = metrics.gapTailEnergyDb !== null;
  const gapExcessOk =
    metrics.gapTailExcessDb === null || metrics.gapTailExcessDb <= thresholds.maxGapTailExcessDb;
  const gapOk =
    !gapMeasured ||
    ((metrics.gapTailEnergyDb ?? 0) <= thresholds.maxGapTailEnergyDb && gapExcessOk);
  const correlationOk =
    metrics.leftRightCorrelation === null ||
    metrics.leftRightCorrelation >= thresholds.minStereoCorrelation;
  const spectralMeasured = metrics.spectralDeltaDb !== null;
  const spectralOk =
    !spectralMeasured || (metrics.spectralDeltaDb ?? 0) <= thresholds.maxSpectralDeltaDb;
  return [
    {
      name: 'voice_gap_tail',
      ok: gapOk,
      detail: gapMeasured
        ? `speech-gap tail ${formatMetric(metrics.gapTailEnergyDb)} dBFS (max ${String(thresholds.maxGapTailEnergyDb)}), excess over raw ${formatMetric(metrics.gapTailExcessDb)} dB (max ${String(thresholds.maxGapTailExcessDb)})`
        : 'no inner speech gaps to measure',
      hard: true,
    },
    {
      name: 'voice_stereo_correlation',
      ok: correlationOk,
      detail:
        metrics.leftRightCorrelation === null
          ? 'mono audio has no left/right pair'
          : `L/R correlation ${formatMetric(metrics.leftRightCorrelation)} (min ${String(thresholds.minStereoCorrelation)})`,
      hard: true,
    },
    {
      name: 'voice_spectral_delta',
      ok: spectralOk,
      detail: spectralMeasured
        ? `spectrogram delta against raw ${formatMetric(metrics.spectralDeltaDb)} dB (max ${String(thresholds.maxSpectralDeltaDb)})`
        : hasRawReference
          ? 'no speech frames to compare against raw'
          : 'raw reference not provided; spectral delta not measured',
      hard: true,
    },
  ];
}

/**
 * Builds the registered finding for one failed quality check.
 *
 * @param check - Failed quality check.
 * @param metrics - Measured metrics attached to finding data.
 * @param thresholds - Threshold table in effect.
 * @returns The registered finding.
 */
function qualityFinding(
  check: SoundQaCheck,
  metrics: VoiceQualityMetrics,
  thresholds: SoundQaThresholds,
): Finding {
  if (check.name === 'voice_gap_tail') {
    return finding(SOUND_QA_CHECK_CODES.voice_gap_tail, {
      message: `Sound QA check 'voice_gap_tail' failed: speech-gap tail ${formatMetric(metrics.gapTailEnergyDb)} dBFS (max ${String(thresholds.maxGapTailEnergyDb)}), excess over raw ${formatMetric(metrics.gapTailExcessDb)} dB (max ${String(thresholds.maxGapTailExcessDb)}).`,
      data: { check: check.name, ...metrics },
    });
  }
  if (check.name === 'voice_stereo_correlation') {
    return finding(SOUND_QA_CHECK_CODES.voice_stereo_correlation, {
      message: `Sound QA check 'voice_stereo_correlation' failed: L/R correlation ${formatMetric(metrics.leftRightCorrelation)} (min ${String(thresholds.minStereoCorrelation)}).`,
      data: { check: check.name, ...metrics },
    });
  }
  return finding(SOUND_QA_CHECK_CODES.voice_spectral_delta, {
    message: `Sound QA check 'voice_spectral_delta' failed: spectrogram delta against raw ${formatMetric(metrics.spectralDeltaDb)} dB (max ${String(thresholds.maxSpectralDeltaDb)}).`,
    data: { check: check.name, ...metrics },
  });
}

/**
 * Runs the voice chain audit and numeric voice-quality checks over one
 * final media file and its optional raw microphone reference.
 *
 * @param options - Paths, chain declaration, thresholds and runner seam.
 * @returns The complete report and every registered finding.
 * @throws {CutwrightError} CR-E2001 when an input or FFmpeg decode fails.
 */
export async function checkSoundQa(options: SoundQaOptions): Promise<SoundQaResult> {
  const thresholds = resolveSoundQaThresholds(options.thresholds);
  const declared = [...options.declaredVoiceChain];
  const appliedVoiceChain: readonly string[] | undefined = (options as Partial<SoundQaOptions>)
    .appliedVoiceChain;
  if (appliedVoiceChain === undefined) {
    throw soundQaFailure('the applied voice chain is required', {
      reason: 'missing-applied-chain',
    });
  }
  const applied = [...appliedVoiceChain];
  const rawMic = options.rawMic ?? false;
  const chainAudit = auditVoiceChain({ declared, applied, rawMic });
  const runner = options.runner ?? runMediaCommand;
  const commandOptions: MediaCommandOptions = {
    memoryMb: options.memoryMb ?? SOUND_QA_MEMORY_MB,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
  const ownsScratch = options.scratchDir === undefined;
  const scratchDir = options.scratchDir ?? (await mkdtemp(join(tmpdir(), 'cutwright-sound-qa-')));
  const findings: Finding[] = [...chainAudit.findings];
  try {
    await mkdir(scratchDir, { recursive: true });
    const processed = await decodeAudioFile(
      options.processedPath,
      join(scratchDir, 'processed.f32'),
      runner,
      commandOptions,
    );
    const raw =
      options.rawPath === undefined
        ? undefined
        : await decodeAudioFile(
            options.rawPath,
            join(scratchDir, 'raw.f32'),
            runner,
            commandOptions,
          );
    const hasRawReference = raw !== undefined;
    const metrics = analyzeVoiceQuality({
      raw: raw ?? processed,
      processed,
      thresholds,
      hasRawReference,
    });
    const checks = [...chainAudit.checks, ...qualityChecks(metrics, thresholds, hasRawReference)];
    for (const check of checks) {
      if (
        !check.ok &&
        check.name !== 'voice_chain_swap' &&
        check.name !== 'voice_enhancer_forbidden'
      ) {
        findings.push(qualityFinding(check, metrics, thresholds));
      }
    }
    return {
      report: {
        ok: checks.every((check) => check.ok),
        voiceChain: chainAudit.report,
        metrics,
        checks,
        errors: checks.filter((check) => !check.ok).map((check) => check.name),
      },
      findings,
    };
  } finally {
    if (ownsScratch) {
      await rm(scratchDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
