import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { parseProbeOutput, probeMedia } from '../src/probe.js';

/**
 * Tests for task P2.01 (ffprobe media probe).
 *
 * Two layers, following `plan/testing.md` sections 1 and 3:
 * 1. Pure parser tests over fabricated ffprobe JSON, covering every
 *    detection branch (rotation sources, HDR transfers, Apple Log hints,
 *    the header frame-count sanity check) without spawning anything.
 * 2. Integration tests over synthetic media: the P2.01 cases built by
 *    `tests/fixtures/media/make.sh` (explicit BT.709 tags, a -90 degree
 *    display matrix, HLG and PQ transfers) plus two clips generated here
 *    (an Apple Log stream tag, which the MP4/MOV muxers drop for dotted
 *    keys and Matroska only keeps in a file that cannot be byte-exact,
 *    and a fully untagged clip for the `unknown` Apple Log branch).
 */

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const makeScript = join(repoRoot, 'tests', 'fixtures', 'media', 'make.sh');

/**
 * Reads the finding code out of a thrown `CutwrightError` without importing
 * `@cutwright/core` here, so this file already fails only on the missing
 * `probe.ts` before the implementation lands.
 *
 * @param error - Value caught from probe code.
 * @returns The finding code, or a description of why none was found.
 */
function findingCodeOf(error: unknown): string {
  if (typeof error !== 'object' || error === null || !('finding' in error)) {
    return `no finding on: ${String(error)}`;
  }
  const findingValue: unknown = error.finding;
  if (typeof findingValue !== 'object' || findingValue === null || !('code' in findingValue)) {
    return 'finding without a code';
  }
  const codeValue: unknown = findingValue.code;
  return typeof codeValue === 'string' ? codeValue : 'finding code is not a string';
}

/**
 * Awaits a probe call expected to fail and returns its finding code.
 *
 * @param promise - Probe promise under test.
 * @returns The thrown finding code.
 */
async function rejectionCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return findingCodeOf(error);
  }
  throw new Error('expected the probe to reject, but it resolved');
}

/**
 * Returns the error a parser call threw, for code assertions.
 *
 * @param run - Parser call expected to throw.
 * @returns The thrown value.
 */
function thrownError(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('expected the parser to throw, but it returned');
}

/**
 * One fabricated ffprobe video stream: BT.709 tagged, 30 fps, 30 frames,
 * -90 rotation in side data, the shape Blackmagic MOV files probe as.
 *
 * @param overrides - Fields to replace for the case under test.
 * @returns The stream as an untyped ffprobe-style record.
 */
function videoStream(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    index: 0,
    codec_type: 'video',
    codec_name: 'hevc',
    pix_fmt: 'yuv420p',
    width: 3840,
    height: 2160,
    color_range: 'tv',
    color_space: 'bt709',
    color_transfer: 'bt709',
    color_primaries: 'bt709',
    avg_frame_rate: '30/1',
    r_frame_rate: '30/1',
    duration: '1.000000',
    nb_frames: '30',
    side_data_list: [{ side_data_type: 'Display Matrix', rotation: -90 }],
    ...overrides,
  };
}

/**
 * One fabricated ffprobe audio stream: mono 48 kHz PCM.
 *
 * @param overrides - Fields to replace for the case under test.
 * @returns The stream as an untyped ffprobe-style record.
 */
function audioStream(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    index: 1,
    codec_type: 'audio',
    codec_name: 'pcm_f32le',
    sample_rate: '48000',
    channels: 1,
    channel_layout: 'mono',
    duration: '1.000000',
    ...overrides,
  };
}

/**
 * A whole fabricated ffprobe output document for one path.
 *
 * @param streams - Stream records to embed.
 * @returns The document as an untyped value, as `JSON.parse` would give.
 */
function probeDocument(streams: Record<string, unknown>[]): unknown {
  return {
    streams,
    format: {
      format_name: 'mov,mp4,m4a,3gp,3g2,mj2',
      duration: '1.000000',
      tags: { major_brand: 'qt  ' },
    },
  };
}

describe('parseProbeOutput', () => {
  it('reads the sample aspect ratio, null when ffprobes reports none (finding 6)', () => {
    const anamorphic = parseProbeOutput(
      '/media/anamorphic.mov',
      probeDocument([videoStream({ sample_aspect_ratio: '4:3' }), audioStream()]),
    );
    expect(anamorphic.video?.sampleAspectRatio).toEqual({ num: 4, den: 3 });
    const square = parseProbeOutput(
      '/media/square.mov',
      probeDocument([videoStream({ sample_aspect_ratio: '1:1' }), audioStream()]),
    );
    expect(square.video?.sampleAspectRatio).toEqual({ num: 1, den: 1 });
    for (const absent of ['N/A', '0:1', undefined]) {
      const probe = parseProbeOutput(
        '/media/unknown.mov',
        probeDocument([
          videoStream(absent === undefined ? {} : { sample_aspect_ratio: absent }),
          audioStream(),
        ]),
      );
      expect(probe.video?.sampleAspectRatio).toBeNull();
    }
  });

  it('reads a BT.709 Blackmagic-style MOV: rotation, colour, frames, audio', () => {
    const probe = parseProbeOutput('/media/R15.MOV', probeDocument([videoStream(), audioStream()]));

    expect(probe.path).toBe('/media/R15.MOV');
    expect(probe.formatName).toBe('mov,mp4,m4a,3gp,3g2,mj2');
    expect(probe.durationSeconds).toBe(1);
    expect(probe.durationFrames).toBe(30);
    expect(probe.frameRate).toEqual({ num: 30, den: 1 });
    expect(probe.rotation).toBe(-90);
    expect(probe.width).toBe(3840);
    expect(probe.height).toBe(2160);
    expect(probe.color).toEqual({
      primaries: 'bt709',
      transfer: 'bt709',
      space: 'bt709',
      range: 'tv',
    });
    expect(probe.hdr).toBe('none');
    expect(probe.appleLog).toBe('not-apple-log');
    expect(probe.findings).toEqual([]);

    expect(probe.video?.codecName).toBe('hevc');
    expect(probe.video?.pixelFormat).toBe('yuv420p');
    expect(probe.video?.reportedFrameCount).toBe(30);
    expect(probe.audio).toEqual({
      index: 1,
      codecName: 'pcm_f32le',
      channels: 1,
      sampleRate: 48000,
      channelLayout: 'mono',
      durationSeconds: 1,
    });
  });

  it('flags HLG and PQ transfers as HDR kinds', () => {
    const hlg = parseProbeOutput(
      '/media/hlg.mp4',
      probeDocument([
        videoStream({
          color_primaries: 'bt2020',
          color_transfer: 'arib-std-b67',
          color_space: 'bt2020nc',
        }),
      ]),
    );
    expect(hlg.hdr).toBe('hlg');
    expect(hlg.video?.hdr).toBe('hlg');
    expect(hlg.appleLog).toBe('not-apple-log');

    const pq = parseProbeOutput(
      '/media/pq.mp4',
      probeDocument([
        videoStream({
          color_primaries: 'bt2020',
          color_transfer: 'smpte2084',
          color_space: 'bt2020nc',
        }),
      ]),
    );
    expect(pq.hdr).toBe('pq');
    expect(pq.video?.hdr).toBe('pq');
  });

  it('detects Apple Log from the app stream tag, ahead of a BT.709 transfer', () => {
    const probe = parseProbeOutput(
      '/media/apple-log.mov',
      probeDocument([
        videoStream({
          tags: { 'com.apple.proapps.imageFormat': 'Apple Log', handler_name: 'Core Media Video' },
        }),
      ]),
    );
    expect(probe.appleLog).toBe('apple-log');
    expect(probe.video?.appleLog).toBe('apple-log');
    expect(probe.findings).toEqual([]);
  });

  it('reports unknown Apple Log with an info finding for a log-curve hint', () => {
    const probe = parseProbeOutput(
      '/media/slog.mov',
      probeDocument([videoStream({ color_transfer: 'slog3', tags: { encoder: 'S-Log3' } })]),
    );
    expect(probe.appleLog).toBe('unknown');
    expect(probe.findings).toHaveLength(1);
    expect(probe.findings[0]?.code).toBe('CR-I3001');
    expect(probe.findings[0]?.severity).toBe('info');
    expect(probe.findings[0]?.location?.file).toBe('/media/slog.mov');
    expect(probe.findings[0]?.message).toContain('/media/slog.mov');
  });

  it('reports unknown Apple Log with an info finding when colour is untagged', () => {
    const untagged = videoStream();
    delete untagged.color_primaries;
    delete untagged.color_transfer;
    delete untagged.color_space;
    delete untagged.color_range;
    const probe = parseProbeOutput('/media/untagged.mp4', probeDocument([untagged]));
    expect(probe.color).toEqual({ primaries: null, transfer: null, space: null, range: null });
    expect(probe.appleLog).toBe('unknown');
    expect(probe.findings.map((findingItem) => findingItem.code)).toEqual(['CR-I3001']);
  });

  it('prefers side-data rotation and falls back to the legacy rotate tag', () => {
    const fromTag = parseProbeOutput(
      '/media/tagged.mp4',
      probeDocument([videoStream({ side_data_list: [], tags: { rotate: '90' } })]),
    );
    expect(fromTag.rotation).toBe(90);

    const plain = parseProbeOutput(
      '/media/plain.mp4',
      probeDocument([videoStream({ side_data_list: [], tags: {} })]),
    );
    expect(plain.rotation).toBe(0);
  });

  it('ignores a header frame count that disagrees with duration times rate', () => {
    // KOTK8601.MOV in the RW-1 fixtures: header nb_frames is 271 for a
    // 576.023333 s stream whose packets number 17284; duration times the
    // average rate is the only sane frame count available from metadata.
    const probe = parseProbeOutput(
      '/media/KOTK8601.MOV',
      probeDocument([
        videoStream({ duration: '576.023333', nb_frames: '271', avg_frame_rate: '5185200/172807' }),
      ]),
    );
    expect(probe.video?.reportedFrameCount).toBe(271);
    expect(probe.durationFrames).toBeGreaterThan(17000);
    expect(probe.durationFrames).toBeLessThan(17500);
  });

  it('derives frames from duration when the header count is missing', () => {
    const noCount = videoStream();
    delete noCount.nb_frames;
    const probe = parseProbeOutput('/media/nocount.mp4', probeDocument([noCount]));
    expect(probe.video?.reportedFrameCount).toBeNull();
    expect(probe.durationFrames).toBe(30);
  });

  it('falls back to r_frame_rate when avg_frame_rate is 0/0', () => {
    const probe = parseProbeOutput(
      '/media/vfr.mp4',
      probeDocument([videoStream({ avg_frame_rate: '0/0', r_frame_rate: '25/1' })]),
    );
    expect(probe.frameRate).toEqual({ num: 25, den: 1 });
  });

  it('handles audio-only media with no video fields and no Apple Log finding', () => {
    const probe = parseProbeOutput(
      '/media/tone.wav',
      probeDocument([audioStream({ index: 0, duration: '4.000000' })]),
    );
    expect(probe.video).toBeNull();
    expect(probe.durationSeconds).toBe(4);
    expect(probe.durationFrames).toBe(0);
    expect(probe.frameRate).toBeNull();
    expect(probe.color).toBeNull();
    expect(probe.hdr).toBe('none');
    expect(probe.appleLog).toBe('unknown');
    expect(probe.findings).toEqual([]);
    expect(probe.audio?.sampleRate).toBe(48000);
  });

  it('throws CR-E3002 naming the path when ffprobe output has no streams', () => {
    const error = thrownError(() => parseProbeOutput('/media/broken.mov', { streams: [] }));
    expect(findingCodeOf(error)).toBe('CR-E3002');
  });

  it('throws CR-E3002 when ffprobe output is not the expected shape', () => {
    const error = thrownError(() => parseProbeOutput('/media/broken.mov', { streams: 'nope' }));
    expect(findingCodeOf(error)).toBe('CR-E3002');
  });
});

describe('probeMedia with synthetic media', () => {
  let scratchDir = '';
  let mediaDir = '';
  let appleLogClip = '';
  let untaggedClip = '';
  let corruptClip = '';

  beforeAll(() => {
    scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-probe-media-'));
    mediaDir = join(scratchDir, 'media-out');

    const makeRun = spawnSync('bash', [makeScript, mediaDir], { cwd: repoRoot, timeout: 300_000 });
    expect(makeRun.status, `make.sh failed: ${String(makeRun.stderr)}`).toBe(0);

    // The real Apple Log tag key survives only in Matroska (MP4/MOV muxers
    // drop dotted metadata keys), which is why this clip is generated
    // here instead of living in make.sh: Matroska writes random UIDs, so
    // the file cannot join the byte-identical make.sh outputs.
    appleLogClip = join(mediaDir, 'probe-apple-log.mkv');
    const appleRun = spawnSync(
      'ffmpeg',
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-bitexact',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=320x240:rate=30:duration=1',
        '-vf',
        'setparams=range=tv:color_primaries=bt709:color_trc=bt709:colorspace=bt709',
        '-an',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-preset',
        'veryfast',
        '-crf',
        '28',
        '-threads',
        '2',
        '-metadata',
        'creation_time=',
        '-metadata:s:v:0',
        'com.apple.proapps.imageFormat=Apple Log',
        appleLogClip,
      ],
      { cwd: repoRoot, timeout: 120_000 },
    );
    expect(appleRun.status, `apple log ffmpeg failed: ${String(appleRun.stderr)}`).toBe(0);

    // No setparams and no colour options: ffprobe reports no transfer, so
    // the Apple Log verdict must stay unknown with its info finding.
    untaggedClip = join(mediaDir, 'probe-untagged.mp4');
    const untaggedRun = spawnSync(
      'ffmpeg',
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-bitexact',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=320x240:rate=30:duration=1',
        '-an',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-preset',
        'veryfast',
        '-crf',
        '28',
        '-threads',
        '2',
        '-metadata',
        'creation_time=',
        untaggedClip,
      ],
      { cwd: repoRoot, timeout: 120_000 },
    );
    expect(untaggedRun.status, `untagged ffmpeg failed: ${String(untaggedRun.stderr)}`).toBe(0);

    corruptClip = join(mediaDir, 'probe-corrupt.mp4');
    writeFileSync(corruptClip, 'this is not media at all\n');
  }, 300_000);

  afterAll(() => {
    if (scratchDir !== '') {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  it('probes explicit BT.709 tags and 30 frames from probe-709.mp4', async () => {
    const probe = await probeMedia(join(mediaDir, 'probe-709.mp4'));
    expect(probe.width).toBe(320);
    expect(probe.height).toBe(240);
    expect(probe.color).toEqual({
      primaries: 'bt709',
      transfer: 'bt709',
      space: 'bt709',
      range: 'tv',
    });
    expect(probe.hdr).toBe('none');
    expect(probe.appleLog).toBe('not-apple-log');
    expect(probe.rotation).toBe(0);
    expect(probe.frameRate).toEqual({ num: 30, den: 1 });
    expect(probe.durationFrames).toBe(30);
    expect(probe.video?.reportedFrameCount).toBe(30);
    expect(probe.findings).toEqual([]);
  });

  it('reads the -90 display matrix from probe-rotated.mov', async () => {
    const probe = await probeMedia(join(mediaDir, 'probe-rotated.mov'));
    expect(probe.rotation).toBe(-90);
    expect(probe.video?.rotation).toBe(-90);
    expect(probe.color?.transfer).toBe('bt709');
    expect(probe.durationFrames).toBe(30);
  });

  it('flags HLG and PQ synthetic clips as HDR', async () => {
    const hlg = await probeMedia(join(mediaDir, 'probe-hlg.mp4'));
    expect(hlg.hdr).toBe('hlg');
    expect(hlg.color).toEqual({
      primaries: 'bt2020',
      transfer: 'arib-std-b67',
      space: 'bt2020nc',
      range: 'tv',
    });

    const pq = await probeMedia(join(mediaDir, 'probe-pq.mp4'));
    expect(pq.hdr).toBe('pq');
    expect(pq.color?.transfer).toBe('smpte2084');
  });

  it('detects Apple Log in the tagged Matroska clip', async () => {
    const probe = await probeMedia(appleLogClip);
    expect(probe.appleLog).toBe('apple-log');
    expect(probe.findings).toEqual([]);
  });

  it('returns unknown plus CR-I3001 for the untagged clip', async () => {
    const probe = await probeMedia(untaggedClip);
    expect(probe.appleLog).toBe('unknown');
    expect(probe.findings.map((findingItem) => findingItem.code)).toEqual(['CR-I3001']);
    expect(probe.findings[0]?.severity).toBe('info');
    expect(probe.findings[0]?.location?.file).toBe(untaggedClip);
  });

  it('probes the existing 1080p pattern at exactly 90 frames', async () => {
    const probe = await probeMedia(join(mediaDir, 'pattern-1080p.mp4'));
    expect(probe.width).toBe(1080);
    expect(probe.height).toBe(1920);
    expect(probe.durationFrames).toBe(90);
  });

  it('probes audio-only tone-silences.wav channels and rate', async () => {
    const probe = await probeMedia(join(mediaDir, 'tone-silences.wav'));
    expect(probe.video).toBeNull();
    expect(probe.audio?.channels).toBe(1);
    expect(probe.audio?.sampleRate).toBe(48000);
    expect(probe.durationSeconds).toBeCloseTo(4, 3);
  });

  it('throws CR-E3001 naming the path for a missing file', async () => {
    const missingPath = join(mediaDir, 'does-not-exist.mp4');
    expect(existsSync(missingPath)).toBe(false);
    await expect(probeMedia(missingPath)).rejects.toMatchObject({
      finding: { code: 'CR-E3001', severity: 'error', location: { file: missingPath } },
    });
    expect(await rejectionCode(probeMedia(missingPath))).toBe('CR-E3001');
  });

  it('throws CR-E3002 naming the path for a corrupt file', async () => {
    await expect(probeMedia(corruptClip)).rejects.toMatchObject({
      finding: { code: 'CR-E3002', severity: 'error', location: { file: corruptClip } },
    });
  });

  it('honours an already-aborted signal', async () => {
    const controller = new AbortController();
    controller.abort();
    const code = await rejectionCode(
      probeMedia(join(mediaDir, 'probe-709.mp4'), { signal: controller.signal }),
    );
    expect(code).toBe('CR-E3002');
  });
});
