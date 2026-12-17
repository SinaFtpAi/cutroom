import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { CutwrightError } from '../../core/src/index.js';
import type { HyperframesRunner, LayerRenderRequest } from '../src/layer.js';
import {
  buildFrontEncodeArgs,
  buildFrontSnapshotArgs,
  buildLayerCheckArgs,
  buildLayerRenderArgs,
  createSystemHyperframesRunner,
  hyperframesChildEnv,
  parseHfLines,
  planFrameRanges,
  renderLayer,
  resolveLayerWorkers,
  snapshotProjectStills,
} from '../src/layer.js';

/**
 * Layer render (task P5.09 parts a and b): the render package runs
 * `hyperframes check` on the generated layer project, then renders
 * the layer headless on the CPU with `--strict`, telemetry off,
 * the worker count from `hyperframes/api`, and a bounded spool;
 * the front layer renders only its unique caption keyframes and
 * holds them. The HyperFrames runner is the injection seam, so
 * these tests fake it (writing real tiny media with ffmpeg where a
 * probe must pass) and pin the arguments, ordering, `@hf-` line
 * parsing, spool accounting, and cleanup around it.
 */

/** Scratch folders created by one test, removed after it. */
const scratchDirs: string[] = [];

/**
 * Creates one empty scratch folder.
 *
 * @returns The folder path.
 */
function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cutwright-layer-'));
  scratchDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Writes `frames` valid alpha frames (64 by 64) to `outputPath` as
 * ProRes 4444, so the post-render probe sees a real stream.
 *
 * @param outputPath - Media file to write.
 * @param frames - Frame count to encode.
 */
function writeAlphaMovie(outputPath: string, frames: number): void {
  execFileSync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=black:s=64x64:r=30',
      '-frames:v',
      String(frames),
      '-c:v',
      'prores_ks',
      '-profile:v',
      '4444',
      '-pix_fmt',
      'yuva444p10le',
      '-an',
      outputPath,
    ],
    { stdio: 'pipe', timeout: 60_000 },
  );
}

/**
 * Writes one valid 64 by 64 PNG still.
 *
 * @param outputPath - PNG file to write.
 */
function writePng(outputPath: string): void {
  execFileSync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=white:s=64x64:r=30',
      '-frames:v',
      '1',
      '-pix_fmt',
      'rgba',
      outputPath,
    ],
    { stdio: 'pipe', timeout: 60_000 },
  );
}

/**
 * One runner call as the fake saw it.
 */
interface RecordedCall {
  args: readonly string[];
  env: Record<string, string>;
  cwd: string;
}

/**
 * Builds a fake HyperFrames runner: `check` passes, `render`
 * writes a real movie with the expected frame count plus one
 * extract-cache junk file, and `snapshot` writes one PNG per
 * requested time, each named as the real CLI names stills.
 *
 * @param options - Expected render frames and behaviour switches.
 * @returns The runner and its recorded calls.
 */
function fakeRunner(options: {
  renderFrames: number;
  checkExitCode?: number;
  renderExitCode?: number;
  pngFrames?: number;
}) {
  const calls: RecordedCall[] = [];
  const runner: HyperframesRunner = (_executable, args, runOptions) => {
    calls.push({ args, env: runOptions.env, cwd: runOptions.cwd });
    const command = args[0];
    if (command === 'check') {
      const exitCode = options.checkExitCode ?? 0;
      return Promise.resolve({
        exitCode,
        // Real `check --json` reports on stdout, lint issues inside.
        stdout:
          exitCode === 0
            ? '{"ok":true}\n'
            : '{"ok":false,"errorCount":1,"findings":[{"severity":"error","code":"layout_overflow","message":"Text overflows its frame box."}]}\n',
        stderrTail: [],
        timedOut: false,
        memoryExceeded: false,
        signal: null,
      });
    }
    if (command === 'render') {
      const renderExit = options.renderExitCode ?? 0;
      const outputIndex = args.indexOf('--output');
      const outputPath = args[outputIndex + 1];
      const formatIndex = args.indexOf('--format');
      if (
        outputPath !== undefined &&
        renderExit === 0 &&
        args[formatIndex + 1] === 'png-sequence'
      ) {
        mkdirSync(outputPath, { recursive: true });
        const pngCount = options.pngFrames ?? options.renderFrames;
        for (let frame = 1; frame <= pngCount; frame += 1) {
          writeFileSync(
            join(outputPath, `frame-${String(frame).padStart(6, '0')}.png`),
            'fake-png-bytes',
            'utf8',
          );
        }
      } else if (outputPath !== undefined && renderExit === 0) {
        writeAlphaMovie(outputPath, options.renderFrames);
      }
      const cacheIndex = args.indexOf('--frames-cache-dir');
      const cacheDir = args[cacheIndex + 1];
      if (cacheDir !== undefined) {
        mkdirSync(cacheDir, { recursive: true });
        writeFileSync(join(cacheDir, 'extracted.bin'), 'junk-cache-bytes', 'utf8');
      }
      const stdout =
        renderExit === 0
          ? '@hf-result {"version":1,"operation":"render","motion_blur":{"samples":4}}\nrender done\n'
          : '@hf-diagnostic {"version":1,"operation":"render","code":"CAPTURE_FAILED"}\n';
      return Promise.resolve({
        exitCode: renderExit,
        stdout,
        stderrTail: renderExit === 0 ? [] : ['boom'],
        timedOut: false,
        memoryExceeded: false,
        signal: null,
      });
    }
    if (command === 'snapshot') {
      const atIndex = args.indexOf('--at');
      const times = (args[atIndex + 1] ?? '').split(',');
      const outIndex = args.indexOf('-o');
      const outDir = args[outIndex + 1] ?? runOptions.cwd;
      mkdirSync(outDir, { recursive: true });
      for (const time of times) {
        writePng(join(outDir, `at-${time}s.png`));
      }
      return Promise.resolve({
        exitCode: 0,
        stdout: '',
        stderrTail: [],
        timedOut: false,
        memoryExceeded: false,
        signal: null,
      });
    }
    return Promise.resolve({
      exitCode: 1,
      stdout: `unexpected command ${command ?? '(none)'}\n`,
      stderrTail: [],
      timedOut: false,
      memoryExceeded: false,
      signal: null,
    });
  };
  return { runner, calls };
}

/**
 * Builds one render request against a scratch project folder.
 *
 * @param overrides - Request fields to replace.
 * @returns The request plus its folders.
 */
function makeRequest(overrides: Partial<LayerRenderRequest> = {}): {
  root: string;
  projectDir: string;
  request: LayerRenderRequest;
} {
  const root = scratchDir();
  const projectDir = join(root, 'project');
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, 'index.html'), '<html></html>\n', 'utf8');
  return {
    root,
    projectDir,
    request: {
      projectDir,
      layer: 'back',
      outputPath: join(root, 'layer.mov'),
      spoolDir: join(root, 'spool'),
      totalFrames: 30,
      rate: { num: 30, den: 1 },
      ...overrides,
    } as LayerRenderRequest,
  };
}

describe('layer argument builders', () => {
  it('checks the project before rendering, strict and CPU-only', () => {
    expect(buildLayerCheckArgs('/p/project')).toEqual([
      'check',
      '/p/project',
      '--json',
      '--no-browser-gpu',
      '--no-cache',
    ]);
    const args = buildLayerRenderArgs({
      projectDir: '/p/project',
      outputPath: '/p/layer.mov',
      format: 'prores4444',
      workers: 8,
      rate: { num: 30000, den: 1001 },
      frameRange: { startFrame: 30, endFrame: 90 },
      framesCacheDir: '/p/spool/hf-extract-cache',
      motionBlur: 'off',
      hdr: true,
    });
    expect(args[0]).toBe('render');
    expect(args).toContain('--strict');
    expect(args).toContain('--no-browser-gpu');
    expect(args).toContain('--workers');
    expect(args[args.indexOf('--workers') + 1]).toBe('8');
    expect(args).toContain('--format');
    expect(args[args.indexOf('--format') + 1]).toBe('mov');
    expect(args).toContain('--prores-profile');
    expect(args[args.indexOf('--prores-profile') + 1]).toBe('4444');
    expect(args).toContain('--hdr');
    expect(args).toContain('--page-motion-blur=off');
    // NTSC frame 30 starts at 1.001 s and frame 90 ends at 3.003 s.
    expect(args[args.indexOf('--start') + 1]).toBe('1.001');
    expect(args[args.indexOf('--end') + 1]).toBe('3.003');
    expect(args[args.indexOf('--fps') + 1]).toBe('30000/1001');
  });

  it('sends webm alpha without a ProRes profile and snapshots front keyframes only', () => {
    const args = buildLayerRenderArgs({
      projectDir: '/p/project',
      outputPath: '/p/layer.webm',
      format: 'webm-alpha',
      workers: 4,
      rate: { num: 30, den: 1 },
      framesCacheDir: '/p/cache',
    });
    expect(args[args.indexOf('--format') + 1]).toBe('webm');
    expect(args).not.toContain('--prores-profile');
    expect(args).not.toContain('--start');
    const snapshot = buildFrontSnapshotArgs({
      projectDir: '/p/project',
      timesSeconds: ['0', '7', '7.5'],
      outDir: '/p/stills',
    });
    expect(snapshot.slice(0, 3)).toEqual(['snapshot', '/p/project', '--at']);
    expect(snapshot).toContain('--no-browser-gpu');
    const encode = buildFrontEncodeArgs({
      framesDir: '/p/spool/frames',
      outputPath: '/p/front.mov',
      format: 'prores4444',
      rate: { num: 30, den: 1 },
    });
    expect(encode.join(' ')).toContain('frame-%06d.png');
    expect(encode.join(' ')).toContain('prores_ks');
  });

  it('keeps telemetry and update checks off and the browser on the CPU in the child env', () => {
    const env = hyperframesChildEnv({
      HYPERFRAMES_NO_TELEMETRY: '0',
      HYPERFRAMES_NO_UPDATE_CHECK: '0',
      KEEP: 'yes',
    });
    expect(env.HYPERFRAMES_NO_TELEMETRY).toBe('1');
    expect(env.HYPERFRAMES_NO_UPDATE_CHECK).toBe('1');
    expect(env.PRODUCER_DISABLE_GPU).toBe('1');
    expect(env.KEEP).toBe('yes');
  });
});

describe('worker sizing and frame ranges', () => {
  it('honours an explicit worker count from hyperframes/api sizing', () => {
    expect(resolveLayerWorkers(90, 8)).toBe(8);
    const auto = resolveLayerWorkers(90);
    expect(Number.isInteger(auto)).toBe(true);
    expect(auto).toBeGreaterThanOrEqual(1);
    expect(() => resolveLayerWorkers(0)).toThrow(CutwrightError);
    expect(() => resolveLayerWorkers(90, 0)).toThrow(CutwrightError);
  });

  it('splits a range into balanced, gap-free worker ranges', () => {
    expect(planFrameRanges(10, 20, 3)).toEqual([
      { startFrame: 10, endFrame: 14 },
      { startFrame: 14, endFrame: 17 },
      { startFrame: 17, endFrame: 20 },
    ]);
    expect(planFrameRanges(0, 2, 8)).toEqual([
      { startFrame: 0, endFrame: 1 },
      { startFrame: 1, endFrame: 2 },
    ]);
    expect(() => planFrameRanges(20, 20, 2)).toThrow(CutwrightError);
  });
});

describe('@hf- line parsing', () => {
  it('parses result and diagnostic JSON lines and ignores prose', () => {
    const parsed = parseHfLines(
      [
        'noise',
        '@hf-result {"version":1,"operation":"render","motion_blur":{"samples":4}}',
        '@hf-diagnostic {"version":1,"operation":"render","code":"CAPTURE_FAILED"}',
        '@hf-result {broken json',
        '',
      ].join('\n'),
    );
    expect(parsed.results).toHaveLength(1);
    expect(parsed.diagnostics).toHaveLength(1);
    expect(parsed.diagnostics[0]?.code).toBe('CAPTURE_FAILED');
  });
});

describe('renderLayer', () => {
  it('checks, then renders with strict args, measures the spool, and cleans caches', async () => {
    const { runner, calls } = fakeRunner({ renderFrames: 30 });
    const { root, projectDir, request } = makeRequest({ runner, workers: 8 });
    mkdirSync(join(projectDir, '.hyperframes'), { recursive: true });
    writeFileSync(join(projectDir, '.hyperframes', 'artifact.txt'), 'junk', 'utf8');
    const result = await renderLayer(request);
    expect(calls.map((call) => call.args[0])).toEqual(['check', 'render']);
    expect(calls[0]?.env.HYPERFRAMES_NO_TELEMETRY).toBe('1');
    expect(result.framesRendered).toBe(30);
    expect(result.workers).toBe(8);
    expect(result.hfResults).toHaveLength(1);
    expect(result.spoolPeakBytes).toBeGreaterThan(0);
    expect(result.cleanup.totalRemovedBytes).toBeGreaterThan(0);
    expect(existsSync(join(projectDir, '.hyperframes'))).toBe(false);
    expect(existsSync(join(root, 'spool', 'hf-extract-cache'))).toBe(false);
    expect(existsSync(result.outputPath)).toBe(true);
  });

  it('stops before rendering when hyperframes check fails, carrying the stdout issues', async () => {
    const { runner, calls } = fakeRunner({ renderFrames: 30, checkExitCode: 1 });
    const { request } = makeRequest({ runner });
    const error = await renderLayer(request).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CutwrightError);
    if (error instanceof CutwrightError) {
      expect(error.finding.code).toBe('CR-E6202');
      expect(error.finding.message).toContain('Text overflows its frame box.');
      expect(error.finding.data?.checkIssues).toEqual(['Text overflows its frame box.']);
      const stdoutTail = error.finding.data?.stdoutTail;
      expect(Array.isArray(stdoutTail)).toBe(true);
      expect((stdoutTail as string[]).join('\n')).toContain('layout_overflow');
    }
    expect(calls.map((call) => call.args[0])).toEqual(['check']);
  });

  it('maps a render diagnostic line onto the thrown finding', async () => {
    const { runner } = fakeRunner({ renderFrames: 30, renderExitCode: 1 });
    const { request } = makeRequest({ runner });
    const error = await renderLayer(request).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CutwrightError);
    if (error instanceof CutwrightError) {
      expect(error.finding.code).toBe('CR-E6201');
      expect(error.finding.data?.diagnosticCode).toBe('CAPTURE_FAILED');
    }
  });

  it('rejects a rendered movie with the wrong frame count', async () => {
    const { runner } = fakeRunner({ renderFrames: 12 });
    const { request } = makeRequest({ runner });
    await expect(renderLayer(request)).rejects.toBeInstanceOf(CutwrightError);
  });

  it('renders only front keyframes, holds them, and encodes exact frames', async () => {
    const { runner, calls } = fakeRunner({ renderFrames: 300 });
    const { request } = makeRequest({
      runner,
      layer: 'front',
      totalFrames: 300,
      frontKeyframes: [0, 210, 225, 240],
    });
    const result = await renderLayer(request);
    expect(calls.map((call) => call.args[0])).toEqual(['check', 'snapshot']);
    // Only the four keyframe times are captured: 0 s, 7 s, 7.5 s, 8 s.
    const snapshotCall = calls[1];
    const atIndex = snapshotCall?.args.indexOf('--at') ?? -1;
    expect(snapshotCall?.args[atIndex + 1]).toBe('0,7,7.5,8');
    expect(result.framesRendered).toBe(300);
    expect(result.keyframeCount).toBe(4);
    expect(result.spoolPeakBytes).toBeLessThan(2 * 1024 * 1024 * 1024);
    expect(existsSync(result.outputPath)).toBe(true);
    // The expanded hold sequence held one file per timeline frame.
    expect(readdirSync(join(result.spoolDir, 'frames')).length).toBeLessThanOrEqual(300);
  });

  it('renders a ranged front render starting mid-hold from the governing keyframe', async () => {
    const { runner, calls } = fakeRunner({ renderFrames: 300 });
    const { request } = makeRequest({
      runner,
      layer: 'front',
      totalFrames: 300,
      frameRange: { startFrame: 215, endFrame: 250 },
      frontKeyframes: [0, 210, 225, 240],
    });
    const result = await renderLayer(request);
    expect(calls.map((call) => call.args[0])).toEqual(['check', 'snapshot']);
    // The range opens inside the hold from frame 210, so that
    // governing keyframe (7 s) is captured even though it sits
    // before the range, then the in-range keyframes follow.
    const snapshotCall = calls[1];
    const atIndex = snapshotCall?.args.indexOf('--at') ?? -1;
    expect(snapshotCall?.args[atIndex + 1]).toBe('7,7.5,8');
    expect(result.framesRendered).toBe(35);
    expect(result.keyframeCount).toBe(3);
    expect(existsSync(result.outputPath)).toBe(true);
  });

  it('falls back to an ordinary render when no keyframe governs the range start', async () => {
    const { runner, calls } = fakeRunner({ renderFrames: 10 });
    const { request } = makeRequest({
      runner,
      layer: 'front',
      totalFrames: 30,
      frameRange: { startFrame: 10, endFrame: 20 },
      frontKeyframes: [15, 18],
    });
    const result = await renderLayer(request);
    // Frames 10 to 14 precede every keyframe, so no hold can
    // reproduce them: the render must take the ordinary path
    // instead of dropping those frames.
    expect(calls.map((call) => call.args[0])).toEqual(['check', 'render']);
    expect(result.framesRendered).toBe(10);
    expect(result.keyframeCount).toBeUndefined();
  });

  it('keeps front png-sequence spool frames as the output instead of clearing them', async () => {
    const { runner } = fakeRunner({ renderFrames: 30 });
    const { request } = makeRequest({
      runner,
      layer: 'front',
      format: 'png-sequence',
      totalFrames: 30,
      frontKeyframes: [0, 10],
    });
    const result = await renderLayer(request);
    expect(result.framesRendered).toBe(30);
    expect(result.keyframeCount).toBe(2);
    expect(readdirSync(join(result.spoolDir, 'frames'))).toHaveLength(30);
    expect(existsSync(join(result.spoolDir, 'frames', 'frame-000000.png'))).toBe(true);
    expect(existsSync(join(result.spoolDir, 'frames', 'frame-000029.png'))).toBe(true);
  });

  it('counts ordinary png-sequence output files against the expected frame count', async () => {
    const { runner } = fakeRunner({ renderFrames: 30 });
    const { request } = makeRequest({ runner, format: 'png-sequence' });
    const result = await renderLayer(request);
    expect(result.framesRendered).toBe(30);
    expect(readdirSync(result.outputPath)).toHaveLength(30);
    expect(result.spoolPeakBytes).toBeGreaterThan(0);
  });

  it('rejects an ordinary png-sequence render with the wrong PNG count', async () => {
    const { runner } = fakeRunner({ renderFrames: 30, pngFrames: 12 });
    const { request } = makeRequest({ runner, format: 'png-sequence' });
    const error = await renderLayer(request).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CutwrightError);
    if (error instanceof CutwrightError) {
      expect(error.finding.code).toBe('CR-E3101');
      expect(error.finding.data?.expectedFrameCount).toBe(30);
      expect(error.finding.data?.actualFrameCount).toBe(12);
    }
  });

  it('throws CR-E6203 when an ordinary render spool passes its byte cap', async () => {
    // (body follows: the fake runner writes a 16-byte cache file
    // into the spool, over the 8-byte cap this request allows)
    const { runner } = fakeRunner({ renderFrames: 30 });
    const { request } = makeRequest({ runner, spoolMaxBytes: 8 });
    const error = await renderLayer(request).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CutwrightError);
    if (error instanceof CutwrightError) {
      expect(error.finding.code).toBe('CR-E6203');
      expect(error.finding.data?.maxBytes).toBe(8);
      expect(Number(error.finding.data?.spoolBytes)).toBeGreaterThan(8);
    }
  });
});

describe('snapshotProjectStills', () => {
  it('captures exact-time stills through Cutwright snapshot args, telemetry-off env and runner seam', async () => {
    const { root, projectDir } = makeRequest();
    const outDir = join(root, 'stills');
    const { runner, calls } = fakeRunner({ renderFrames: 1 });
    const stills = await snapshotProjectStills({
      projectDir,
      timesSeconds: [0.5, 1.5],
      outDir,
      runner,
      timeoutMs: 1234,
      memoryMb: 512,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual(
      buildFrontSnapshotArgs({ projectDir, timesSeconds: ['0.5', '1.5'], outDir }),
    );
    expect(calls[0]?.cwd).toBe(root);
    expect(calls[0]?.env.HYPERFRAMES_NO_TELEMETRY).toBe('1');
    expect(calls[0]?.env.DO_NOT_TRACK).toBe('1');
    expect(calls[0]?.env.PRODUCER_DISABLE_GPU).toBe('1');
    expect(stills.get('at-0.5s.png')).toBe(join(outDir, 'at-0.5s.png'));
    expect(stills.get('at-1.5s.png')).toBe(join(outDir, 'at-1.5s.png'));
  });

  it('throws CR-E6201 when the snapshot run fails or a requested still is missing', async () => {
    const { root, projectDir } = makeRequest();
    const failing: HyperframesRunner = () =>
      Promise.resolve({
        exitCode: 2,
        stdout: '',
        stderrTail: ['snapshot blew up'],
        timedOut: false,
        memoryExceeded: false,
        signal: null,
      });
    const failed = await snapshotProjectStills({
      projectDir,
      timesSeconds: [0.5],
      outDir: join(root, 'stills-fail'),
      runner: failing,
    }).catch((caught: unknown) => caught);
    expect(failed).toBeInstanceOf(CutwrightError);
    if (failed instanceof CutwrightError) {
      expect(failed.finding.code).toBe('CR-E6201');
      expect(failed.finding.message).toContain('snapshot blew up');
    }

    const silent: HyperframesRunner = () =>
      Promise.resolve({
        exitCode: 0,
        stdout: '',
        stderrTail: [],
        timedOut: false,
        memoryExceeded: false,
        signal: null,
      });
    const missing = await snapshotProjectStills({
      projectDir,
      timesSeconds: [0.5],
      outDir: join(root, 'stills-empty'),
      runner: silent,
    }).catch((caught: unknown) => caught);
    expect(missing).toBeInstanceOf(CutwrightError);
    if (missing instanceof CutwrightError) {
      expect(missing.finding.code).toBe('CR-E6201');
      expect(missing.finding.message).toContain('did not write a still');
    }
  });
});

/**
 * Writes one real child script a test spawns through the system
 * runner (the runner runs `node <script>`, under the memory cap).
 *
 * @param root - Scratch folder for the script.
 * @param body - Script source.
 * @returns Absolute script path.
 */
function writeChildScript(root: string, body: string): string {
  const path = join(root, 'child.cjs');
  writeFileSync(path, body, 'utf8');
  return path;
}

describe('createSystemHyperframesRunner (real child)', () => {
  it('captures stdout, stderr tail, and the exit code of a real child', async () => {
    const root = scratchDir();
    const script = writeChildScript(
      root,
      [
        'process.stdout.write(\'hello\\n@hf-result {"version":1,"operation":"render"}\\n\');',
        "process.stderr.write('first warning\\nsecond warning\\n');",
        'process.exitCode = 3;',
        '',
      ].join('\n'),
    );
    const outcome = await createSystemHyperframesRunner()(script, [], {
      cwd: root,
      env: hyperframesChildEnv(),
      timeoutMs: 60_000,
      memoryMb: 512,
    });
    expect(outcome.exitCode).toBe(3);
    expect(outcome.stdout).toContain('@hf-result {"version":1,"operation":"render"}');
    expect(outcome.stderrTail).toContain('first warning');
    expect(outcome.stderrTail).toContain('second warning');
    expect(outcome.timedOut).toBe(false);
  }, 60_000);

  it('does not spawn at all when the signal is already aborted', async () => {
    const root = scratchDir();
    const marker = join(root, 'child-ran.txt');
    const script = writeChildScript(
      root,
      "require('node:fs').writeFileSync(process.argv[2], 'ran');\n",
    );
    const controller = new AbortController();
    controller.abort(new Error('already aborted before spawn'));
    const outcome = await createSystemHyperframesRunner()(script, [marker], {
      cwd: root,
      env: hyperframesChildEnv(),
      signal: controller.signal,
      timeoutMs: 60_000,
      memoryMb: 512,
    });
    expect(existsSync(marker)).toBe(false);
    expect(outcome.exitCode).toBeNull();
    expect(outcome.stderrTail.join('\n')).toContain('already aborted before spawn');
  }, 60_000);

  it('records the spawn error message when the child cannot start', async () => {
    const root = scratchDir();
    const script = writeChildScript(root, "process.stdout.write('hi\\n');\n");
    const outcome = await createSystemHyperframesRunner()(script, [], {
      cwd: join(root, 'no-such-cwd'),
      env: hyperframesChildEnv(),
      timeoutMs: 60_000,
      memoryMb: 512,
    });
    expect(outcome.exitCode).toBeNull();
    expect(outcome.stderrTail.join('\n')).toContain('ENOENT');
  }, 60_000);

  it('keeps the tail of stdout past the bound, where the @hf- lines sit', async () => {
    const root = scratchDir();
    const script = writeChildScript(
      root,
      [
        "const fs = require('node:fs');",
        'const chunk = Buffer.alloc(1024, 120);',
        'for (let index = 0; index < 17500; index += 1) fs.writeSync(1, chunk);',
        'fs.writeSync(1, \'\\n@hf-result {"version":1,"operation":"render"}\\n\');',
        '',
      ].join('\n'),
    );
    const outcome = await createSystemHyperframesRunner()(script, [], {
      cwd: root,
      env: hyperframesChildEnv(),
      timeoutMs: 60_000,
      memoryMb: 512,
    });
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout.length).toBeLessThanOrEqual(16 * 1024 * 1024);
    expect(outcome.stdout.length).toBeGreaterThan(15_000_000);
    expect(outcome.stdout.trimEnd().endsWith('@hf-result {"version":1,"operation":"render"}')).toBe(
      true,
    );
  }, 120_000);

  it('terminates a real child when the signal aborts mid-run', async () => {
    const root = scratchDir();
    const script = writeChildScript(root, 'setTimeout(() => undefined, 30_000);\n');
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new Error('stop now'));
    }, 300);
    const startedAt = Date.now();
    try {
      const outcome = await createSystemHyperframesRunner()(script, [], {
        cwd: root,
        env: hyperframesChildEnv(),
        signal: controller.signal,
        timeoutMs: 60_000,
        memoryMb: 512,
      });
      expect(outcome.exitCode).toBeNull();
      expect(outcome.signal).toBe('SIGTERM');
      expect(Date.now() - startedAt).toBeLessThan(15_000);
    } finally {
      clearTimeout(timer);
    }
  }, 60_000);
});
