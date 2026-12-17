import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CutwrightError } from '@cutwright/core';
import { afterEach, describe, expect, it } from 'vitest';

import { checkExportQa } from '../src/export-qa.js';
import type {
  ExportQaCheck,
  ExportQaCommandOptions,
  ExportQaCommandRunner,
  ExportQaResult,
} from '../src/export-qa.js';

/**
 * Export QA unit tests (task P6.06): every check of Studio's
 * `export_qa.py` is pinned through the injected command runner, so the
 * probe parsing, geometry, head/tail intervals, audio gates and E7xxx
 * finding mapping run without spawning media programs.
 */

/** Scratch folders created by one test, removed after it. */
const scratchDirs: string[] = [];

/**
 * Creates one scratch folder holding a fake final file.
 *
 * @returns The folder path.
 */
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cutwright-export-qa-test-'));
  scratchDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Creates one placeholder video file the probe check accepts as present.
 *
 * @returns The absolute file path.
 */
function fakeVideo(): string {
  const path = join(scratchDir(), 'final.mp4');
  writeFileSync(path, 'fake video');
  return path;
}

/** One mutable copy of the passing probe payload. */
function passingProbe(): {
  streams: Record<string, unknown>[];
  format: { duration: string; format_name: string };
} {
  return JSON.parse(PROBE_OK) as {
    streams: Record<string, unknown>[];
    format: { duration: string; format_name: string };
  };
}

/** Canned ffprobe JSON matching the default profile except the 320x240 size. */
const PROBE_OK = JSON.stringify({
  streams: [
    {
      index: 0,
      codec_type: 'video',
      codec_name: 'h264',
      width: 320,
      height: 240,
      avg_frame_rate: '30/1',
      pix_fmt: 'yuv420p',
      sample_aspect_ratio: '1:1',
      color_primaries: 'bt709',
      color_transfer: 'bt709',
      color_space: 'bt709',
      color_range: 'tv',
    },
    {
      index: 1,
      codec_type: 'audio',
      codec_name: 'aac',
      sample_rate: '48000',
      channels: 2,
    },
  ],
  format: { duration: '2.000', format_name: 'mov,mp4' },
});

/** Canned ebur128 summary inside the default -14 +/- 1 LUFS gate. */
const EBUR128_OK = [
  'Integrated loudness:',
  '    I:         -14.2 LUFS',
  '  True peak:',
  '    Peak:       -1.8 dBFS',
].join('\n');

/** Small target matching the canned 320x240 probe. */
const SMALL_TARGET = {
  width: 320,
  height: 240,
  fps: 30,
  loudness: -14,
};

/**
 * Builds a fake command runner answering ffprobe, loudness and scan
 * commands from canned output.
 *
 * @param options - Probe JSON, loudness stderr and head/tail stderr.
 * @returns The runner plus a record of every command it received.
 */
function fakeRunner(
  options: {
    probeJson?: string;
    loudnessStderr?: string;
    scanStderr?: (command: readonly string[]) => string;
    failCommand?: (command: readonly string[]) => CutwrightError | undefined;
  } = {},
): {
  runner: ExportQaCommandRunner;
  calls: { command: readonly string[]; options: ExportQaCommandOptions }[];
} {
  const calls: { command: readonly string[]; options: ExportQaCommandOptions }[] = [];
  const runner: ExportQaCommandRunner = (command, commandOptions) => {
    calls.push({ command, options: commandOptions });
    const failure = options.failCommand?.(command);
    if (failure !== undefined) {
      return Promise.reject(failure);
    }
    if (command[0] === 'ffprobe') {
      return Promise.resolve({ stdout: options.probeJson ?? PROBE_OK, stderr: '' });
    }
    if (command.join(' ').includes('ebur128')) {
      return Promise.resolve({ stdout: '', stderr: options.loudnessStderr ?? EBUR128_OK });
    }
    return Promise.resolve({
      stdout: '',
      stderr: options.scanStderr?.(command) ?? '',
    });
  };
  return { runner, calls };
}

/**
 * Runs export QA against a fake final with one fake runner.
 *
 * @param options - Runner overrides and target overrides.
 * @returns The QA result.
 */
async function runQa(
  options: Parameters<typeof fakeRunner>[0] & { target?: Parameters<typeof checkExportQa>[1] } = {},
): Promise<
  ExportQaResult & { calls: { command: readonly string[]; options: ExportQaCommandOptions }[] }
> {
  const video = fakeVideo();
  const fake = fakeRunner(options);
  const result = await checkExportQa(
    video,
    { ...SMALL_TARGET, ...options.target },
    { runner: fake.runner },
  );
  return { ...result, calls: fake.calls };
}

/**
 * Finds one named check in a report, failing the test when absent.
 *
 * @param result - QA result holding the report.
 * @param name - Check name.
 * @returns The matching check.
 */
function checkNamed(result: ExportQaResult, name: ExportQaCheck['name']): ExportQaCheck {
  const check = result.report.checks.find((candidate) => candidate.name === name);
  expect(check, `check ${name}`).toBeDefined();
  if (check === undefined) {
    throw new Error(`missing check ${name}`);
  }
  return check;
}

describe('export QA checks (P6.06)', () => {
  it('passes every delivery profile check on a matching file', async () => {
    const result = await runQa();
    expect(result.report.ok).toBe(true);
    expect(result.findings).toEqual([]);
    expect(result.report.errors).toEqual([]);
    expect(result.report.warnings).toEqual([]);
    expect(result.report.checks.map((check) => check.name)).toEqual([
      'container',
      'video_stream',
      'video_codec',
      'resolution',
      'fps',
      'pixel_format',
      'sample_aspect_ratio',
      'color_primaries',
      'color_transfer',
      'color_space',
      'color_range',
      'head_tail_black',
      'head_tail_freeze',
      'audio_stream',
      'audio_codec',
      'audio_sample_rate',
      'audio_channels',
      'loudness',
      'true_peak',
    ]);
    expect(result.report.checks.every((check) => check.ok && check.hard)).toBe(true);
    expect(result.report.target).toMatchObject({
      width: 320,
      height: 240,
      fps: 30,
      pixelFormat: 'yuv420p',
      colorPrimaries: 'bt709',
      colorTransfer: 'bt709',
      colorSpace: 'bt709',
      colorRange: 'tv',
      sampleRate: 48_000,
      channels: 2,
      headTailSeconds: 0.5,
    });
  });

  it('flags a wrong resolution with CR-E7002 naming the check', async () => {
    const probe = passingProbe();
    probe.streams[0] = { ...probe.streams[0], width: 640 };
    const result = await runQa({ probeJson: JSON.stringify(probe) });
    expect(result.report.ok).toBe(false);
    expect(checkNamed(result, 'resolution').ok).toBe(false);
    expect(result.report.errors).toEqual(['resolution']);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({
      code: 'CR-E7002',
      severity: 'error',
      data: { check: 'resolution' },
    });
    expect(result.findings[0]?.message).toContain('resolution');
    expect(result.findings[0]?.message).toContain('640x240');
  });

  it('swaps displayed size on quarter-turn rotation and reads the legacy rotate tag', async () => {
    const probe = passingProbe();
    probe.streams[0] = {
      ...probe.streams[0],
      width: 240,
      height: 320,
      side_data_list: [{ rotation: -90 }],
    };
    const passed = await runQa({ probeJson: JSON.stringify(probe) });
    expect(checkNamed(passed, 'resolution').ok).toBe(true);
    expect(checkNamed(passed, 'resolution').detail).toContain('displayed 320x240');
    expect(checkNamed(passed, 'resolution').detail).toContain('rotation 270');

    const legacy = passingProbe();
    legacy.streams[0] = {
      ...legacy.streams[0],
      width: 240,
      height: 320,
      tags: { rotate: '90' },
    };
    const legacyResult = await runQa({ probeJson: JSON.stringify(legacy) });
    expect(checkNamed(legacyResult, 'resolution').ok).toBe(true);
    expect(checkNamed(legacyResult, 'resolution').detail).toContain('rotation 90');

    const unrotated = await runQa({
      probeJson: JSON.stringify(probe),
      target: { width: 240, height: 320 },
    });
    expect(checkNamed(unrotated, 'resolution').ok).toBe(false);
  });

  it('checks frame rate within the tolerance and refuses an unknown rate', async () => {
    const nearProbe = passingProbe();
    nearProbe.streams[0] = { ...nearProbe.streams[0], avg_frame_rate: '30000/1001' };
    const near = await runQa({
      probeJson: JSON.stringify(nearProbe),
      target: { fps: 29.97 },
    });
    expect(checkNamed(near, 'fps').ok).toBe(true);

    const outsideProbe = passingProbe();
    outsideProbe.streams[0] = { ...outsideProbe.streams[0], avg_frame_rate: '25/1' };
    const outside = await runQa({ probeJson: JSON.stringify(outsideProbe) });
    expect(checkNamed(outside, 'fps').ok).toBe(false);
    expect(outside.findings.map((item) => item.code)).toContain('CR-E7002');

    const unknownProbe = passingProbe();
    unknownProbe.streams[0] = { ...unknownProbe.streams[0], avg_frame_rate: '0/0' };
    const unknown = await runQa({ probeJson: JSON.stringify(unknownProbe) });
    expect(checkNamed(unknown, 'fps').ok).toBe(false);
    expect(checkNamed(unknown, 'fps').detail).toContain('unknown fps');
  });

  it('fails wrong or missing BT.709 colour tags and pixel format', async () => {
    const probe = passingProbe();
    probe.streams[0] = {
      ...probe.streams[0],
      color_primaries: 'bt2020',
      color_transfer: undefined,
      color_space: 'bt601',
      color_range: 'pc',
      pix_fmt: 'yuv444p',
      codec_name: 'hevc',
    };
    const result = await runQa({ probeJson: JSON.stringify(probe) });
    for (const name of [
      'video_codec',
      'pixel_format',
      'color_primaries',
      'color_transfer',
      'color_space',
      'color_range',
    ] as const) {
      expect(checkNamed(result, name).ok, name).toBe(false);
    }
    expect(checkNamed(result, 'color_transfer').detail).toBe('unknown (expected bt709)');
    expect(result.findings.every((item) => item.code === 'CR-E7002')).toBe(true);
    expect(result.report.errors).toEqual([
      'video_codec',
      'pixel_format',
      'color_primaries',
      'color_transfer',
      'color_space',
      'color_range',
    ]);
  });

  it('judges every stream and fails the container, stream count and SAR gates', async () => {
    const probe = passingProbe();
    probe.format.duration = 'not-a-number';
    probe.streams.push(
      {
        index: 2,
        codec_type: 'video',
        codec_name: 'vp9',
        width: 320,
        height: 240,
        avg_frame_rate: '30/1',
        pix_fmt: 'yuv420p',
        color_primaries: 'bt709',
        color_transfer: 'bt709',
        color_space: 'bt709',
        color_range: 'tv',
      },
      { index: 3, codec_type: 'audio', codec_name: 'aac', sample_rate: '44100', channels: 1 },
    );
    probe.streams[0] = { ...probe.streams[0], sample_aspect_ratio: '4:3' };
    const result = await runQa({ probeJson: JSON.stringify(probe) });
    expect(checkNamed(result, 'container').ok).toBe(false);
    expect(checkNamed(result, 'video_stream').ok).toBe(false);
    expect(checkNamed(result, 'video_codec').ok).toBe(false);
    expect(checkNamed(result, 'sample_aspect_ratio').ok).toBe(false);
    expect(checkNamed(result, 'sample_aspect_ratio').detail).toContain('4:3');
    expect(checkNamed(result, 'audio_stream').ok).toBe(false);
    expect(checkNamed(result, 'audio_sample_rate').ok).toBe(false);
    expect(checkNamed(result, 'audio_channels').ok).toBe(false);
    expect(result.report.errors).toContain('container');
    expect(result.report.errors).toContain('video_stream');
    expect(result.report.errors).toContain('audio_stream');
    expect(result.findings.find((item) => item.data?.check === 'container')?.code).toBe('CR-E7001');
  });

  it('excludes attached cover art from the video count and scans the picture stream index', async () => {
    const probe = passingProbe();
    const [videoStream, audioStream] = probe.streams;
    if (videoStream === undefined || audioStream === undefined) {
      throw new Error('passing probe must hold video and audio streams');
    }
    probe.streams = [
      {
        index: 0,
        codec_type: 'video',
        codec_name: 'mjpeg',
        width: 640,
        height: 640,
        disposition: { attached_pic: 1 },
      },
      { ...videoStream, index: 1 },
      audioStream,
    ];
    const result = await runQa({ probeJson: JSON.stringify(probe) });
    expect(checkNamed(result, 'video_stream').ok).toBe(true);
    expect(checkNamed(result, 'resolution').ok).toBe(true);
    const scans = result.calls.filter((call) =>
      call.command.some((argument) => argument.includes('blackdetect')),
    );
    expect(scans).toHaveLength(2);
    expect(scans.every((call) => call.command.includes('0:1'))).toBe(true);
  });

  it('parses head and tail black and frozen intervals and closes an unmatched start at EOF', async () => {
    const headBlack = await runQa({
      scanStderr: (command) => (command.includes('-ss') ? '' : 'black_start: 0.0 black_end: 0.3\n'),
    });
    expect(checkNamed(headBlack, 'head_tail_black').ok).toBe(false);
    expect(checkNamed(headBlack, 'head_tail_black').detail).toBe('black frames in the first 0.50s');
    expect(headBlack.findings.find((item) => item.data?.check === 'head_tail_black')?.code).toBe(
      'CR-E7003',
    );

    const tailFreeze = await runQa({
      scanStderr: (command) =>
        command.includes('-ss') ? 'freeze_start: 0.10\n' : 'freeze_start: 0.0 freeze_end: 0.2\n',
    });
    expect(checkNamed(tailFreeze, 'head_tail_freeze').ok).toBe(false);
    expect(checkNamed(tailFreeze, 'head_tail_freeze').detail).toContain('last');
  });

  it('scans only the two head and tail windows with capped threads and exact stream maps', async () => {
    const result = await runQa();
    const scans = result.calls.filter((call) =>
      call.command.some((argument) => argument.includes('blackdetect')),
    );
    expect(scans).toHaveLength(2);
    expect(scans[0]?.command).toContain('-t');
    expect(scans[1]?.command).toContain('-ss');
    for (const call of scans) {
      const threadsIndex = call.command.indexOf('-threads');
      expect(threadsIndex).toBeGreaterThan(-1);
      expect(call.command[threadsIndex + 1]).toBe('2');
      expect(threadsIndex).toBeLessThan(call.command.indexOf('-i'));
      expect(call.command).toContain('-protocol_whitelist');
      expect(call.command).toContain('file,pipe');
    }
    const loudnessCall = result.calls.find((call) => call.command.join(' ').includes('ebur128'));
    expect(loudnessCall?.command).toContain('0:1');
    const loudnessThreadsIndex = loudnessCall?.command.indexOf('-threads') ?? -1;
    expect(loudnessThreadsIndex).toBeGreaterThan(-1);
    expect(loudnessThreadsIndex).toBeLessThan(loudnessCall?.command.indexOf('-i') ?? -1);
  });

  it('checks AAC 48 kHz stereo audio and reports loudness and true-peak failures', async () => {
    const quiet = await runQa({
      loudnessStderr: [
        'Integrated loudness:',
        '    I:         -20.0 LUFS',
        '  True peak:',
        '    Peak:       -0.5 dBFS',
      ].join('\n'),
    });
    expect(checkNamed(quiet, 'loudness').ok).toBe(false);
    expect(checkNamed(quiet, 'true_peak').ok).toBe(false);
    expect(quiet.findings.map((item) => item.code)).toEqual(['CR-E7005', 'CR-E7005']);

    const boundary = await runQa({
      loudnessStderr: [
        'Integrated loudness:',
        '    I:         -15.0 LUFS',
        '  True peak:',
        '    Peak:       -1.0 dBFS',
      ].join('\n'),
    });
    expect(checkNamed(boundary, 'loudness').ok).toBe(true);
    expect(checkNamed(boundary, 'true_peak').ok).toBe(true);

    const unreadable = await runQa({ loudnessStderr: 'no summary here' });
    expect(checkNamed(unreadable, 'loudness').ok).toBe(false);
    expect(checkNamed(unreadable, 'true_peak').ok).toBe(false);

    const wrongAudioProbe = passingProbe();
    wrongAudioProbe.streams[1] = {
      ...wrongAudioProbe.streams[1],
      codec_name: 'opus',
      sample_rate: '44100',
      channels: 1,
    };
    const wrongAudio = await runQa({ probeJson: JSON.stringify(wrongAudioProbe) });
    for (const name of ['audio_codec', 'audio_sample_rate', 'audio_channels'] as const) {
      expect(checkNamed(wrongAudio, name).ok, name).toBe(false);
    }
    expect(wrongAudio.findings.every((item) => item.code === 'CR-E7004')).toBe(true);
  });

  it('fails loudness and true peak when there is no audio stream', async () => {
    const probe = passingProbe();
    probe.streams = probe.streams.filter(
      (stream) => (stream as { codec_type: string }).codec_type !== 'audio',
    );
    const result = await runQa({ probeJson: JSON.stringify(probe) });
    expect(checkNamed(result, 'audio_stream').ok).toBe(false);
    expect(checkNamed(result, 'loudness').ok).toBe(false);
    expect(checkNamed(result, 'true_peak').ok).toBe(false);
    expect(checkNamed(result, 'loudness').detail).toContain('no audio stream to measure');
    expect(result.report.errors).toEqual(['audio_stream', 'loudness', 'true_peak']);
    expect(result.findings.map((item) => item.code)).toEqual(['CR-E7001', 'CR-E7005', 'CR-E7005']);
  });

  it('refuses a missing file and unparseable probe output as CR-E2001', async () => {
    const missing = join(scratchDir(), 'missing.mp4');
    const fake = fakeRunner();
    await expect(
      checkExportQa(missing, SMALL_TARGET, { runner: fake.runner }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E2001' } });
    expect(fake.calls).toEqual([]);

    const badJson = fakeRunner({ probeJson: 'not json' });
    await expect(
      checkExportQa(fakeVideo(), SMALL_TARGET, { runner: badJson.runner }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E2001' } });

    const badShape = fakeRunner({ probeJson: '[]' });
    await expect(
      checkExportQa(fakeVideo(), SMALL_TARGET, { runner: badShape.runner }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E2001' } });
  });

  it('wraps a failing media command as CR-E2001 and preserves a memory-cap code', async () => {
    const failed = fakeRunner({
      failCommand: (command) =>
        command[0] === 'ffprobe'
          ? new CutwrightError({
              code: 'CR-E2001',
              severity: 'error',
              message: 'Process exited with code 1: ffprobe.',
              hint: 'Check ffprobe.',
            })
          : undefined,
    });
    await expect(
      checkExportQa(fakeVideo(), SMALL_TARGET, { runner: failed.runner }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E2001' } });

    const outOfMemory = fakeRunner({
      failCommand: (command) =>
        command[0] === 'ffmpeg'
          ? new CutwrightError({
              code: 'CR-E9101',
              severity: 'error',
              message: 'Process exceeded its 512 MB memory cap: ffmpeg.',
              hint: 'Raise the cap.',
            })
          : undefined,
    });
    await expect(
      checkExportQa(fakeVideo(), SMALL_TARGET, { runner: outOfMemory.runner }),
    ).rejects.toMatchObject({ finding: { code: 'CR-E9101' } });
  });

  it('wraps a real ffprobe failure once and keeps its stderr tail in the finding data', async () => {
    // A real non-video file makes ffprobe exit 1 through the default capped
    // runner; this pins the single QA prefix and the retained stderr tail that
    // an injected runner alone cannot catch.
    const path = join(scratchDir(), 'not-a-video.mp4');
    writeFileSync(path, 'this is not a video file');
    let failure: unknown;
    try {
      await checkExportQa(path, SMALL_TARGET);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(CutwrightError);
    if (!(failure instanceof CutwrightError)) {
      throw new Error('expected checkExportQa to reject with CutwrightError');
    }
    const failureFinding = failure.finding;
    expect(failureFinding.code).toBe('CR-E2001');
    expect(failureFinding.message.match(/Export QA could not run:/g)).toHaveLength(1);
    expect(failureFinding.message).toContain('Process exited with code 1: ffprobe');
    const stderrTail = failureFinding.data?.stderrTail;
    expect(Array.isArray(stderrTail)).toBe(true);
    if (!Array.isArray(stderrTail)) {
      throw new Error('expected stderrTail in the QA finding data');
    }
    const stderrText = stderrTail
      .filter((line): line is string => typeof line === 'string')
      .join('\n');
    expect(stderrText).toContain('not-a-video.mp4');
  });

  it('runs the real ffprobe and ffmpeg scans on a synthetic delivery file', async () => {
    const dir = scratchDir();
    const path = join(dir, 'final.mp4');
    const generated = spawnSync(
      'ffmpeg',
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=size=320x240:rate=30:duration=1.5',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=48000:duration=1.5',
        '-map',
        '0:v',
        '-map',
        '1:a',
        '-vf',
        'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-color_primaries',
        'bt709',
        '-color_trc',
        'bt709',
        '-colorspace',
        'bt709',
        '-color_range',
        'tv',
        '-af',
        'loudnorm=I=-14:TP=-1.5:LRA=11',
        '-c:a',
        'aac',
        '-ac',
        '2',
        '-ar',
        '48000',
        path,
      ],
      { encoding: 'utf8', timeout: 120_000 },
    );
    expect(generated.status, `fixture final failed: ${generated.stderr}`).toBe(0);
    const result = await checkExportQa(path, SMALL_TARGET, { memoryMb: 512 });
    expect(result.findings).toEqual([]);
    expect(result.report.ok).toBe(true);
    expect(result.report.checks).toHaveLength(19);
  }, 120_000);
});
