import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  DEFAULT_SOUND_QA_THRESHOLDS,
  analyzeVoiceQuality,
  auditVoiceChain,
  checkSoundQa,
} from '../src/sound-qa.js';
import type {
  SoundQaCheck,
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
 * Builds one synthetic voice signal: a 220 Hz tone during two speech
 * windows separated by one 0.4 s gap, so the gap-tail check has a
 * measured inner speech gap.
 *
 * @returns Mono samples at 16 kHz.
 */
function speechSignal(): Float32Array {
  const durationSeconds = 1.2;
  const totalSamples = Math.round(SAMPLE_RATE * durationSeconds);
  const samples = new Float32Array(totalSamples);
  for (let index = 0; index < totalSamples; index += 1) {
    const seconds = index / SAMPLE_RATE;
    const inSpeech = (seconds >= 0 && seconds < 0.4) || (seconds >= 0.8 && seconds < 1.2);
    if (inSpeech) {
      samples[index] = 0.25 * Math.sin(2 * Math.PI * 220 * seconds);
    }
  }
  return samples;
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
    const scaled = Float32Array.from(dry, (sample) => sample * 0.1);
    const metrics = analyzeVoiceQuality({ raw: stereo(dry), processed: stereo(scaled) });
    expect(metrics.spectralDeltaDb).not.toBeNull();
    expect(metrics.spectralDeltaDb ?? 0).toBeGreaterThan(
      DEFAULT_SOUND_QA_THRESHOLDS.maxSpectralDeltaDb,
    );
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

  it('fails a silent chain swap with CR-E7012 when audio no longer matches raw', async () => {
    const dir = scratchDir();
    const dry = speechSignal();
    const scaled = Float32Array.from(dry, (sample) => sample * 0.1);
    const rawPath = join(dir, 'raw.wav');
    const scaledPath = join(dir, 'scaled.wav');
    writeWav(rawPath, dry);
    writeWav(scaledPath, scaled);
    const result = await checkSoundQa({
      processedPath: scaledPath,
      rawPath,
      declaredVoiceChain: ['raw'],
      appliedVoiceChain: ['raw'],
      rawMic: true,
      scratchDir: dir,
    });
    expect(result.findings.map((item) => item.code)).toContain('CR-E7012');
    expect(checkNamed(result, 'voice_spectral_delta').ok).toBe(false);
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
