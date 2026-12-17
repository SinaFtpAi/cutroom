import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  FilterGraph,
  aresample,
  ass,
  asetpts,
  atempo,
  atrim,
  cropScaleZoom,
  format,
  fps,
  scale,
  setptsForRate,
} from '../src/filters/index.js';

/**
 * Outcome of one finished child process, captured for assertion messages.
 */
interface ProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Runs a command to completion collecting stderr, so a failure message can
 * show ffmpeg's own tail instead of a bare exit code.
 *
 * @param command - Program name, for example `ffmpeg`.
 * @param args - Argument list (never a shell string).
 * @returns Exit code and captured stderr text.
 */
function runProcess(command: string, args: readonly string[]): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });
    child.on('error', reject);
    child.on('close', (code: number | null) => {
      resolve({
        code,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
  });
}

/**
 * Counts the video frames in a file with ffprobe's counted-frames entry,
 * the same probe Studio's kit `make_takes.py` uses.
 *
 * @param path - Media file to count.
 * @returns Number of video frames read.
 */
async function countVideoFrames(path: string): Promise<number> {
  const result = await runProcess('ffprobe', [
    '-v',
    'error',
    '-count_frames',
    '-select_streams',
    'v:0',
    '-show_entries',
    'stream=nb_read_frames',
    '-of',
    'csv=p=0',
    path,
  ]);
  expect(result.code, `ffprobe failed: ${result.stderr.slice(-1000)}`).toBe(0);
  return Number.parseInt(result.stdout.trim(), 10);
}

/**
 * Minimal ASS script with one caption, enough for the ass filter to parse.
 */
const ASS_TEXT = `[Script Info]
ScriptType: v4.00+
PlayResX: 128
PlayResY: 72

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,20,&Hffffff,&Hffffff,&H0,&H0,0,0,0,0,100,100,0,0,1,1,0,2,10,10,10,1

[Events]
Format: Layer, Start, End, Style, Name, Actor, Effect, Text
Dialogue: 0,0:00:00.00,0:00:00.80,Default,,0,0,,Hello
`;

/**
 * End-to-end proof (task P2.03 tests): one labelled graph built only from
 * typed builders runs on synthetic media and keeps the exact frame count,
 * an expression crop-scale zoom actually changes pixels over time from a
 * static source, and the ASS builder renders from a path whose folder name
 * contains a space, brackets and an apostrophe.
 */
describe('filtergraph end to end on synthetic media', () => {
  it('runs a built graph and preserves the 30 input frames', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cutwright-filters-e2e-'));
    try {
      const graph = new FilterGraph();
      graph.chain(
        ['0:v'],
        [
          fps({ num: 30, den: 1 }),
          scale({ width: 64, height: 36 }),
          setptsForRate({ num: 30, den: 1 }),
          format('yuv420p'),
        ],
        'v',
      );
      graph.chain(
        ['1:a'],
        [
          atrim({ startSeconds: 0, endSeconds: 1 }),
          asetpts('PTS-STARTPTS'),
          atempo(4),
          aresample(48000),
        ],
        'a',
      );
      const outPath = join(dir, 'out.mkv');
      const result = await runProcess('ffmpeg', [
        '-hide_banner',
        '-v',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=size=128x72:rate=30:duration=1',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=1:sample_rate=48000',
        '-filter_complex',
        graph.toString(),
        '-map',
        '[v]',
        '-map',
        '[a]',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'pcm_s16le',
        outPath,
      ]);
      expect(result.code, `ffmpeg failed: ${result.stderr.slice(-2000)}`).toBe(0);
      await expect(countVideoFrames(outPath)).resolves.toBe(30);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('animates an expression crop-scale zoom: pixel hashes change over a static source', async () => {
    // The source is one frozen testsrc frame looped, so any pixel change
    // between frames can only come from the zoom animating. ffmpeg
    // evaluates crop w/h once at stream init, which made the previous
    // crop-expression form byte-identical on every frame (verified live
    // before the fix); framemd5 hashes each frame's pixels as text, so
    // equal hashes would mean a static zoom.
    const zoomChain = cropScaleZoom({ zoom: '1+0.1*n', outputWidth: 64, outputHeight: 36 });
    const result = await runProcess('ffmpeg', [
      '-hide_banner',
      '-v',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc=size=128x72:rate=30:duration=1,trim=end_frame=1,loop=loop=-1:size=1:start=0,setpts=N/(30*TB)',
      '-vf',
      `${zoomChain},format=gray`,
      '-frames:v',
      '21',
      '-f',
      'framemd5',
      '-',
    ]);
    expect(result.code, `ffmpeg failed: ${result.stderr.slice(-2000)}`).toBe(0);
    const hashes = result.stdout
      .split('\n')
      .filter((line) => line.startsWith('0,'))
      .map((line) => line.split(',').at(-1)?.trim());
    expect(hashes).toHaveLength(21);
    expect(new Set(hashes).size).toBeGreaterThan(1);
    expect(hashes[0]).not.toBe(hashes[20]);
  }, 60_000);

  it('renders ASS captions from a path with a space, brackets and an apostrophe', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cutwright-filters-ass-'));
    try {
      const clipsDir = join(dir, "creator's clips [v1]");
      await mkdir(clipsDir, { recursive: true });
      const captionsPath = join(clipsDir, 'my caps.ass');
      await writeFile(captionsPath, ASS_TEXT, 'utf8');
      const result = await runProcess('ffmpeg', [
        '-hide_banner',
        '-v',
        'error',
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=black:size=128x72:duration=0.5:rate=30',
        '-vf',
        ass({ filename: captionsPath }),
        '-frames:v',
        '3',
        '-f',
        'null',
        '-',
      ]);
      expect(result.code, `ffmpeg failed: ${result.stderr.slice(-2000)}`).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
