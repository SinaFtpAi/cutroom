import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CutwrightError } from '@cutwright/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  buildRmsMeasureArgs,
  buildSilenceDetectArgs,
  measureRmsDb,
  measureSilences,
  parseRmsLevelDb,
  parseSilenceDetectOutput,
  speechSpansFromSilences,
  stripSilenceLogPrefix,
} from '../src/silence.js';

/**
 * Tests for silence measurement (task P3.01): `ffmpeg silencedetect`
 * behind a highpass on the raw microphone audio, pure parsing of its
 * stderr lines, the speech complement, and RMS edge proof windows.
 * The integration cases generate a tone-with-gaps WAV whose bursts are
 * known to the sample, so measured spans can be pinned closely.
 */

/** Scratch folder holding the generated tone file, removed after the suite. */
let scratchDir = '';
/** Tone-with-gaps WAV: bursts at 0.50-1.50 s and 2.50-2.90 s of 4 s. */
let toneWav = '';

/**
 * Runs one synthetic-media generation command, failing setup loudly.
 *
 * @param args - ffmpeg arguments, never a shell string.
 * @param label - Short clip name for failure messages.
 */
function generateTone(args: readonly string[], label: string): void {
  const run = spawnSync('ffmpeg', [...args], { encoding: 'utf8', timeout: 120_000 });
  expect(run.status, `${label} generation failed: ${run.stderr.slice(-1000)}`).toBe(0);
}

/**
 * Runs a call expected to throw and returns the thrown error.
 *
 * @param run - Call expected to throw a `CutwrightError`.
 * @returns The thrown error.
 */
function thrownError(run: () => unknown): CutwrightError {
  try {
    run();
  } catch (error) {
    if (error instanceof CutwrightError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the call to throw, but it returned');
}

beforeAll(() => {
  scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-silence-'));
  toneWav = join(scratchDir, 'tone.wav');
  generateTone(
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      "aevalsrc='0.5*sin(2*PI*440*t)*if(between(t\\,0.5\\,1.5)+between(t\\,2.5\\,2.9)\\,1\\,0)':sample_rate=48000:duration=4:channel_layout=mono",
      '-map',
      '0:a',
      '-c:a',
      'pcm_s16le',
      toneWav,
    ],
    'tone.wav',
  );
});

afterAll(() => {
  rmSync(scratchDir, { recursive: true, force: true });
});

describe('stripSilenceLogPrefix', () => {
  it('keeps a detector line from silence_ onward and drops the pointer prefix', () => {
    expect(stripSilenceLogPrefix('[Parsed_silencedetect_1 @ 0x7f9a] silence_start: 1.075438')).toBe(
      'silence_start: 1.075438',
    );
    expect(
      stripSilenceLogPrefix(
        '[Parsed_silencedetect_1 @ 0x1] silence_end: 1.632771 | silence_duration: 0.557333',
      ),
    ).toBe('silence_end: 1.632771 | silence_duration: 0.557333');
    expect(stripSilenceLogPrefix('silence_start: 0')).toBe('silence_start: 0');
    expect(stripSilenceLogPrefix('no detector marker here')).toBe('no detector marker here');
  });
});

describe('parseSilenceDetectOutput', () => {
  it('parses MMPM8985 silence lines from the story measurement record', () => {
    const spans = parseSilenceDetectOutput([
      '[Parsed_silencedetect_1 @ 0x1] silence_start: 0.474792',
      '[Parsed_silencedetect_1 @ 0x1] silence_end: 0.795125 | silence_duration: 0.320333',
      '[Parsed_silencedetect_1 @ 0x1] silence_start: 1.075438',
      '[Parsed_silencedetect_1 @ 0x1] silence_end: 1.632771 | silence_duration: 0.557333',
      '[Parsed_silencedetect_1 @ 0x1] silence_start: 4.623083',
      '[Parsed_silencedetect_1 @ 0x1] silence_end: 5.581562 | silence_duration: 0.958479',
    ]);
    expect(spans).toEqual([
      { startSeconds: 0.474792, endSeconds: 0.795125 },
      { startSeconds: 1.075438, endSeconds: 1.632771 },
      { startSeconds: 4.623083, endSeconds: 5.581562 },
    ]);
  });

  it('ignores unrelated lines and an unterminated trailing silence_start', () => {
    const spans = parseSilenceDetectOutput([
      'Input #0, wav, from tone.wav:',
      'silence_start: 1',
      'some other detector line',
      'silence_end: 2 | silence_duration: 1',
      'silence_start: 3.5',
    ]);
    expect(spans).toEqual([{ startSeconds: 1, endSeconds: 2 }]);
  });

  it('parses both markers when start and end share one line', () => {
    // ffmpeg prints the markers on separate lines, but callers and
    // test helpers also fabricate combined lines; the parser must
    // honour both markers in the order they appear instead of
    // dropping the span at the start-match.
    expect(parseSilenceDetectOutput(['silence_start: 0 silence_end: 4'])).toEqual([
      { startSeconds: 0, endSeconds: 4 },
    ]);
    expect(
      parseSilenceDetectOutput([
        'silence_start: 0.5 silence_end: 1.5 silence_start: 2.5 silence_end: 2.9',
      ]),
    ).toEqual([
      { startSeconds: 0.5, endSeconds: 1.5 },
      { startSeconds: 2.5, endSeconds: 2.9 },
    ]);
    // An end before its start on the same line cannot close a span
    // that has not opened; the later end line closes the start.
    expect(parseSilenceDetectOutput(['silence_end: 5 silence_start: 1', 'silence_end: 2'])).toEqual(
      [{ startSeconds: 1, endSeconds: 2 }],
    );
  });

  it('returns no spans when ffmpeg reported no silence', () => {
    expect(parseSilenceDetectOutput(['Duration: 00:00:06.32'])).toEqual([]);
  });
});

describe('speechSpansFromSilences', () => {
  it('complements silence spans over the file duration', () => {
    const speech = speechSpansFromSilences(
      [
        { startSeconds: 0.474792, endSeconds: 0.795125 },
        { startSeconds: 1.075438, endSeconds: 1.632771 },
        { startSeconds: 4.623083, endSeconds: 5.581562 },
      ],
      5.581562,
    );
    expect(speech).toEqual([
      { startSeconds: 0, endSeconds: 0.474792 },
      { startSeconds: 0.795125, endSeconds: 1.075438 },
      { startSeconds: 1.632771, endSeconds: 4.623083 },
    ]);
  });

  it('keeps the whole file as speech when there are no silences', () => {
    expect(speechSpansFromSilences([], 6.32)).toEqual([{ startSeconds: 0, endSeconds: 6.32 }]);
  });

  it('returns no speech for an all-silence file and drops zero-length spans', () => {
    expect(speechSpansFromSilences([{ startSeconds: 0, endSeconds: 4 }], 4)).toEqual([]);
    expect(
      speechSpansFromSilences(
        [
          { startSeconds: 1, endSeconds: 1 },
          { startSeconds: 2, endSeconds: 3 },
        ],
        4,
      ),
    ).toEqual([
      { startSeconds: 0, endSeconds: 2 },
      { startSeconds: 3, endSeconds: 4 },
    ]);
  });
});

describe('buildSilenceDetectArgs', () => {
  it('builds the highpass plus silencedetect measurement with preset defaults', () => {
    expect(buildSilenceDetectArgs({ inputPath: '/mic.wav' })).toEqual([
      '-hide_banner',
      '-i',
      '/mic.wav',
      '-vn',
      '-af',
      'highpass=f=100,silencedetect=noise=-40dB:d=0.12',
      '-f',
      'null',
      '-',
    ]);
  });

  it('carries the preset noise floor and minimum duration', () => {
    const args = buildSilenceDetectArgs({
      inputPath: '/mic.wav',
      noiseDb: -35.5,
      minDurationSeconds: 0.2,
      highpassHz: 80,
    });
    expect(args).toContain('highpass=f=80,silencedetect=noise=-35.5dB:d=0.2');
  });

  it('throws CR-E3003 for values ffmpeg silencedetect would reject', () => {
    expect(
      thrownError(() => buildSilenceDetectArgs({ inputPath: '/mic.wav', noiseDb: 5 })).finding.code,
    ).toBe('CR-E3003');
    expect(
      thrownError(() => buildSilenceDetectArgs({ inputPath: '/mic.wav', minDurationSeconds: 0 }))
        .finding.code,
    ).toBe('CR-E3003');
    expect(
      thrownError(() => buildSilenceDetectArgs({ inputPath: '/mic.wav', highpassHz: -1 })).finding
        .code,
    ).toBe('CR-E3003');
    expect(
      thrownError(() => buildSilenceDetectArgs({ inputPath: '/mic.wav', noiseDb: Number.NaN }))
        .finding.code,
    ).toBe('CR-E3003');
  });
});

describe('measureSilences (real ffmpeg)', () => {
  it('measures the tone-with-gaps bursts and keeps the raw silence lines', async () => {
    const report = await measureSilences(toneWav);
    expect(report.noiseDb).toBe(-40);
    expect(report.minDurationSeconds).toBe(0.12);
    expect(report.highpassHz).toBe(100);
    expect(report.lines.some((line) => line.includes('silence_start'))).toBe(true);
    // Log prefixes carry a run-varying pointer address (@ 0x...); the
    // collected lines must start at silence_ so reports stay identical
    // between runs (determinism, constitution C3).
    for (const line of report.lines) {
      expect(line.startsWith('silence_')).toBe(true);
    }
    expect(report.spans).toHaveLength(3);
    const [head, middle, tail] = report.spans;
    expect(head?.startSeconds).toBe(0);
    expect(head?.endSeconds).toBeGreaterThanOrEqual(0.49);
    expect(head?.endSeconds).toBeLessThanOrEqual(0.52);
    expect(middle?.startSeconds).toBeGreaterThanOrEqual(1.5);
    expect(middle?.startSeconds).toBeLessThanOrEqual(1.52);
    expect(middle?.endSeconds).toBeGreaterThanOrEqual(2.49);
    expect(middle?.endSeconds).toBeLessThanOrEqual(2.52);
    expect(tail?.startSeconds).toBeGreaterThanOrEqual(2.9);
    expect(tail?.startSeconds).toBeLessThanOrEqual(2.92);
    expect(tail?.endSeconds).toBe(4);
  }, 60_000);

  it('throws CR-E2001 for a missing input file', async () => {
    await expect(measureSilences(join(scratchDir, 'missing.wav'))).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
  }, 60_000);

  it('throws CR-E2001 when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(measureSilences(toneWav, { signal: controller.signal })).rejects.toMatchObject({
      finding: { code: 'CR-E2001' },
    });
  }, 60_000);
});

describe('RMS edge proof measurement', () => {
  it('parses the Overall RMS level and maps -inf to null', () => {
    const lines = [
      '[Parsed_astats_0 @ 0x1] Channel: 1',
      '[Parsed_astats_0 @ 0x1] RMS level dB: -12.5',
      '[Parsed_astats_0 @ 0x1] Overall',
      '[Parsed_astats_0 @ 0x1] RMS level dB: -9.030645',
    ];
    expect(parseRmsLevelDb(lines)).toBe(-9.030645);
    expect(parseRmsLevelDb(['[Parsed_astats_0 @ 0x1] RMS level dB: -inf'])).toBeNull();
    expect(parseRmsLevelDb(['no stats here'])).toBeNull();
  });

  it('builds astats arguments for one exact window', () => {
    expect(
      buildRmsMeasureArgs({ inputPath: '/mic.wav', startSeconds: 0.5, endSeconds: 0.6 }),
    ).toEqual([
      '-hide_banner',
      '-ss',
      '0.5',
      '-t',
      '0.1',
      '-i',
      '/mic.wav',
      '-vn',
      '-af',
      'astats=measure_perchannel=0',
      '-f',
      'null',
      '-',
    ]);
  });

  it('measures the tone window RMS and null for a silent window', async () => {
    const toneRms = await measureRmsDb(toneWav, { startSeconds: 0.5, endSeconds: 0.6 });
    expect(toneRms).not.toBeNull();
    expect(toneRms ?? 0).toBeGreaterThan(-9.2);
    expect(toneRms ?? 0).toBeLessThan(-8.9);
    const silentRms = await measureRmsDb(toneWav, { startSeconds: 0, endSeconds: 0.1 });
    expect(silentRms).toBeNull();
  }, 60_000);

  it('throws CR-E3003 for an empty or negative RMS window', () => {
    expect(
      thrownError(() =>
        buildRmsMeasureArgs({ inputPath: '/mic.wav', startSeconds: 0.6, endSeconds: 0.6 }),
      ).finding.code,
    ).toBe('CR-E3003');
    expect(
      thrownError(() =>
        buildRmsMeasureArgs({ inputPath: '/mic.wav', startSeconds: -0.1, endSeconds: 0.1 }),
      ).finding.code,
    ).toBe('CR-E3003');
  });
});
