import { describe, expect, it } from 'vitest';

import {
  afade,
  aformat,
  alimiter,
  amix,
  aresample,
  acrossfade,
  asplit,
  asetpts,
  atempo,
  atrim,
  ebur128,
  equalizer,
  highpass,
  loudnormApply,
  loudnormMeasure,
  lowpass,
  parseLoudnormMeasurement,
} from '../src/filters/index.js';
import { expectFilterArgumentError } from './filter-test-helpers.js';

/**
 * Golden strings for the audio filter builders (task P2.03). Several
 * goldens reproduce the exact filter text Studio's kit `mix.py` and
 * `music.py` and the Siavash story build already run in production.
 */
describe('audio filter builders', () => {
  it('builds atrim from seconds and rejects empty or inverted ranges', () => {
    // kit/music.py uses the positional atrim=START:END form; the typed
    // builder emits the equivalent named form.
    expect(atrim({ startSeconds: 12.657, endSeconds: 38.081 })).toBe(
      'atrim=start=12.657:end=38.081',
    );
    expect(atrim({ endSeconds: 30 })).toBe('atrim=end=30');
    expectFilterArgumentError(() => atrim({}));
    expectFilterArgumentError(() => atrim({ startSeconds: 5, endSeconds: 5 }));
  });

  it('builds asetpts from an expression', () => {
    // kit/music.py resets the stretch timestamps with PTS-STARTPTS
    expect(asetpts('PTS-STARTPTS')).toBe('asetpts=PTS-STARTPTS');
    expectFilterArgumentError(() => asetpts(''));
  });

  it('builds afade for in and out fades', () => {
    // Siavash build.py segment audio chain
    expect(afade({ type: 'in', startTimeSeconds: 0, durationSeconds: 0.05 })).toBe(
      'afade=t=in:st=0:d=0.05',
    );
    // kit/music.py tail fade
    expect(
      afade({ type: 'out', startTimeSeconds: 29.996, durationSeconds: 0.004, curve: 'tri' }),
    ).toBe('afade=t=out:st=29.996:d=0.004:curve=tri');
    expectFilterArgumentError(() => afade({ type: 'in' }));
    expectFilterArgumentError(() => afade({ type: 'in', durationSeconds: 0 }));
  });

  it('builds highpass and lowpass with the short option names', () => {
    // kit/mix.py bed EQ and Siavash build.py: highpass=f=HZ
    expect(highpass({ frequencyHz: 40 })).toBe('highpass=f=40');
    expect(highpass({ frequencyHz: 80, widthType: 'q', width: 0.707, poles: 2 })).toBe(
      'highpass=f=80:t=q:w=0.707:p=2',
    );
    expect(lowpass({ frequencyHz: 12000 })).toBe('lowpass=f=12000');
    expectFilterArgumentError(() => highpass({ frequencyHz: -10 }));
    expectFilterArgumentError(() => lowpass({ frequencyHz: 1000, poles: 3 }));
  });

  it('builds the Studio peaking equalizer form', () => {
    // kit/mix.py: equalizer=f=300:t=q:w=1:g=DB (and the 3000 Hz band)
    expect(equalizer({ frequencyHz: 300, gainDb: -2 })).toBe('equalizer=f=300:t=q:w=1:g=-2');
    expect(equalizer({ frequencyHz: 3000, gainDb: 3 })).toBe('equalizer=f=3000:t=q:w=1:g=3');
    expectFilterArgumentError(() => equalizer({ frequencyHz: 0, gainDb: 1 }));
  });

  it('builds atempo and chains factors outside 0.5 to 2', () => {
    expect(atempo(1.25)).toBe('atempo=1.25');
    expect(atempo(2)).toBe('atempo=2');
    expect(atempo(0.5)).toBe('atempo=0.5');
    expect(atempo(3)).toBe('atempo=2,atempo=1.5');
    expect(atempo(4)).toBe('atempo=2,atempo=2');
    expect(atempo(0.25)).toBe('atempo=0.5,atempo=0.5');
    // kit/music.py stretches the bed section with atempo=SPEED
    expect(atempo(1.02)).toBe('atempo=1.02');
    expectFilterArgumentError(() => atempo(0));
    expectFilterArgumentError(() => atempo(-1));
    expectFilterArgumentError(() => atempo(Number.NaN));
  });

  it('builds amix with duration, weights and normalize', () => {
    expect(amix({ inputs: 2 })).toBe('amix=inputs=2');
    expect(amix({ inputs: 2, duration: 'shortest', weights: [1, 0.5], normalize: false })).toBe(
      "amix=inputs=2:duration=shortest:weights='1 0.5':normalize=0",
    );
    expectFilterArgumentError(() => amix({ inputs: 0 }));
    expectFilterArgumentError(() => amix({ inputs: 2, weights: [1] }));
  });

  it('builds the loudnorm measure form used by Studio two-pass mastering', () => {
    // kit/mix.py and Siavash build.py measure pass
    expect(loudnormMeasure({ integratedLufs: -14, truePeakDb: -1.5 })).toBe(
      'loudnorm=I=-14:TP=-1.5:LRA=11:print_format=json',
    );
    expect(loudnormMeasure({ integratedLufs: -16, truePeakDb: -1, loudnessRange: 7 })).toBe(
      'loudnorm=I=-16:TP=-1:LRA=7:print_format=json',
    );
  });

  it('builds the loudnorm apply form from a measurement', () => {
    // kit/mix.py and Siavash build.py apply pass, in Studio option order
    expect(
      loudnormApply(
        { integratedLufs: -14, truePeakDb: -1.5 },
        {
          measuredIntegratedLufs: -20.1,
          measuredTruePeakDb: -2.3,
          measuredLoudnessRange: 9.4,
          measuredThresholdLufs: -30.2,
          targetOffsetDb: -0.7,
        },
      ),
    ).toBe(
      'loudnorm=I=-14:TP=-1.5:LRA=11:measured_I=-20.1:measured_TP=-2.3:' +
        'measured_LRA=9.4:measured_thresh=-30.2:offset=-0.7:linear=true',
    );
  });

  it('parses the loudnorm JSON report ffmpeg prints on stderr', () => {
    // The parser lives beside the loudnorm builders it serves (task
    // P3.08 review, finding 11), so every loudnorm consumer shares it.
    expect(
      parseLoudnormMeasurement([
        '[Parsed_loudnorm_0 @ 0x1234] {',
        '[Parsed_loudnorm_0 @ 0x1234]\t"input_i" : "-20.5",',
        '[Parsed_loudnorm_0 @ 0x1234]\t"input_tp" : "-3.2",',
        '[Parsed_loudnorm_0 @ 0x1234]\t"input_lra" : "5.1",',
        '[Parsed_loudnorm_0 @ 0x1234]\t"input_thresh" : "-30.4",',
        '[Parsed_loudnorm_0 @ 0x1234]\t"target_offset" : "6.5"',
        '[Parsed_loudnorm_0 @ 0x1234] }',
      ]),
    ).toEqual({
      measuredIntegratedLufs: -20.5,
      measuredTruePeakDb: -3.2,
      measuredLoudnessRange: 5.1,
      measuredThresholdLufs: -30.4,
      targetOffsetDb: 6.5,
    });
    expectFilterArgumentError(() => parseLoudnormMeasurement(['[info] nothing here']));
    expectFilterArgumentError(() =>
      parseLoudnormMeasurement([
        '{',
        '"input_i" : "-inf",',
        '"input_tp" : "-inf",',
        '"input_lra" : "0.0",',
        '"input_thresh" : "-inf",',
        '"target_offset" : "0.0"',
        '}',
      ]),
    );
    // A blank field is missing data, not zero: Number('') === 0 would
    // silently master to a bogus measurement (task P3.08 review fix).
    for (const blank of ['', ' ']) {
      expectFilterArgumentError(() =>
        parseLoudnormMeasurement([
          '{',
          `"input_i" : "${blank}",`,
          '"input_tp" : "-3.2",',
          '"input_lra" : "5.1",',
          '"input_thresh" : "-30.4",',
          '"target_offset" : "6.5"',
          '}',
        ]),
      );
    }
  });

  it('rejects loudnorm targets outside the ffmpeg ranges', () => {
    expectFilterArgumentError(() => loudnormMeasure({ integratedLufs: -100, truePeakDb: -1 }));
    expectFilterArgumentError(() => loudnormMeasure({ integratedLufs: -14, truePeakDb: 1 }));
  });

  it('builds aresample, aformat and asplit', () => {
    // kit/mix.py and kit/music.py both resample the master chain to 48 kHz
    expect(aresample(48000)).toBe('aresample=48000');
    // kit/music.py: aformat=channel_layouts=stereo
    expect(aformat({ channelLayouts: ['stereo'] })).toBe('aformat=channel_layouts=stereo');
    expect(aformat({ sampleFormats: ['fltp'], sampleRates: [48000] })).toBe(
      'aformat=sample_fmts=fltp:sample_rates=48000',
    );
    // kit/music.py: asplit=LOOPS
    expect(asplit(3)).toBe('asplit=3');
    expectFilterArgumentError(() => aresample(0));
    expectFilterArgumentError(() => aformat({}));
  });

  it('builds acrossfade for the music loop seams', () => {
    // kit/music.py: acrossfade=d=0.010:c1=tri:c2=tri
    expect(acrossfade({ durationSeconds: 0.01, curve1: 'tri', curve2: 'tri' })).toBe(
      'acrossfade=d=0.01:c1=tri:c2=tri',
    );
    expectFilterArgumentError(() => acrossfade({ durationSeconds: -0.01 }));
  });

  it('builds alimiter in the Studio master form', () => {
    // kit/mix.py: alimiter=limit=0.89:attack=2:release=60:level=disabled
    expect(alimiter({ limit: 0.89, attack: 2, release: 60, autoLevel: false })).toBe(
      'alimiter=limit=0.89:attack=2:release=60:level=disabled',
    );
    expect(alimiter({ limit: 0.8 })).toBe('alimiter=limit=0.8');
    // Lookahead latency compensation keeps mastered audio sample-aligned
    // with the copied picture (Codex review of lane/p3-b, finding 7).
    expect(alimiter({ limit: 0.89, attack: 2, release: 60, autoLevel: false, latency: true })).toBe(
      'alimiter=limit=0.89:attack=2:release=60:level=disabled:latency=1',
    );
    expect(alimiter({ limit: 0.8, latency: false })).toBe('alimiter=limit=0.8:latency=0');
    expectFilterArgumentError(() => alimiter({ limit: 2 }));
    expectFilterArgumentError(() => alimiter({ limit: 0.01 }));
  });

  it('parses the loudnorm report when an earlier stderr line names a {draft} path', () => {
    // Regression (finding 8): ffmpeg logs the input path before the
    // report, and a path containing braces must not be mistaken for
    // the start of the JSON object.
    expect(
      parseLoudnormMeasurement([
        "[mov,mp4,m4a,3g2,4gp,3gp,3g2,mj2 @ 0x1234] Opening '/renders/{draft}/take.wav' for reading",
        '[Parsed_loudnorm_0 @ 0x1234] {',
        '[Parsed_loudnorm_0 @ 0x1234]\t"input_i" : "-20.5",',
        '[Parsed_loudnorm_0 @ 0x1234]\t"input_tp" : "-3.2",',
        '[Parsed_loudnorm_0 @ 0x1234]\t"input_lra" : "5.1",',
        '[Parsed_loudnorm_0 @ 0x1234]\t"input_thresh" : "-30.4",',
        '[Parsed_loudnorm_0 @ 0x1234]\t"target_offset" : "6.5"',
        '[Parsed_loudnorm_0 @ 0x1234] }',
      ]),
    ).toEqual({
      measuredIntegratedLufs: -20.5,
      measuredTruePeakDb: -3.2,
      measuredLoudnessRange: 5.1,
      measuredThresholdLufs: -30.4,
      targetOffsetDb: 6.5,
    });
  });

  it('builds ebur128 measurement with optional true-peak mode', () => {
    // kit/mix.py measures with ebur128 and ebur128=peak=true
    expect(ebur128()).toBe('ebur128');
    expect(ebur128({ truePeak: true })).toBe('ebur128=peak=true');
  });
});
