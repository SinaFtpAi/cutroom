import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import {
  CutwrightRuntimeError,
  atMarker,
  atMarkerInContext,
  cameraAtFrame,
  createCutwrightContext,
  installCutwrightRuntime,
  random,
  wordFrame,
  wordFrameInContext,
} from '../runtime/src/index.js';
import type {
  CutwrightContext,
  CutwrightRuntimeHandle,
  CutwrightRuntimeHelpers,
} from '../runtime/src/index.js';

import { withHeavyProcessGuards } from './support.js';

/** Repository root, resolved from this test file (`packages/graphics/test/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * The global scope as the runtime installs onto it, for assertions.
 */
interface InstalledGlobalScope {
  /** The installed Cutwright context, when present. */
  __CUTWRIGHT__?: CutwrightContext;
  /** The installed HyperFrames-compatible seek function, when present. */
  seek?: (frame: number) => void;
  /** The published helper surface, when present. */
  __CUTWRIGHT_RUNTIME__?: CutwrightRuntimeHelpers;
}

/**
 * Runs one call expected to throw a {@link CutwrightRuntimeError} and
 * returns the caught error, so tests can pin its finding code.
 *
 * @param call - Call that must throw.
 * @returns The caught coded runtime error.
 */
function captureRuntimeError(call: () => unknown): CutwrightRuntimeError {
  try {
    call();
  } catch (error) {
    if (error instanceof CutwrightRuntimeError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected the call to throw a CutwrightRuntimeError');
}

/**
 * Reads the test process global scope through the same cast the runtime
 * installs with, so tests assert on the real installed values.
 *
 * @returns The global scope narrowed to the runtime install fields.
 */
function globalScope(): InstalledGlobalScope {
  return globalThis as unknown as InstalledGlobalScope;
}

/**
 * Removes every runtime install from the test process globals, so one
 * test never sees another test's context.
 */
function clearInstalledRuntime(): void {
  delete globalScope().__CUTWRIGHT__;
  delete globalScope().seek;
  delete globalScope().__CUTWRIGHT_RUNTIME__;
  delete (globalThis as unknown as Record<string, unknown>).addEventListener;
}

/**
 * Stubs the window event-target surface the HyperFrames bridge
 * subscribes to, because the Node test global has no dispatchEvent.
 * Returns a dispatch function that delivers one `hf-seek` detail to
 * every listener installs registered, exactly as a browser window
 * would. Call before installing the runtime.
 *
 * @returns The fake window dispatch for `hf-seek` details.
 */
function stubWindowEventTarget(): (detail: unknown) => void {
  const listeners = new Set<(event: { detail?: { time?: unknown } }) => void>();
  (globalThis as unknown as Record<string, unknown>).addEventListener = (
    _type: string,
    listener: (event: { detail?: { time?: unknown } }) => void,
  ): void => {
    listeners.add(listener);
  };
  return (detail: unknown): void => {
    for (const listener of listeners) {
      listener({ detail: detail as { time?: unknown } });
    }
  };
}

afterEach(() => {
  clearInstalledRuntime();
});

/**
 * Context init with known words, segments, camera, and markers for
 * the lookup tests, shared by the explicit-context and installed
 * forms so both read identical data.
 *
 * @returns The init data under test.
 */
function lookupInit(): Parameters<typeof createCutwrightContext>[0] {
  return {
    words: [
      { segmentId: 'L01', text: 'سلام', startFrame: 30, endFrame: 42 },
      { segmentId: 'L01', text: 'دنیا', startFrame: 42, endFrame: 55 },
      { segmentId: 'L01', text: 'دنیا', startFrame: 60, endFrame: 71 },
      { segmentId: 'L02', text: 'دنیا', startFrame: 90, endFrame: 99 },
    ],
    segments: [
      { id: 'L01', startFrame: 30, endFrame: 75 },
      { id: 'L02', startFrame: 90, endFrame: 120 },
    ],
    camera: [
      { scale: 1, x0: 0, y0: 0, layout: 'F' },
      { scale: 1.2, x0: 100, y0: 50, layout: 'S' },
    ],
    markers: [
      { name: 'intro', frame: 12 },
      { name: 'punch', frame: 90 },
    ],
  };
}

/**
 * Builds a context with the lookup data for the lookup tests.
 *
 * @returns The context under test.
 */
function lookupContext(): CutwrightContext {
  return createCutwrightContext(lookupInit());
}

describe('createCutwrightContext', () => {
  it('defaults to the reel format with empty data', () => {
    const context = createCutwrightContext();
    expect(context.frame).toBe(0);
    expect(context.fps).toBe(30);
    expect(context.width).toBe(1080);
    expect(context.height).toBe(1920);
    // Task P5.14: the context carries timing data only; cue variables
    // reach blocks through HyperFrames native bindings instead.
    expect('vars' in context).toBe(false);
    expect(context.words).toEqual([]);
    expect(context.segments).toEqual([]);
    expect(context.camera).toEqual([]);
    expect(context.palette).toEqual({});
    expect(context.markers).toEqual([]);
  });

  it('copies caller-owned collections so later mutation cannot leak in', () => {
    const words = [{ segmentId: 'L01', text: 'سلام', startFrame: 1, endFrame: 2 }];
    const palette: Record<string, string> = { brand: '#FF8A4C' };
    const context = createCutwrightContext({ words, palette });
    words.push({ segmentId: 'L02', text: 'بعد', startFrame: 3, endFrame: 4 });
    palette.brand = '#000000';
    expect(context.words).toHaveLength(1);
    expect(context.palette.brand).toBe('#FF8A4C');
  });

  it('refuses invalid format fields', () => {
    expect(() => createCutwrightContext({ fps: 0 })).toThrow(/fps/);
    expect(() => createCutwrightContext({ width: -1 })).toThrow(/width/);
    expect(() => createCutwrightContext({ height: 0 })).toThrow(/height/);
    expect(() => createCutwrightContext({ frame: 1.5 })).toThrow(/frame/);
    expect(() => createCutwrightContext({ frame: -1 })).toThrow(/frame/);
  });
});

describe('wordFrame', () => {
  it('finds the first occurrence start frame in a segment', () => {
    const context = lookupContext();
    expect(wordFrame(context, 'L01', 'دنیا')).toBe(42);
    expect(wordFrame(context, 'L02', 'دنیا')).toBe(90);
  });

  it('finds later occurrences and word ends on request', () => {
    const context = lookupContext();
    expect(wordFrame(context, 'L01', 'دنیا', { occurrence: 1 })).toBe(60);
    expect(wordFrame(context, 'L01', 'سلام', { end: true })).toBe(42);
  });

  it('throws a precise error for missing words and segments', () => {
    const context = lookupContext();
    expect(() => wordFrame(context, 'L01', 'غایب')).toThrow(/غایب.*L01/);
    expect(() => wordFrame(context, 'L99', 'دنیا')).toThrow(/L99/);
    expect(() => wordFrame(context, 'L01', 'دنیا', { occurrence: 5 })).toThrow(/occurrence 5/);
  });

  it('refuses invalid occurrence values', () => {
    const context = lookupContext();
    expect(() => wordFrame(context, 'L01', 'دنیا', { occurrence: -1 })).toThrow(/occurrence/);
    expect(() => wordFrame(context, 'L01', 'دنیا', { occurrence: 0.5 })).toThrow(/occurrence/);
  });

  it('supports the task signature against the installed context (finding 1)', () => {
    // Regression: the task text is wordFrame(segmentId, text) with no
    // context argument, modelled on the engine's W(seg, w); it must
    // read the installed context and agree with the explicit form.
    installCutwrightRuntime(lookupInit());
    expect(wordFrame('L01', 'دنیا')).toBe(42);
    expect(wordFrame('L01', 'دنیا', { occurrence: 1 })).toBe(60);
    expect(wordFrame('L01', 'سلام', { end: true })).toBe(42);
    expect(wordFrameInContext(lookupContext(), 'L01', 'دنیا')).toBe(42);
  });

  it('refuses the installed-context form when nothing is installed', () => {
    const missingWord = captureRuntimeError(() => wordFrame('L01', 'دنیا'));
    expect(missingWord.code).toBe('CR-E6104');
    expect(missingWord.message).toContain('No Cutwright context is installed');
    const missingMarker = captureRuntimeError(() => atMarker('punch'));
    expect(missingMarker.code).toBe('CR-E6104');
  });

  it('throws coded errors for invalid arguments and failed lookups (finding 2)', () => {
    const context = lookupContext();
    const invalidOccurrence = captureRuntimeError(() =>
      wordFrameInContext(context, 'L01', 'دنیا', { occurrence: -1 }),
    );
    expect(invalidOccurrence.code).toBe('CR-E6103');
    expect(invalidOccurrence.finding.docs).toBe('docs/findings/CR-E6103.md');
    const missingWord = captureRuntimeError(() => wordFrameInContext(context, 'L01', 'غایب'));
    expect(missingWord.code).toBe('CR-E6104');
    expect(missingWord.finding).toMatchObject({
      severity: 'error',
      docs: 'docs/findings/CR-E6104.md',
    });
    const invalidFormat = captureRuntimeError(() => createCutwrightContext({ fps: 0 }));
    expect(invalidFormat).toBeInstanceOf(TypeError);
    expect(invalidFormat.code).toBe('CR-E6103');
  });
});

describe('atMarker and cameraAtFrame', () => {
  it('finds markers by name', () => {
    const context = lookupContext();
    expect(atMarker(context, 'punch')).toBe(90);
    expect(atMarkerInContext(context, 'punch')).toBe(90);
    expect(() => atMarker(context, 'missing')).toThrow(/missing/);
  });

  it('supports the task signature atMarker(name) against the installed context', () => {
    installCutwrightRuntime(lookupInit());
    expect(atMarker('punch')).toBe(90);
    expect(atMarkerInContext(lookupContext(), 'intro')).toBe(12);
  });

  it('clamps camera lookups to the recorded frames like the series engine', () => {
    const context = lookupContext();
    expect(cameraAtFrame(context, 0).layout).toBe('F');
    expect(cameraAtFrame(context, 1).layout).toBe('S');
    expect(cameraAtFrame(context, 500).layout).toBe('S');
    expect(cameraAtFrame(context, -4).layout).toBe('F');
    expect(cameraAtFrame(context, 1.9).layout).toBe('S');
  });

  it('throws when no camera frames were provided', () => {
    const context = createCutwrightContext();
    expect(() => cameraAtFrame(context, 0)).toThrow(/camera/);
  });
});

describe('installCutwrightRuntime', () => {
  it('installs window.__CUTWRIGHT__ and a frame-based seek', () => {
    const handle: CutwrightRuntimeHandle = installCutwrightRuntime({ fps: 25 });
    expect(globalScope().__CUTWRIGHT__).toBe(handle.context);
    expect(globalScope().seek).toBe(handle.seek);
    expect(globalScope().__CUTWRIGHT_RUNTIME__).toBe(handle.runtime);
    handle.seek(48);
    expect(handle.context.frame).toBe(48);
    expect(globalScope().__CUTWRIGHT__?.frame).toBe(48);
  });

  it('publishes helpers bound to the installed context as __CUTWRIGHT_RUNTIME__ (finding 4)', () => {
    // Regression: the lint fixture called
    // window.__CUTWRIGHT_RUNTIME__.random(frame)() on a global nothing
    // installed. Install must publish it, with random(seed) keeping
    // its stream contract: random(seed) returns a function, and one
    // frame-pure value is random(frame)().
    const handle = installCutwrightRuntime(lookupInit());
    const runtime = globalScope().__CUTWRIGHT_RUNTIME__;
    expect(runtime).toBe(handle.runtime);
    expect(runtime?.context).toBe(handle.context);
    expect(runtime?.wordFrame('L01', 'دنیا')).toBe(42);
    expect(runtime?.atMarker('punch')).toBe(90);
    expect(runtime?.cameraAtFrame(1).layout).toBe('S');
    expect(typeof runtime?.spring).toBe('function');
    expect(runtime?.EASINGS.easeOut(0.5)).toBeGreaterThan(0.5);
    const stream = runtime?.random(42);
    expect(typeof stream).toBe('function');
    expect(stream?.()).toBe(random(42)());
    expect(runtime?.random(7)()).toBe(random(7)());
    expect(runtime?.random('segment-L04')()).toBe(random('segment-L04')());
  });

  it('runs frame callbacks in registration order with the context', () => {
    const handle = installCutwrightRuntime();
    const calls: string[] = [];
    handle.onFrame((frame, context) => {
      calls.push(`first:${String(frame)}:${String(context.frame)}`);
    });
    handle.onFrame((frame) => {
      calls.push(`second:${String(frame)}`);
    });
    handle.seek(7);
    expect(calls).toEqual(['first:7:7', 'second:7']);
  });

  it('stops calling a callback after unsubscribe', () => {
    const handle = installCutwrightRuntime();
    let callCount = 0;
    const unsubscribe = handle.onFrame(() => {
      callCount += 1;
    });
    handle.seek(1);
    unsubscribe();
    handle.seek(2);
    expect(callCount).toBe(1);
  });

  it('refuses invalid seek frames without moving the current frame', () => {
    const handle = installCutwrightRuntime();
    handle.seek(10);
    expect(() => {
      handle.seek(-1);
    }).toThrow(/frame/);
    expect(() => {
      handle.seek(1.5);
    }).toThrow(/frame/);
    expect(() => {
      handle.seek(Number.NaN);
    }).toThrow(/frame/);
    expect(handle.context.frame).toBe(10);
  });

  it('bridges HyperFrames hf-seek events (seconds) to integer frames', () => {
    // Regression (P5.01/P5.02 review finding 2): pinned HyperFrames
    // never calls the frame-based window.seek; it drives registered
    // timelines in seconds and dispatches `hf-seek` with detail.time
    // in seconds. The installed runtime must listen, convert at the
    // configured rate (rounding to the frame the time falls in), and
    // keep __CUTWRIGHT__.frame current for forward, backward, and
    // repeated seeks alike.
    const dispatchSeek = stubWindowEventTarget();
    const handle = installCutwrightRuntime({ fps: 30 });
    const drawnFrames: number[] = [];
    handle.onFrame((frame) => {
      drawnFrames.push(frame);
    });
    const hfSeek = (timeSeconds: number): void => {
      dispatchSeek({ time: timeSeconds });
    };
    hfSeek(2); // forward: 2s at 30fps is frame 60
    expect(handle.context.frame).toBe(60);
    expect(globalScope().__CUTWRIGHT__?.frame).toBe(60);
    hfSeek(0.5); // backward: 0.5s is frame 15
    expect(handle.context.frame).toBe(15);
    hfSeek(0.5); // repeated: draws again at the same frame
    expect(handle.context.frame).toBe(15);
    hfSeek(1.04); // 31.2 frames rounds to frame 31
    expect(handle.context.frame).toBe(31);
    expect(drawnFrames).toEqual([60, 15, 15, 31]);
    // Malformed seek details are ignored, never thrown into dispatch.
    dispatchSeek({});
    dispatchSeek({ time: Number.NaN });
    dispatchSeek(undefined);
    expect(handle.context.frame).toBe(31);
    expect(drawnFrames).toEqual([60, 15, 15, 31]);
  });

  it('converts seconds with seekToSeconds and ignores stale installs', () => {
    const dispatchSeek = stubWindowEventTarget();
    const first = installCutwrightRuntime({ fps: 25 });
    first.seekToSeconds(2);
    expect(first.context.frame).toBe(50);
    expect(() => {
      first.seekToSeconds(-1);
    }).toThrow(/seek time/);
    expect(() => {
      first.seekToSeconds(Number.NaN);
    }).toThrow(/seek time/);
    expect(first.context.frame).toBe(50);
    // A second install replaces the first: hf-seek events now drive
    // only the newest context, never the stale one.
    const second = installCutwrightRuntime({ fps: 10 });
    dispatchSeek({ time: 3 });
    expect(second.context.frame).toBe(30);
    expect(first.context.frame).toBe(50);
    expect(second.runtime.seekToSeconds).toBeTypeOf('function');
    second.runtime.seekToSeconds(1.5);
    expect(second.context.frame).toBe(15);
  });

  it('propagates callback errors instead of swallowing them', () => {
    const handle = installCutwrightRuntime();
    handle.onFrame(() => {
      throw new Error('draw failed');
    });
    expect(() => {
      handle.seek(3);
    }).toThrow(/draw failed/);
    expect(handle.context.frame).toBe(3);
  });
});

describe('HyperFrames hf-seek bridge (integration)', () => {
  it('drives the Cutwright frame through real HyperFrames seeks, forward, backward, and repeated', async () => {
    // Integration regression for the same finding: a layer-page
    // composition that only registers a dummy timeline (HyperFrames
    // owns seeking) and draws from the runtime frame must follow
    // HyperFrames' own snapshot seeks -- 1s, then 2s, then back to
    // 1s, then 2s again, in one page session -- landing on identical
    // pixels whenever the seek time repeats.
    execFileSync('pnpm', ['--filter', '@cutwright/graphics', 'run', 'build:runtime'], {
      cwd: repoRoot,
      stdio: 'pipe',
      timeout: 120_000,
    });
    const workDir = mkdtempSync(join(tmpdir(), 'cutwright-hf-bridge-'));
    try {
      const compositionDir = join(workDir, 'bridge-test');
      mkdirSync(compositionDir, { recursive: true });
      copyFileSync(
        join(repoRoot, 'packages/graphics/runtime/dist/index.js'),
        join(compositionDir, 'runtime.js'),
      );
      writeFileSync(
        join(compositionDir, 'index.html'),
        [
          '<!doctype html>',
          '<html lang="en">',
          '<head><meta charset="utf-8" /></head>',
          '<body style="margin:0">',
          '  <div id="root" data-composition-id="bridge-test" data-start="0" data-duration="4" data-width="540" data-height="960">',
          '    <div id="wrap" class="clip" data-start="0" data-duration="4" data-track-index="1" style="background:#111827;width:540px;height:960px">',
          '      <div id="bar" style="height:40px;background:#ff5a36;width:0%"></div>',
          '    </div>',
          '  </div>',
          '  <script type="module">',
          "    import { installCutwrightRuntime } from './runtime.js';",
          '    const handle = installCutwrightRuntime({ fps: 30 });',
          "    const bar = document.getElementById('bar');",
          '    handle.onFrame((frame) => {',
          "      bar.style.width = String((frame / 120) * 100) + '%';",
          '    });',
          '    window.__timelines = window.__timelines || {};',
          "    window.__timelines['bridge-test'] = {",
          '      duration: () => 4,',
          '      seek: () => undefined,',
          '      paused: () => true,',
          '      pause: () => undefined,',
          '      play: () => undefined,',
          '      timeScale: () => 1,',
          '    };',
          '  </script>',
          '</body>',
          '</html>',
          '',
        ].join('\n'),
        'utf8',
      );
      const outDir = join(workDir, 'snapshots');
      // Codex R2 finding 7: a real browser launch goes through the
      // heavy lock and the memory-capped runner (`--no-browser-gpu`
      // pins the CPU/SwiftShader browser configuration) instead of a
      // direct spawn that bypasses Cutwright's machine guards.
      await withHeavyProcessGuards(async (runGuarded) => {
        await runGuarded(
          'pnpm',
          [
            '--filter',
            '@cutwright/render',
            'exec',
            'hyperframes',
            'snapshot',
            compositionDir,
            '--at',
            '1,2,1,2',
            '--no-end',
            '--out',
            outDir,
            '--no-browser-gpu',
          ],
          { cwd: repoRoot, timeoutMs: 180_000 },
        );
      });
      const digestOf = (fileName: string): string =>
        createHash('sha256')
          .update(readFileSync(join(outDir, fileName)))
          .digest('hex');
      const firstOneSecond = digestOf('frame-00-at-1s.png');
      const firstTwoSeconds = digestOf('frame-01-at-2s.png');
      // Backward seek (2s -> 1s) and forward seek back (1s -> 2s)
      // reproduce the earlier frames byte for byte...
      expect(digestOf('frame-02-at-1s.png')).toBe(firstOneSecond);
      expect(digestOf('frame-03-at-2s.png')).toBe(firstTwoSeconds);
      // ...while different seek times draw different frames, proving
      // the bridge converted seconds to frames rather than sitting
      // at frame 0 (the original bug).
      expect(firstTwoSeconds).not.toBe(firstOneSecond);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  }, 300_000);
});

describe('runtime build', () => {
  it('runs the build:runtime script to one import-free ES module with no install side effects', async () => {
    // Regression (P5.02 review finding 3): this test used to
    // duplicate the tsc flags inline, so the actual build:runtime
    // entrypoint went untested in CI and the two copies drifted.
    // It now runs the package script itself and imports its output.
    execFileSync('pnpm', ['--filter', '@cutwright/graphics', 'run', 'build:runtime'], {
      cwd: repoRoot,
      stdio: 'pipe',
      timeout: 120_000,
    });
    const builtFile = join(repoRoot, 'packages/graphics/runtime/dist/index.js');
    expect(existsSync(builtFile)).toBe(true);
    const builtText = readFileSync(builtFile, 'utf8');
    // One copied-in module must work alone in a layer page: no
    // relative imports may survive the build.
    expect(builtText).not.toMatch(/^\s*import\s/m);
    expect(builtText).toContain('__CUTWRIGHT__');
    expect(builtText).toContain('__CUTWRIGHT_RUNTIME__');
    const builtModule = (await import(pathToFileURL(builtFile).href)) as Record<string, unknown>;
    expect(typeof builtModule.spring).toBe('function');
    expect(typeof builtModule.installCutwrightRuntime).toBe('function');
    expect(typeof builtModule.CutwrightRuntimeError).toBe('function');
    expect(typeof builtModule.wordFrameInContext).toBe('function');
    // The single-file bundle carries its coded errors without
    // importing core/zod, including frame-zero spring validation.
    const builtSpring = builtModule.spring as (options: unknown) => number;
    expect(() => builtSpring({ frame: 0, fps: 30, stiffness: 0 })).toThrow(/stiffness/);
    // The built bundle has its own copy of the error class, so read
    // the code off the caught value instead of instanceof.
    let builtErrorCode: unknown;
    try {
      builtSpring({ frame: 0, fps: 30, stiffness: 0 });
    } catch (error) {
      builtErrorCode = (error as { code?: unknown }).code;
    }
    expect(builtErrorCode).toBe('CR-E6103');
    // Importing the built module must not install anything: a
    // layer page installs deliberately with its own data.
    expect(globalScope().__CUTWRIGHT__).toBeUndefined();
    expect(globalScope().seek).toBeUndefined();
    expect(globalScope().__CUTWRIGHT_RUNTIME__).toBeUndefined();
  }, 180_000);
});
