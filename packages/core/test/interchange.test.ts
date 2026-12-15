import { describe, expect, it } from 'vitest';

import type { Clip, FrameRange, Rate, Timeline, TrackChild } from '../src/index.js';
import {
  CutroomError,
  collectDroppedFeatures,
  createClip,
  createGap,
  createStack,
  createTimeline,
  createTrack,
  createTransition,
  frameRange,
  toFrame,
  writeEdl,
  writeFcpxml,
} from '../src/index.js';

/** 30 frames per second, the rate most interchange tests use. */
const RATE_30: Rate = { num: 30, den: 1 };

/**
 * Builds a frozen end-exclusive frame range for tests.
 *
 * @param start - First frame.
 * @param end - Frame after the last frame.
 * @returns The frame range.
 */
function range(start: number, end: number): FrameRange {
  return frameRange(toFrame(start), toFrame(end));
}

/**
 * Builds a media clip for interchange tests.
 *
 * @param name - Clip name.
 * @param start - Source start frame.
 * @param end - Source end frame, exclusive.
 * @param sourcePath - Source file path, omitted when absent.
 * @returns The media clip.
 */
function mediaClip(name: string, start: number, end: number, sourcePath?: string): Clip {
  return createClip(name, range(start, end), sourcePath === undefined ? {} : { sourcePath });
}

/**
 * Casts an arbitrary runtime object as a clip, so drop detection can be
 * tested on shapes a validated Cutroom timeline never carries yet.
 *
 * @param value - Object carrying extra runtime fields.
 * @returns The value typed as a clip.
 */
function clipShape(value: Record<string, unknown>): Clip {
  return value as unknown as Clip;
}

/**
 * Runs a writer expected to refuse and returns the registered finding
 * code it threw, failing the test on success or a foreign error.
 *
 * @param run - Call expected to throw a `CutroomError`.
 * @returns The thrown finding code.
 */
function findingCodeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof CutroomError) {
      return error.finding.code;
    }
    throw error;
  }
  throw new Error('expected a CutroomError');
}

describe('CMX 3600 EDL writer (P7.05)', () => {
  it('writes video and audio events with frame-exact source and record timecodes', () => {
    const clipA = mediaClip('A & "one"', 10, 100, 'footage/a one&.mov');
    const clipB = mediaClip('B', 0, 60, 'footage/b.mov');
    const audioA = mediaClip('A & "one"', 10, 100, 'footage/a one&.mov');
    const audioB = mediaClip('B', 0, 60, 'footage/b.mov');
    const timeline = createTimeline('Sample & Cut', RATE_30, [
      createTrack('V1', [
        clipA,
        createTransition('dissolve', 'SMPTE_Dissolve', 12, 12),
        clipB,
        createGap(30),
      ]),
      createTrack('A1', [audioA, audioB], { kind: 'Audio' }),
    ]);

    const edl = writeEdl(timeline);
    const lines = edl.split('\n');

    expect(lines[0]).toBe('TITLE: Sample & Cut');
    expect(lines[1]).toBe('FCM: NON-DROP FRAME');
    expect(lines[2]).toBe('');
    // The dissolve and the tail gap emit no events; each video event is
    // followed by the audio event for the same span at the same record time.
    expect(lines).toContain(
      '001  A_ONE    V     C        00:00:00:10 00:00:03:10 00:00:00:00 00:00:03:00',
    );
    expect(lines).toContain(
      '002  A_ONE    AA    C        00:00:00:10 00:00:03:10 00:00:00:00 00:00:03:00',
    );
    expect(lines).toContain(
      '003  B        V     C        00:00:00:00 00:00:02:00 00:00:03:00 00:00:05:00',
    );
    expect(lines).toContain(
      '004  B        AA    C        00:00:00:00 00:00:02:00 00:00:03:00 00:00:05:00',
    );
    expect(lines).toContain('* FROM CLIP NAME: A & "one"');
    expect(lines).toContain('* SOURCE FILE: footage/a one&.mov');
    expect(edl.endsWith('\n')).toBe(true);
  });

  it('keeps record time across gaps and names clips without a source path', () => {
    const timeline = createTimeline('Gap test', RATE_30, [
      createTrack('V1', [
        mediaClip('first', 0, 30),
        createGap(15),
        mediaClip('second', 0, 45),
        mediaClip('***', 0, 15),
      ]),
    ]);

    const lines = writeEdl(timeline).split('\n');

    expect(lines).toContain(
      '001  FIRST    V     C        00:00:00:00 00:00:01:00 00:00:00:00 00:00:01:00',
    );
    expect(lines).toContain(
      '002  SECOND   V     C        00:00:00:00 00:00:01:15 00:00:01:15 00:00:03:00',
    );
    // A name with nothing usable falls back to the CMX unknown reel AX.
    expect(lines).toContain(
      '003  AX       V     C        00:00:00:00 00:00:00:15 00:00:03:00 00:00:03:15',
    );
    expect(lines.join('\n')).not.toContain('* SOURCE FILE:');
  });

  it('orders video before audio for the same span even when audio comes first', () => {
    const timeline = createTimeline('Order', RATE_30, [
      createTrack('A1', [mediaClip('sound', 0, 30, 'footage/a.mov')], { kind: 'Audio' }),
      createTrack('V1', [mediaClip('picture', 0, 30, 'footage/a.mov')]),
    ]);

    const eventLines = writeEdl(timeline)
      .split('\n')
      .filter((line) => /^\d{3}  /.test(line));

    expect(eventLines).toHaveLength(2);
    expect(eventLines[0]).toContain('V     C');
    expect(eventLines[1]).toContain('AA    C');
  });

  it('walks a nested stack at the top level for EDL and the dropped list', () => {
    const timeline = createTimeline(
      'Stacked',
      RATE_30,
      createStack('tracks', [
        createStack('outer', [
          createTrack('V1', [
            createStack('inner', [
              createTrack('inner-v', [mediaClip('deep', 0, 30, 'footage/deep.mov')]),
            ]),
          ]),
        ]),
      ]),
    );

    expect(writeEdl(timeline)).toContain('* FROM CLIP NAME: deep');
    expect(collectDroppedFeatures(timeline)).toEqual([]);
  });

  it('uses non-drop nominal timecode for NTSC rates', () => {
    const timeline = createTimeline('NTSC', { num: 30000, den: 1001 }, [
      createTrack('V1', [mediaClip('ntsc', 0, 30, 'footage/ntsc.mov')]),
    ]);

    expect(writeEdl(timeline)).toContain(
      '001  NTSC     V     C        00:00:00:00 00:00:01:00 00:00:00:00 00:00:01:00',
    );
  });

  it('flattens a nested stack and ignores disabled tracks', () => {
    const inner = createStack('inner', [
      createTrack('inner-v', [mediaClip('inner clip', 0, 30, 'footage/inner.mov')]),
    ]);
    const timeline = createTimeline('Nested', RATE_30, [
      createTrack('off', [mediaClip('hidden', 0, 30, 'footage/off.mov')], { enabled: false }),
      createTrack('V1', [inner]),
    ]);

    const edl = writeEdl(timeline);
    expect(edl).toContain('TITLE: Nested');
    expect(edl).toContain('* FROM CLIP NAME: inner clip');
    expect(edl).not.toContain('hidden');
  });

  it('sanitises a multiline or blank title and writes an empty body for no clips', () => {
    expect(writeEdl(createTimeline('First\nSecond', RATE_30, []))).toContain('TITLE: First Second');
    expect(writeEdl(createTimeline('   ', RATE_30, []))).toContain('TITLE: Untitled');
    const empty = writeEdl(createTimeline('Empty', RATE_30, []));
    expect(empty).toBe('TITLE: Empty\nFCM: NON-DROP FRAME\n\n');
  });

  it('refuses an invalid timeline with its CR-E41xx finding', () => {
    const invalid = createTimeline('Bad rate', { num: 0, den: 1 }, []);
    let caught: unknown;
    try {
      writeEdl(invalid);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CutroomError);
    if (caught instanceof CutroomError) {
      expect(caught.finding.code).toBe('CR-E4102');
    }
  });

  it('refuses more than 999 events because CMX 3600 numbers only three digits', () => {
    const clips = Array.from({ length: 1000 }, (_, index) =>
      mediaClip(`c${String(index)}`, 0, 1, 'footage/a.mov'),
    );
    const timeline = createTimeline('Too many', RATE_30, [createTrack('V1', clips)]);
    expect(findingCodeOf(() => writeEdl(timeline))).toBe('CR-E8301');
  });
});

describe('FCPXML writer (P7.05)', () => {
  it('writes an FCPXML 1.8 library with exact rational times and connected audio', () => {
    const videoA = mediaClip('A & "one"', 10, 100, 'footage/a one&.mov');
    const videoB = mediaClip('B', 0, 60, 'footage/b.mov');
    const audioA = mediaClip('A & "one"', 10, 100, 'footage/a one&.mov');
    const audioB = mediaClip('B', 0, 60, 'footage/b.mov');
    const timeline = createTimeline('FCP "quoted" & <cut>', RATE_30, [
      createTrack('V1', [
        videoA,
        createTransition('dissolve', 'SMPTE_Dissolve', 12, 12),
        videoB,
        createGap(5),
      ]),
      createTrack('A1', [audioA, audioB], { kind: 'Audio' }),
    ]);

    const xml = writeFcpxml(timeline, {
      width: 1080,
      height: 1920,
      mediaUrl: (path) => `file:///media/${path}`,
    });

    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE fcpxml>\n')).toBe(
      true,
    );
    expect(xml).toContain('<fcpxml version="1.8">');
    expect(xml).toContain(
      '<format id="r1" name="FFVideoFormat1080p30" frameDuration="1/30s" width="1080" height="1920"/>',
    );
    expect(xml).toContain('<asset id="r2" name="a one&amp;"');
    expect(xml).toContain('src="file:///media/footage/a one&amp;.mov"');
    expect(xml).toContain('<asset id="r3" name="b"');
    expect(xml).toContain('<library>');
    expect(xml).toContain('<event name="FCP &quot;quoted&quot; &amp; &lt;cut&gt;">');
    expect(xml).toContain('<sequence format="r1" duration="31/6s" tcStart="0s" tcFormat="NDF"');
    // Clip A runs 90 frames (3s) from source frame 10 (1/3s); clip B starts
    // at frame 90 (3s), and the 5-frame tail gap sits at frame 150 (5s).
    expect(xml).toContain(
      'offset="0s" name="A &amp; &quot;one&quot;" start="1/3s" duration="3s" tcFormat="NDF" srcEnable="video" audioRole="dialogue"',
    );
    expect(xml).toContain('lane="-1" offset="0s" name="A &amp; &quot;one&quot;"');
    expect(xml).toContain('srcEnable="audio" audioRole="dialogue"');
    expect(xml).toContain('<gap name="Gap" offset="5s" start="3600s" duration="1/6s"/>');
    expect(xml).toContain('offset="3s" name="B" start="0s" duration="2s"');
    expect(xml).not.toContain('dissolve');
  });

  it('writes NTSC frame durations and offsets as exact rational seconds', () => {
    const timeline = createTimeline('NTSC', { num: 30000, den: 1001 }, [
      createTrack('V1', [mediaClip('ntsc', 30, 60, 'footage/ntsc.mov')]),
    ]);

    const xml = writeFcpxml(timeline);
    expect(xml).toContain('frameDuration="1001/30000s"');
    expect(xml).toContain('offset="0s" name="ntsc" start="1001/1000s" duration="1001/1000s"');
    expect(xml).toContain('<sequence format="r1" duration="1001/1000s"');
  });

  it('splits audio across video parents and adds a trailing gap when audio runs longer', () => {
    const timeline = createTimeline('Split audio', RATE_30, [
      createTrack('V1', [
        mediaClip('v1', 0, 30, 'footage/a.mov'),
        mediaClip('v2', 0, 30, 'footage/b.mov'),
      ]),
      createTrack('A1', [mediaClip('audio', 15, 105, 'footage/a.mov')], { kind: 'Audio' }),
    ]);

    const xml = writeFcpxml(timeline);
    // Audio spans frames 0..90: the first piece runs 0..30 under v1 and the
    // second 30..90 under v2; the trailing gap covers the video spine's
    // remaining 60..90 frames.
    expect(xml.match(/lane="-1"/g)).toHaveLength(2);
    expect(xml).toContain('offset="0s" duration="1s"');
    expect(xml).toContain('start="3/2s" duration="2s"');
    expect(xml).toContain('<gap name="Gap" offset="2s" start="3600s" duration="1s"');
  });

  it('writes an empty spine for an empty timeline and an audio-only gap parent', () => {
    const empty = writeFcpxml(createTimeline('Empty', RATE_30, []));
    expect(empty).toContain('<sequence format="r1" duration="0s"');
    expect(empty).toContain('<spine>');

    const audioOnly = createTimeline('Audio only', RATE_30, [
      createTrack('A1', [mediaClip('voice', 0, 30, 'footage/voice.wav')], { kind: 'Audio' }),
    ]);
    const xml = writeFcpxml(audioOnly);
    expect(xml).toContain('<gap name="Gap" offset="0s" start="3600s" duration="1s">');
    expect(xml).toContain('lane="-1"');
    expect(xml).toContain('srcEnable="audio"');
  });

  it('handles a clip without a source path and ignores disabled clips', () => {
    const timeline = createTimeline('Offline', RATE_30, [
      createTrack('V1', [
        mediaClip('offline', 0, 30),
        mediaClip('disabled', 0, 30, 'footage/off.mov'),
      ]),
    ]);
    const withDisabled = createTimeline('Offline', RATE_30, [
      createTrack('V1', [
        mediaClip('offline', 0, 30),
        createClip('disabled', range(0, 30), {
          sourcePath: 'footage/off.mov',
          enabled: false,
        }),
      ]),
    ]);
    expect(writeFcpxml(timeline)).toContain('src=""');
    const xml = writeFcpxml(withDisabled);
    expect(xml).not.toContain('name="disabled"');
    expect(xml).toContain('<gap name="Gap" offset="1s" start="3600s" duration="1s"/>');
  });

  it('refuses invalid dimensions and invalid timelines with registered findings', () => {
    const timeline = createTimeline('Frame', RATE_30, [
      createTrack('V1', [mediaClip('a', 0, 30, 'a.mov')]),
    ]);
    expect(findingCodeOf(() => writeFcpxml(timeline, { width: 0 }))).toBe('CR-E8301');
    expect(findingCodeOf(() => writeFcpxml(timeline, { height: 0 }))).toBe('CR-E8301');
    expect(
      findingCodeOf(() => writeFcpxml(createTimeline('Bad rate', { num: 0, den: 1 }, []))),
    ).toBe('CR-E4102');
  });

  it('keeps an adjustment clip span as a gap in the video spine', () => {
    const adjustment = createClip('grade', range(0, 30), { kind: 'adjustment' });
    const timeline = createTimeline('Adjust', RATE_30, [
      createTrack('V1', [adjustment, mediaClip('a', 0, 30, 'footage/a.mov')]),
    ]);

    const xml = writeFcpxml(timeline);
    expect(xml).toContain('<gap name="Gap" offset="0s" start="3600s" duration="1s"/>');
    expect(xml).toContain('offset="1s" name="a"');
  });

  it('shares an asset first used by audio with a later video clip', () => {
    const timeline = createTimeline('Shared asset', RATE_30, [
      createTrack('V1', [
        mediaClip('v1', 0, 30, 'footage/a.mov'),
        mediaClip('v2', 0, 30, 'footage/shared.mov'),
      ]),
      createTrack('A1', [mediaClip('audio', 0, 30, 'footage/shared.mov')], { kind: 'Audio' }),
    ]);

    const xml = writeFcpxml(timeline);
    expect(xml).toContain('id="r3" name="shared"');
    expect(xml).toContain('hasVideo="1" hasAudio="1"');
  });
});

describe('interchange dropped-features collector (P7.05)', () => {
  it('lists transitions as effects and adjustment clips as dropped', () => {
    const adjustment = createClip('grade', range(0, 90), { kind: 'adjustment' });
    const timeline = createTimeline('Drops', RATE_30, [
      createTrack('V1', [
        mediaClip('a', 0, 90, 'a.mov'),
        createTransition('dissolve', 'SMPTE_Dissolve', 12, 12),
        mediaClip('b', 0, 90, 'b.mov'),
      ]),
      createTrack('adjustment', [adjustment]),
    ]);

    const dropped = collectDroppedFeatures(timeline);
    expect(dropped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'effects',
          name: 'dissolve',
          track: 'V1',
          detail: 'SMPTE_Dissolve',
        }),
        expect.objectContaining({
          kind: 'adjustment-clips',
          name: 'grade',
          track: 'adjustment',
        }),
      ]),
    );
  });

  it('lists runtime effects, retiming and generator clips', () => {
    const runtimeEffect = clipShape({
      ...mediaClip('effect clip', 0, 30, 'a.mov'),
      effects: [{ name: 'blur' }],
    });
    const speedClip = clipShape({
      ...mediaClip('speed clip', 0, 30, 'a.mov'),
      speed: 1.5,
    });
    const timeScalarClip = clipShape({
      ...mediaClip('warp clip', 0, 30, 'a.mov'),
      timeScalar: 0.5,
    });
    const generatorClip = clipShape({
      ...mediaClip('titles', 0, 30),
      kind: 'generator',
    });
    const timeline = createTimeline('Runtime drops', RATE_30, [
      createTrack('V1', [
        runtimeEffect,
        speedClip,
        timeScalarClip,
        generatorClip,
      ] as readonly TrackChild[]),
    ]);

    const dropped = collectDroppedFeatures(timeline);
    expect(dropped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'effects', name: 'effect clip' }),
        expect.objectContaining({ kind: 'retiming', name: 'speed clip' }),
        expect.objectContaining({ kind: 'retiming', name: 'warp clip' }),
        expect.objectContaining({ kind: 'generators', name: 'titles' }),
      ]),
    );
    expect(dropped.filter((item) => item.kind === 'retiming')).toHaveLength(2);
  });

  it('returns an empty list for a clean cut-only timeline', () => {
    const timeline: Timeline = createTimeline('Clean', RATE_30, [
      createTrack('V1', [mediaClip('a', 0, 30, 'a.mov'), createGap(10)]),
    ]);
    // Cast a frozen object into a variable to prove the collector never
    // mutates or validates the timeline it inspects.
    expect(collectDroppedFeatures(timeline)).toEqual([]);
  });
});
