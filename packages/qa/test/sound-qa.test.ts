import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CutroomError } from '@cutroom/core';
import { afterEach, describe, expect, it } from 'vitest';

import {
  DEFAULT_SOUND_QA_THRESHOLDS,
  analyzeVoiceQuality,
  auditVoiceChain,
  checkSoundQa,
} from '../src/sound-qa.js';
import type {
  SoundQaCheck,
  SoundQaOptions,
  SoundQaResult,
  VoiceAudioSamples,
  VoiceChainAudit,
} from '../src/sound-qa.js';

/**
 * Sound QA unit tests (task P6.12): the voice chain audit pins the
 * preset-locked chain and raw-mic rule, the pure voice-quality analysis
 * pins speech-gap tail energy, stereo correlation and spectrogram
 * delta, and the real FFmpeg checks run over synthetic WAV fixtures so
 * decode, thresholds and findings are proven end to end.
 */

/** Scratch folders created by one test, removed after it. */
const scratchDirs: string[] = [];

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Decode sample rate the sound QA uses for every comparison. */
const SAMPLE_RATE = 16_000;

/**
 * Creates one scratch folder for synthetic fixtures.
 *
 * @returns The folder path.
 */
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cutroom-sound-qa-test-'));
  scratchDirs.push(dir);
  return dir;
}

/**
 * Builds one interleaved stereo sample buffer from two channel arrays.
 *
 * @param left - Left channel samples.
 * @param right - Right channel samples (left when omitted).
 * @returns Interleaved 16 kHz stereo samples.
 */
function stereo(left: Float32Array, right: Float32Array = left): VoiceAudioSamples {
  const samples = new Float32Array(left.length * 2);
  for (let index = 0; index < left.length; index += 1) {
    const sample = left[index] ?? 0;
    samples[index * 2] = sample;
    samples[index * 2 + 1] = right[index] ?? sample;
  }
  return { sampleRate: SAMPLE_RATE, channels: 2, samples };
}

/**
 * Builds one synthetic voice signal: a tone during two speech windows
 * separated by one 0.4 s gap, so the gap-tail check has a measured
 * inner speech gap.
 *
 * @param amplitude - Peak amplitude of the tone.
 * @param frequency - Tone frequency in Hz.
 * @returns Mono samples at 16 kHz.
 */
function speechSignal(amplitude = 0.25, frequency = 220): Float32Array {
  const durationSeconds = 1.2;
  const totalSamples = Math.round(SAMPLE_RATE * durationSeconds);
  const samples = new Float32Array(totalSamples);
  for (let index = 0; index < totalSamples; index += 1) {
    const seconds = index / SAMPLE_RATE;
    const inSpeech = (seconds >= 0 && seconds < 0.4) || (seconds >= 0.8 && seconds < 1.2);
    if (inSpeech) {
      samples[index] = amplitude * Math.sin(2 * Math.PI * frequency * seconds);
    }
  }
  return samples;
}

/**
 * Adds a continuous music-bed tone over the whole signal, the artifact
 * that plays through speech gaps in a final mix.
 *
 * @param signal - Dry mono samples.
 * @param amplitude - Peak amplitude of the bed tone.
 * @param frequency - Bed tone frequency in Hz.
 * @returns Mixed mono samples.
 */
function addMusicBed(signal: Float32Array, amplitude = 0.08, frequency = 330): Float32Array {
  const mixed = new Float32Array(signal.length);
  for (let index = 0; index < signal.length; index += 1) {
    const seconds = index / SAMPLE_RATE;
    mixed[index] =
      (signal[index] ?? 0) + amplitude * Math.sin(2 * Math.PI * frequency * seconds);
  }
  return mixed;
}

/**
 * Applies one constant gain in dB to mono samples, matching the
 * loudness master applied to a final mix.
 *
 * @param samples - Mono samples.
 * @param gainDb - Gain in dB.
 * @returns Scaled mono samples.
 */
function applyGainDb(samples: Float32Array, gainDb: number): Float32Array {
  const gain = 10 ** (gainDb / 20);
  return Float32Array.from(samples, (sample) => sample * gain);
}

/**
 * Adds an artificial reverb tail by summing a delayed copy of the dry
 * signal, the shower or room artifact the gap-tail check must catch.
 *
 * @param dry - Dry mono samples.
 * @param delaySeconds - Delay of the echo tap.
 * @param gain - Echo tap gain.
 * @returns Wet mono samples.
 */
function addReverbTail(dry: Float32Array, delaySeconds = 0.25, gain = 0.4): Float32Array {
  const delaySamples = Math.round(SAMPLE_RATE * delaySeconds);
  const wet = new Float32Array(dry.length);
  for (let index = 0; index < dry.length; index += 1) {
    const drySample = dry[index] ?? 0;
    const delayed = index >= delaySamples ? (dry[index - delaySamples] ?? 0) : 0;
    wet[index] = drySample + gain * delayed;
  }
  return wet;
}

/**
 * Writes one 16-bit PCM stereo WAV file FFmpeg can decode.
 *
 * @param path - File path to write.
 * @param left - Left channel samples.
 * @param right - Right channel samples.
 * @returns Nothing.
 */
function writeWav(path: string, left: Float32Array, right: Float32Array = left): void {
  const frameCount = left.length;
  const dataBytes = frameCount * 2 * 2;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(2, 22);
  buffer.writeUInt32LE(SAMPLE_RATE, 24);
  buffer.writeUInt32LE(SAMPLE_RATE * 2 * 2, 28);
  buffer.writeUInt16LE(2 * 2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataBytes, 40);
  for (let index = 0; index < frameCount; index += 1) {
    const leftClamped = Math.max(-1, Math.min(1, left[index] ?? 0));
    const rightClamped = Math.max(-1, Math.min(1, right[index] ?? 0));
    buffer.writeInt16LE(Math.round(leftClamped * 32_767), 44 + index * 4);
    buffer.writeInt16LE(Math.round(rightClamped * 32_767), 46 + index * 4);
  }
  writeFileSync(path, buffer);
}

/**
 * Finds one named check in a sound QA result.
 *
 * @param result - Sound QA result.
 * @param name - Check name.
 * @returns The matching check.
 */
function checkNamed(result: SoundQaResult, name: SoundQaCheck['name']): SoundQaCheck {
  const check = result.report.checks.find((candidate) => candidate.name === name);
  expect(check, `check ${name}`).toBeDefined();
  if (check === undefined) {
    throw new Error(`missing check ${name}`);
  }
  return check;
}

describe('voice chain audit (P6.12)', () => {
  it('passes a preset-approved chain that matches what the run applied', () => {
    const audit: VoiceChainAudit = auditVoiceChain({
      declared: ['voice-clean:deepfilternet'],
      applied: ['voice-clean:deepfilternet'],
      rawMic: false,
    });
    expect(audit.report).toMatchObject({
      declared: ['voice-clean:deepfilternet'],
      applied: ['voice-clean:deepfilternet'],
      rawMic: false,
      ok: true,
    });
    expect(audit.findings).toEqual([]);
  });

  it('emits CR-E7008 when the run silently swaps the declared chain', () => {
    const audit = auditVoiceChain({
      declared: ['voice-clean:deepfilternet'],
      applied: ['raw'],
      rawMic: false,
    });
    expect(audit.report.ok).toBe(false);
    expect(audit.findings.map((item) => item.code)).toEqual(['CR-E7008']);
    expect(audit.findings[0]?.data).toMatchObject({
      declared: ['voice-clean:deepfilternet'],
      applied: ['raw'],
    });
  });

  it('emits CR-E7009 when a raw-mic preset gets a voice enhancer', () => {
    const audit = auditVoiceChain({
      declared: ['raw'],
      applied: ['voice-enhance:mossformer2'],
      rawMic: true,
    });
    expect(audit.report.ok).toBe(false);
    expect(audit.findings.map((item) => item.code)).toEqual(['CR-E7009']);
    expect(audit.findings[0]?.data).toMatchObject({
      enhancerStages: ['voice-enhance:mossformer2'],
      rawMic: true,
    });
  });

  it('passes the clean raw mic chain', () => {
    const audit = auditVoiceChain({ declared: ['raw'], applied: ['raw'], rawMic: true });
    expect(audit.report.ok).toBe(true);
    expect(audit.findings).toEqual([]);
  });

  it('matches stage tokens after separator variants and treats off or disabled enhancer stages as inactive', () => {
    const separatorAudit = auditVoiceChain({
      declared: ['voice-clean:deepfilternet'],
      applied: ['voice-clean: deepfilternet'],
      rawMic: false,
    });
    expect(separatorAudit.findings).toEqual([]);
    expect(separatorAudit.report.ok).toBe(true);

    for (const stage of ['voice-enhance:off', 'voice-enhance:disabled', 'unenhanced']) {
      const audit = auditVoiceChain({ declared: [stage], applied: [stage], rawMic: true });
      expect(audit.findings, stage).toEqual([]);
      expect(audit.report.ok, stage).toBe(true);
    }
  });

  it('records the effective raw-mic rule and states the swap is subsumed by CR-E7009', () => {
    const audit = auditVoiceChain({
      declared: ['raw'],
      applied: ['voice-enhance:mossformer2'],
      rawMic: false,
    });
    expect(audit.findings.map((item) => item.code)).toEqual(['CR-E7009']);
    expect(audit.report.rawMic).toBe(true);
    expect(audit.report.ok).toBe(false);
    const swapCheck = audit.checks.find((check) => check.name === 'voice_chain_swap');
    expect(swapCheck?.detail).toContain('CR-E7009');
    expect(swapCheck?.detail).toContain('subsumed');
  });
});

describe('voice quality analysis (P6.12)', () => {
  it('measures clean raw audio with no tail excess, full correlation and zero spectral delta', () => {
    const dry = speechSignal();
    const audio = stereo(dry);
    const metrics = analyzeVoiceQuality({ raw: audio, processed: audio });
    expect(metrics.speechGapSeconds).toBeGreaterThan(0.3);
    expect(metrics.gapTailEnergyDb).toBeLessThanOrEqual(
      DEFAULT_SOUND_QA_THRESHOLDS.maxGapTailEnergyDb,
    );
    expect(metrics.gapTailExcessDb).toBeCloseTo(0, 5);
    expect(metrics.leftRightCorrelation).toBeCloseTo(1, 5);
    expect(metrics.spectralDeltaDb).toBeCloseTo(0, 5);
  });

  it('measures an artificial reverb tail above the speech-gap tail limits', () => {
    const dry = speechSignal();
    const wet = addReverbTail(dry);
    const metrics = analyzeVoiceQuality({ raw: stereo(dry), processed: stereo(wet) });
    expect(metrics.gapTailEnergyDb).not.toBeNull();
    expect(metrics.gapTailEnergyDb ?? -200).toBeGreaterThan(
      DEFAULT_SOUND_QA_THRESHOLDS.maxGapTailEnergyDb,
    );
    expect(metrics.gapTailExcessDb ?? 0).toBeGreaterThan(
      DEFAULT_SOUND_QA_THRESHOLDS.maxGapTailExcessDb,
    );
  });

  it('measures uncorrelated and inverted stereo channels on L/R correlation', () => {
    const left = speechSignal();
    const right = new Float32Array(left.length);
    for (let index = 0; index < left.length; index += 1) {
      const seconds = index / SAMPLE_RATE;
      right[index] = 0.2 * Math.sin(2 * Math.PI * 440 * seconds);
    }
    const uncorrelated = analyzeVoiceQuality({
      raw: stereo(left),
      processed: stereo(left, right),
    });
    expect(uncorrelated.leftRightCorrelation).not.toBeNull();
    expect(Math.abs(uncorrelated.leftRightCorrelation ?? 0)).toBeLessThan(
      DEFAULT_SOUND_QA_THRESHOLDS.minStereoCorrelation,
    );

    const invertedRight = Float32Array.from(left, (sample) => -sample);
    const inverted = analyzeVoiceQuality({
      raw: stereo(left),
      processed: stereo(left, invertedRight),
    });
    expect(inverted.leftRightCorrelation ?? 0).toBeLessThan(
      DEFAULT_SOUND_QA_THRESHOLDS.minStereoCorrelation,
    );
  });

  it('measures a processed signal far from raw on spectrogram delta', () => {
    const dry = speechSignal();
    const altered = speechSignal(0.25, 660);
    const metrics = analyzeVoiceQuality({ raw: stereo(dry), processed: stereo(altered) });
    expect(metrics.spectralDeltaDb).not.toBeNull();
    expect(metrics.spectralDeltaDb ?? 0).toBeGreaterThan(
      DEFAULT_SOUND_QA_THRESHOLDS.maxSpectralDeltaDb,
    );
  });

  it('gain-aligns a 12 dB shift and excludes a steady bed from speech gaps', () => {
    const dry = speechSignal(0.15);
    const processed = addMusicBed(applyGainDb(dry, 12));
    const metrics = analyzeVoiceQuality({ raw: stereo(dry), processed: stereo(processed) });
    expect(metrics.gapTailEnergyDb).not.toBeNull();
    expect(metrics.gapTailEnergyDb ?? 0).toBeLessThanOrEqual(
      DEFAULT_SOUND_QA_THRESHOLDS.maxGapTailEnergyDb,
    );
    expect(metrics.gapTailExcessDb ?? 0).toBeLessThanOrEqual(
      DEFAULT_SOUND_QA_THRESHOLDS.maxGapTailExcessDb,
    );
    expect(metrics.spectralDeltaDb).not.toBeNull();
    expect(metrics.spectralDeltaDb ?? 100).toBeLessThanOrEqual(
      DEFAULT_SOUND_QA_THRESHOLDS.maxSpectralDeltaDb,
    );
  });

  it('rejects invalid threshold values with CR-E2001 instead of skipping checks', () => {
    const audio = stereo(speechSignal());
    for (const thresholds of [
      { stftWindowSamples: 300 },
      { frameSeconds: 0 },
      { stftHopSamples: 0 },
    ]) {
      let caught: unknown;
      try {
        analyzeVoiceQuality({ raw: audio, processed: audio, thresholds });
      } catch (error) {
        caught = error;
      }
      expect(caught, JSON.stringify(thresholds)).toBeInstanceOf(CutroomError);
      expect((caught as CutroomError).finding.code, JSON.stringify(thresholds)).toBe('CR-E2001');
      expect((caught as CutroomError).finding.data, JSON.stringify(thresholds)).toMatchObject({
        reason: 'invalid-threshold',
      });
    }
  });

  it('bounds gap analysis to the shorter processed buffer instead of counting missing frames as silence', () => {
    const dry = speechSignal();
    const wet = addReverbTail(dry);
    const truncated = wet.slice(0, Math.round(SAMPLE_RATE * 0.7));
    const metrics = analyzeVoiceQuality({
      raw: stereo(dry),
      processed: stereo(truncated),
    });
    expect(metrics.speechGapSeconds).toBeLessThanOrEqual(0.31);
    expect(metrics.speechGapSeconds).toBeGreaterThan(0.28);
    expect(metrics.gapTailEnergyDb ?? 0).toBeGreaterThan(
      DEFAULT_SOUND_QA_THRESHOLDS.maxGapTailEnergyDb,
    );
  });

  it('rejects mismatched sample rates with CR-E2001', () => {
    const dry = speechSignal();
    const raw = { ...stereo(dry), sampleRate: 8_000 };
    let caught: unknown;
    try {
      analyzeVoiceQuality({ raw, processed: stereo(dry) });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CutroomError);
    expect((caught as CutroomError).finding.code).toBe('CR-E2001');
    expect((caught as CutroomError).finding.data).toMatchObject({
      reason: 'sample-rate-mismatch',
    });
  });
});

describe('sound QA end to end on synthetic WAV fixtures (P6.12)', () => {
  it('passes a clean raw mic fixture', async () => {
    const dir = scratchDir();
    const dry = speechSignal();
    const rawPath = join(dir, 'raw.wav');
    writeWav(rawPath, dry);
    const result = await checkSoundQa({
      processedPath: rawPath,
      rawPath,
      declaredVoiceChain: ['raw'],
      appliedVoiceChain: ['raw'],
      rawMic: true,
      scratchDir: dir,
    });
    expect(result.report.ok).toBe(true);
    expect(result.findings).toEqual([]);
    expect(result.report.voiceChain).toEqual({
      declared: ['raw'],
      applied: ['raw'],
      rawMic: true,
      ok: true,
    });
    expect(checkNamed(result, 'voice_gap_tail').ok).toBe(true);
    expect(checkNamed(result, 'voice_stereo_correlation').ok).toBe(true);
    expect(checkNamed(result, 'voice_spectral_delta').ok).toBe(true);
    expect(result.report.metrics.spectralDeltaDb ?? 1).toBeLessThan(1);
  });

  it('fails a reverb-tail fixture with CR-E7010', async () => {
    const dir = scratchDir();
    const dry = speechSignal();
    const wet = addReverbTail(dry);
    const rawPath = join(dir, 'raw.wav');
    const wetPath = join(dir, 'wet.wav');
    writeWav(rawPath, dry);
    writeWav(wetPath, wet);
    const result = await checkSoundQa({
      processedPath: wetPath,
      rawPath,
      declaredVoiceChain: ['raw'],
      appliedVoiceChain: ['raw'],
      rawMic: true,
      scratchDir: dir,
    });
    expect(result.report.ok).toBe(false);
    expect(result.findings.map((item) => item.code)).toContain('CR-E7010');
    expect(checkNamed(result, 'voice_gap_tail').ok).toBe(false);
  });

  it('fails phase-inverted stereo with CR-E7011', async () => {
    const dir = scratchDir();
    const dry = speechSignal();
    const inverted = Float32Array.from(dry, (sample) => -sample);
    const rawPath = join(dir, 'raw.wav');
    const invertedPath = join(dir, 'inverted.wav');
    writeWav(rawPath, dry);
    writeWav(invertedPath, dry, inverted);
    const result = await checkSoundQa({
      processedPath: invertedPath,
      rawPath,
      declaredVoiceChain: ['raw'],
      appliedVoiceChain: ['raw'],
      rawMic: true,
      scratchDir: dir,
    });
    expect(result.findings.map((item) => item.code)).toContain('CR-E7011');
    expect(checkNamed(result, 'voice_stereo_correlation').ok).toBe(false);
  });

  it('emits CR-E7008 for a true chain swap through checkSoundQa', async () => {
    const dir = scratchDir();
    const dry = speechSignal();
    const rawPath = join(dir, 'raw.wav');
    writeWav(rawPath, dry);
    const result = await checkSoundQa({
      processedPath: rawPath,
      rawPath,
      declaredVoiceChain: ['voice-clean:deepfilternet'],
      appliedVoiceChain: ['raw'],
      rawMic: false,
      scratchDir: dir,
    });
    expect(result.report.ok).toBe(false);
    expect(result.findings.map((item) => item.code)).toContain('CR-E7008');
    expect(result.report.voiceChain.ok).toBe(false);
    expect(checkNamed(result, 'voice_chain_swap').ok).toBe(false);
  });

  it('fails an altered voice spectrum with CR-E7012', async () => {
    const dir = scratchDir();
    const dry = speechSignal();
    const altered = speechSignal(0.25, 660);
    const rawPath = join(dir, 'raw.wav');
    const alteredPath = join(dir, 'altered.wav');
    writeWav(rawPath, dry);
    writeWav(alteredPath, altered);
    const result = await checkSoundQa({
      processedPath: alteredPath,
      rawPath,
      declaredVoiceChain: ['raw'],
      appliedVoiceChain: ['raw'],
      rawMic: true,
      scratchDir: dir,
    });
    expect(result.findings.map((item) => item.code)).toContain('CR-E7012');
    expect(checkNamed(result, 'voice_spectral_delta').ok).toBe(false);
  });

  it('passes a 12 dB gain shift with a bed in the gaps while a reverb tail still fails', async () => {
    const dir = scratchDir();
    const dry = speechSignal(0.15);
    const cleanFinal = addMusicBed(applyGainDb(dry, 12));
    const wetFinal = addMusicBed(applyGainDb(addReverbTail(dry), 12));
    const rawPath = join(dir, 'raw.wav');
    const cleanPath = join(dir, 'clean-final.wav');
    const wetPath = join(dir, 'wet-final.wav');
    writeWav(rawPath, dry);
    writeWav(cleanPath, cleanFinal);
    writeWav(wetPath, wetFinal);

    const clean = await checkSoundQa({
      processedPath: cleanPath,
      rawPath,
      declaredVoiceChain: ['raw'],
      appliedVoiceChain: ['raw'],
      rawMic: true,
      scratchDir: dir,
    });
    expect(clean.findings).toEqual([]);
    expect(clean.report.ok).toBe(true);
    expect(checkNamed(clean, 'voice_gap_tail').ok).toBe(true);
    expect(checkNamed(clean, 'voice_spectral_delta').ok).toBe(true);

    const wet = await checkSoundQa({
      processedPath: wetPath,
      rawPath,
      declaredVoiceChain: ['raw'],
      appliedVoiceChain: ['raw'],
      rawMic: true,
      scratchDir: dir,
    });
    expect(wet.report.ok).toBe(false);
    expect(wet.findings.map((item) => item.code)).toContain('CR-E7010');
    expect(checkNamed(wet, 'voice_gap_tail').ok).toBe(false);
  });

  it('passes without a raw reference and reports the spectral check as unmeasured', async () => {
    const dir = scratchDir();
    const dry = speechSignal();
    const processedPath = join(dir, 'final.wav');
    writeWav(processedPath, dry);
    const result = await checkSoundQa({
      processedPath,
      declaredVoiceChain: ['raw'],
      appliedVoiceChain: ['raw'],
      rawMic: true,
      scratchDir: dir,
    });
    expect(result.report.ok).toBe(true);
    expect(result.findings).toEqual([]);
    expect(result.report.metrics.spectralDeltaDb).toBeNull();
    expect(checkNamed(result, 'voice_spectral_delta').detail).toContain(
      'raw reference not provided',
    );
  });

  it('rejects an omitted applied voice chain with CR-E2001', async () => {
    const dir = scratchDir();
    const dry = speechSignal();
    const rawPath = join(dir, 'raw.wav');
    writeWav(rawPath, dry);
    const options = {
      processedPath: rawPath,
      rawPath,
      declaredVoiceChain: ['raw'],
      rawMic: true,
      scratchDir: dir,
    } as unknown as SoundQaOptions;
    await expect(checkSoundQa(options)).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
  });

  it('rejects invalid thresholds through checkSoundQa before decoding', async () => {
    const dir = scratchDir();
    const dry = speechSignal();
    const rawPath = join(dir, 'raw.wav');
    writeWav(rawPath, dry);
    await expect(
      checkSoundQa({
        processedPath: rawPath,
        rawPath,
        declaredVoiceChain: ['raw'],
        appliedVoiceChain: ['raw'],
        rawMic: true,
        scratchDir: dir,
        thresholds: { stftWindowSamples: 300 },
      }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E2001' } });
  });

  it('passes a preset-approved chain and records its declaration', async () => {
    const dir = scratchDir();
    const dry = speechSignal();
    const approved = Float32Array.from(dry, (sample) => sample * 0.9);
    const rawPath = join(dir, 'raw.wav');
    const approvedPath = join(dir, 'approved.wav');
    writeWav(rawPath, dry);
    writeWav(approvedPath, approved);
    const result = await checkSoundQa({
      processedPath: approvedPath,
      rawPath,
      declaredVoiceChain: ['voice-clean:deepfilternet'],
      appliedVoiceChain: ['voice-clean:deepfilternet'],
      rawMic: false,
      scratchDir: dir,
    });
    expect(result.findings).toEqual([]);
    expect(result.report.ok).toBe(true);
    expect(result.report.voiceChain.declared).toEqual(['voice-clean:deepfilternet']);
    expect(result.report.voiceChain.ok).toBe(true);
    expect(checkNamed(result, 'voice_spectral_delta').ok).toBe(true);
  });

  it('flags a raw-mic preset with an enhancer in the applied chain with CR-E7009', async () => {
    const dir = scratchDir();
    const dry = speechSignal();
    const rawPath = join(dir, 'raw.wav');
    writeWav(rawPath, dry);
    const result = await checkSoundQa({
      processedPath: rawPath,
      rawPath,
      declaredVoiceChain: ['raw'],
      appliedVoiceChain: ['voice-enhance:mossformer2'],
      rawMic: true,
      scratchDir: dir,
    });
    expect(result.report.ok).toBe(false);
    expect(result.findings.map((item) => item.code)).toEqual(['CR-E7009']);
    expect(result.report.voiceChain.ok).toBe(false);
  });
});
