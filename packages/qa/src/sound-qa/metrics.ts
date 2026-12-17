/**
 * Voice-quality metric measurement: threshold validation, speech-gap
 * tail energy, stereo correlation, spectrogram delta and FFT analysis.
 */
import {
  BED_FLOOR_TOLERANCE,
  DEFAULT_SOUND_QA_THRESHOLDS,
  SILENCE_FLOOR_DB,
  SPECTRAL_COMPARE_FLOOR_DB,
  SPECTRUM_POWER_FLOOR,
} from './types.js';
import type {
  AnalyzeVoiceQualityOptions,
  SoundQaThresholds,
  VoiceAudioSamples,
  VoiceQualityMetrics,
} from './types.js';
import { soundQaFailure } from './runtime.js';

/**
 * Downmixes one decoded audio buffer to mono float samples.
 *
 * @param audio - Decoded audio.
 * @param frameCount - Frame count to read.
 * @returns Mono samples.
 */
function monoDownmix(audio: VoiceAudioSamples, frameCount: number): Float64Array {
  const mono = new Float64Array(frameCount);
  if (audio.channels === 1) {
    for (let index = 0; index < frameCount; index += 1) {
      mono[index] = audio.samples[index] ?? 0;
    }
    return mono;
  }
  for (let index = 0; index < frameCount; index += 1) {
    const left = audio.samples[index * 2] ?? 0;
    const right = audio.samples[index * 2 + 1] ?? 0;
    mono[index] = (left + right) * 0.5;
  }
  return mono;
}

/**
 * Converts linear power to dBFS with a floor at silence.
 *
 * @param power - Mean square amplitude.
 * @returns Power in dBFS, floored at {@link SILENCE_FLOOR_DB}.
 */
function powerDb(power: number): number {
  return Math.max(SILENCE_FLOOR_DB, 10 * Math.log10(power + SPECTRUM_POWER_FLOOR));
}

/**
 * Computes the mean square amplitude of one sample span.
 *
 * @param samples - Mono samples.
 * @param start - First sample index.
 * @param end - End sample index (exclusive).
 * @returns Mean square, or 0 for an empty span.
 */
function meanSquare(samples: Float64Array, start: number, end: number): number {
  if (end <= start) {
    return 0;
  }
  let sum = 0;
  for (let index = start; index < end; index += 1) {
    const sample = samples[index] ?? 0;
    sum += sample * sample;
  }
  return sum / (end - start);
}

/**
 * Computes the Pearson correlation between the left and right channels.
 *
 * @param audio - Decoded processed audio.
 * @returns Correlation in [-1, 1], or null for mono or empty audio.
 */
function leftRightCorrelation(audio: VoiceAudioSamples): number | null {
  if (audio.channels !== 2) {
    return null;
  }
  const frameCount = Math.floor(audio.samples.length / 2);
  if (frameCount === 0) {
    return null;
  }
  let sumLeft = 0;
  let sumRight = 0;
  let sumLeftSquared = 0;
  let sumRightSquared = 0;
  let sumProduct = 0;
  for (let index = 0; index < frameCount; index += 1) {
    const left = audio.samples[index * 2] ?? 0;
    const right = audio.samples[index * 2 + 1] ?? 0;
    sumLeft += left;
    sumRight += right;
    sumLeftSquared += left * left;
    sumRightSquared += right * right;
    sumProduct += left * right;
  }
  const meanLeft = sumLeft / frameCount;
  const meanRight = sumRight / frameCount;
  const varianceLeft = sumLeftSquared / frameCount - meanLeft * meanLeft;
  const varianceRight = sumRightSquared / frameCount - meanRight * meanRight;
  const covariance = sumProduct / frameCount - meanLeft * meanRight;
  if (varianceLeft <= SPECTRUM_POWER_FLOOR && varianceRight <= SPECTRUM_POWER_FLOOR) {
    // Digital silence on both channels is effectively mono silence.
    return 1;
  }
  if (varianceLeft <= SPECTRUM_POWER_FLOOR || varianceRight <= SPECTRUM_POWER_FLOOR) {
    // One silent channel against an active one carries no shared image.
    return 0;
  }
  const correlation = covariance / Math.sqrt(varianceLeft * varianceRight);
  return Math.max(-1, Math.min(1, correlation));
}

/**
 * Multiplies one frame by the periodic Hann window and returns its log
 * magnitude spectrum via an in-place radix-2 FFT.
 *
 * @param mono - Mono samples.
 * @param offset - First sample index of the frame.
 * @param hann - Precomputed Hann window.
 * @returns Log magnitude spectrum for bins 0 to N/2 inclusive.
 */
function logSpectrum(mono: Float64Array, offset: number, hann: Float64Array): Float64Array {
  const size = hann.length;
  const real = new Float64Array(size);
  const imaginary = new Float64Array(size);
  for (let index = 0; index < size; index += 1) {
    real[index] = (mono[offset + index] ?? 0) * (hann[index] ?? 0);
  }
  // Bit-reversal permutation, then iterative Cooley-Tukey butterflies.
  for (let index = 1, reversed = 0; index < size; index += 1) {
    let bit = size >> 1;
    for (; (reversed & bit) !== 0; bit >>= 1) {
      reversed ^= bit;
    }
    reversed ^= bit;
    if (index < reversed) {
      const tempReal = real[index] ?? 0;
      real[index] = real[reversed] ?? 0;
      real[reversed] = tempReal;
      const tempImaginary = imaginary[index] ?? 0;
      imaginary[index] = imaginary[reversed] ?? 0;
      imaginary[reversed] = tempImaginary;
    }
  }
  for (let length = 2; length <= size; length <<= 1) {
    const angle = (-2 * Math.PI) / length;
    const rootReal = Math.cos(angle);
    const rootImaginary = Math.sin(angle);
    for (let start = 0; start < size; start += length) {
      let currentReal = 1;
      let currentImaginary = 0;
      const half = length >> 1;
      for (let offsetInLength = 0; offsetInLength < half; offsetInLength += 1) {
        const firstIndex = start + offsetInLength;
        const secondIndex = firstIndex + half;
        const firstReal = real[firstIndex] ?? 0;
        const firstImaginary = imaginary[firstIndex] ?? 0;
        const secondReal = real[secondIndex] ?? 0;
        const secondImaginary = imaginary[secondIndex] ?? 0;
        const productReal = secondReal * currentReal - secondImaginary * currentImaginary;
        const productImaginary = secondReal * currentImaginary + secondImaginary * currentReal;
        real[firstIndex] = firstReal + productReal;
        imaginary[firstIndex] = firstImaginary + productImaginary;
        real[secondIndex] = firstReal - productReal;
        imaginary[secondIndex] = firstImaginary - productImaginary;
        const nextReal = currentReal * rootReal - currentImaginary * rootImaginary;
        currentImaginary = currentReal * rootImaginary + currentImaginary * rootReal;
        currentReal = nextReal;
      }
    }
  }
  const halfSize = (size >> 1) + 1;
  const magnitudes = new Float64Array(halfSize);
  for (let bin = 0; bin < halfSize; bin += 1) {
    const magnitude = Math.sqrt(
      (real[bin] ?? 0) * (real[bin] ?? 0) + (imaginary[bin] ?? 0) * (imaginary[bin] ?? 0),
    );
    magnitudes[bin] = 20 * Math.log10(magnitude + SPECTRUM_POWER_FLOOR);
  }
  return magnitudes;
}

/**
 * Resolves threshold overrides over the defaults and rejects invalid
 * values so a misconfigured check never skips a required measurement.
 *
 * @param overrides - Partial threshold table from options.
 * @returns The complete validated threshold table.
 * @throws {CutwrightError} CR-E2001 when a threshold cannot be measured.
 */
export function resolveSoundQaThresholds(
  overrides?: Partial<SoundQaThresholds>,
): SoundQaThresholds {
  const thresholds: SoundQaThresholds = {
    ...DEFAULT_SOUND_QA_THRESHOLDS,
    ...overrides,
  };
  const invalid: string[] = [];
  const windowSamples = thresholds.stftWindowSamples;
  if (
    !Number.isFinite(windowSamples) ||
    windowSamples < 2 ||
    !Number.isInteger(windowSamples) ||
    !Number.isInteger(Math.log2(windowSamples))
  ) {
    invalid.push(
      `stftWindowSamples must be a power of two at least 2 (got ${String(windowSamples)})`,
    );
  }
  if (!Number.isFinite(thresholds.frameSeconds) || thresholds.frameSeconds <= 0) {
    invalid.push(`frameSeconds must be positive (got ${String(thresholds.frameSeconds)})`);
  }
  if (
    !Number.isFinite(thresholds.stftHopSamples) ||
    !Number.isInteger(thresholds.stftHopSamples) ||
    thresholds.stftHopSamples <= 0
  ) {
    invalid.push(
      `stftHopSamples must be a positive integer (got ${String(thresholds.stftHopSamples)})`,
    );
  }
  if (invalid.length > 0) {
    throw soundQaFailure(`invalid sound QA thresholds: ${invalid.join('; ')}`, {
      reason: 'invalid-threshold',
      invalid,
    });
  }
  return thresholds;
}

/**
 * Measures the numeric voice-quality metrics of one processed voice
 * against the raw reference.
 *
 * @param options - Raw and processed samples plus thresholds.
 * @returns The measured metrics.
 * @throws {CutwrightError} CR-E2001 when thresholds are invalid or the
 *   two sample rates disagree.
 */
export function analyzeVoiceQuality(options: AnalyzeVoiceQualityOptions): VoiceQualityMetrics {
  const thresholds = resolveSoundQaThresholds(options.thresholds);
  if (options.raw.sampleRate !== options.processed.sampleRate) {
    throw soundQaFailure(
      `raw sample rate ${String(options.raw.sampleRate)} Hz does not match processed sample rate ${String(options.processed.sampleRate)} Hz`,
      { reason: 'sample-rate-mismatch' },
    );
  }
  const hasRawReference = options.hasRawReference ?? true;
  const sampleRate = options.processed.sampleRate;
  const processedFrames = Math.floor(options.processed.samples.length / options.processed.channels);
  const rawFrames = Math.floor(options.raw.samples.length / options.raw.channels);
  const processedMono = monoDownmix(options.processed, processedFrames);
  const rawMono = hasRawReference ? monoDownmix(options.raw, rawFrames) : processedMono;
  const frameSize = Math.max(1, Math.round(sampleRate * thresholds.frameSeconds));
  // Bound the frame grid to the shorter buffer so a short processed
  // buffer never counts missing frames as silent gap and dilutes tails.
  const frameCount = Math.floor(Math.min(rawMono.length, processedMono.length) / frameSize);
  const speech: boolean[] = [];
  for (let frame = 0; frame < frameCount; frame += 1) {
    const start = frame * frameSize;
    speech.push(powerDb(meanSquare(rawMono, start, start + frameSize)) > thresholds.silenceDb);
  }
  let rawSpeechPower = 0;
  let processedSpeechPower = 0;
  let speechFrameCount = 0;
  for (let frame = 0; frame < frameCount; frame += 1) {
    if (speech[frame] !== true) {
      continue;
    }
    const start = frame * frameSize;
    rawSpeechPower += meanSquare(rawMono, start, start + frameSize);
    processedSpeechPower += meanSquare(processedMono, start, start + frameSize);
    speechFrameCount += 1;
  }
  // A loudness master shifts the whole voice by one gain; align the
  // spectrogram to that gain so only timbre changes count as a delta.
  const speechGainDb =
    hasRawReference &&
    speechFrameCount > 0 &&
    rawSpeechPower > SPECTRUM_POWER_FLOOR &&
    processedSpeechPower > SPECTRUM_POWER_FLOOR
      ? 10 * Math.log10(processedSpeechPower / rawSpeechPower)
      : 0;
  // Speech gaps are inner non-speech runs between the first and last
  // speech frame; leading and trailing room tone are not tails.
  const firstSpeech = speech.indexOf(true);
  const lastSpeech = speech.lastIndexOf(true);
  let gapFrameCount = 0;
  let processedTailPower = 0;
  let rawGapPower = 0;
  if (firstSpeech >= 0 && lastSpeech > firstSpeech) {
    const start = firstSpeech;
    const end = lastSpeech;
    let frame = start;
    while (frame <= end) {
      if (speech[frame] === true) {
        frame += 1;
        continue;
      }
      const gapStart = frame;
      while (frame <= end && speech[frame] !== true) {
        frame += 1;
      }
      const gapFrames = frame - gapStart;
      if (gapFrames * thresholds.frameSeconds + 1e-9 < thresholds.minGapSeconds) {
        continue;
      }
      const processedPowers: number[] = [];
      const rawPowers: number[] = [];
      for (let gapFrame = gapStart; gapFrame < frame; gapFrame += 1) {
        const sampleStart = gapFrame * frameSize;
        processedPowers.push(meanSquare(processedMono, sampleStart, sampleStart + frameSize));
        rawPowers.push(meanSquare(rawMono, sampleStart, sampleStart + frameSize));
      }
      // A music bed plays through the whole gap, so its power is the
      // floor of the gap's frame powers. Subtracting that floor removes
      // the bed while a decaying reverb tail stays above it.
      let bedFloorPower = Number.POSITIVE_INFINITY;
      for (const power of processedPowers) {
        bedFloorPower = Math.min(bedFloorPower, power);
      }
      const bedRemovedPower = bedFloorPower * (1 + BED_FLOOR_TOLERANCE);
      for (let index = 0; index < processedPowers.length; index += 1) {
        processedTailPower += Math.max(0, (processedPowers[index] ?? 0) - bedRemovedPower);
        rawGapPower += rawPowers[index] ?? 0;
        gapFrameCount += 1;
      }
    }
  }
  const hasGap = gapFrameCount > 0;
  const gapTailEnergyDb = hasGap ? powerDb(processedTailPower / gapFrameCount) : null;
  const rawGapTailEnergyDb =
    hasGap && hasRawReference ? powerDb(rawGapPower / gapFrameCount) : null;
  const gapTailExcessDb =
    gapTailEnergyDb !== null && rawGapTailEnergyDb !== null
      ? gapTailEnergyDb - rawGapTailEnergyDb
      : null;

  // Spectrogram delta compares speech frames only, so a reverb tail in
  // a gap is owned by the tail check and not double-counted here.
  let spectralTotal = 0;
  let spectralBins = 0;
  let comparedSpectralFrames = 0;
  const windowSize = thresholds.stftWindowSamples;
  const hopSize = thresholds.stftHopSamples;
  const minLength = Math.min(rawMono.length, processedMono.length);
  if (hasRawReference) {
    const hann = new Float64Array(windowSize);
    for (let index = 0; index < windowSize; index += 1) {
      hann[index] = 0.5 * (1 - Math.cos((2 * Math.PI * index) / (windowSize - 1)));
    }
    for (let start = 0; start + windowSize <= minLength; start += hopSize) {
      if (powerDb(meanSquare(rawMono, start, start + windowSize)) <= thresholds.silenceDb) {
        continue;
      }
      const rawSpectrum = logSpectrum(rawMono, start, hann);
      const processedSpectrum = logSpectrum(processedMono, start, hann);
      let rawPeakDb = SILENCE_FLOOR_DB;
      for (const magnitudeDb of rawSpectrum) {
        rawPeakDb = Math.max(rawPeakDb, magnitudeDb);
      }
      // Ignore empty bins near the codec or 16-bit noise floor: a
      // constant gain would otherwise look like a large delta in bins
      // that hold only quantization noise.
      const compareFloorDb = rawPeakDb - SPECTRAL_COMPARE_FLOOR_DB;
      for (let bin = 0; bin < rawSpectrum.length; bin += 1) {
        const rawDb = rawSpectrum[bin] ?? 0;
        if (rawDb < compareFloorDb) {
          continue;
        }
        const alignedProcessedDb = (processedSpectrum[bin] ?? 0) - speechGainDb;
        spectralTotal += Math.abs(alignedProcessedDb - rawDb);
        spectralBins += 1;
      }
      comparedSpectralFrames += 1;
    }
  }
  const spectralDeltaDb = hasRawReference && spectralBins > 0 ? spectralTotal / spectralBins : null;
  return {
    gapTailEnergyDb,
    rawGapTailEnergyDb,
    gapTailExcessDb,
    leftRightCorrelation: leftRightCorrelation(options.processed),
    spectralDeltaDb,
    speechGapSeconds: gapFrameCount * thresholds.frameSeconds,
    comparedSpectralFrames,
  };
}
