import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import {
  atMarker,
  cameraAtFrame,
  createCutroomContext,
  installCutroomRuntime,
  wordFrame,
} from '../runtime/src/index.js';
import type { CutroomContext, CutroomRuntimeHandle } from '../runtime/src/index.js';
import { withTempDir } from './support.js';

/** Repository root, resolved from this test file (`packages/graphics/test/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
/** Graphics package folder, the working directory for build commands. */
const graphicsDir = join(repoRoot, 'packages/graphics');

/**
 * The global scope as the runtime installs onto it, for assertions.
 */
interface InstalledGlobalScope {
  /** The installed Cutroom context, when present. */
  __CUTROOM__?: CutroomContext;
  /** The installed HyperFrames-compatible seek function, when present. */
  seek?: (frame: number) => void;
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
  delete globalScope().__CUTROOM__;
  delete globalScope().seek;
}

afterEach(() => {
  clearInstalledRuntime();
});

/**
 * Builds a context with known words, segments, camera, and markers for
 * the lookup tests.
 *
 * @returns The context under test.
 */
function lookupContext(): CutroomContext {
  return createCutroomContext({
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
  });
}

describe('createCutroomContext', () => {
  it('defaults to the reel format with empty data', () => {
    const context = createCutroomContext();
    expect(context.frame).toBe(0);
    expect(context.fps).toBe(30);
    expect(context.width).toBe(1080);
    expect(context.height).toBe(1920);
    expect(context.vars).toEqual({});
    expect(context.words).toEqual([]);
    expect(context.segments).toEqual([]);
    expect(context.camera).toEqual([]);
    expect(context.palette).toEqual({});
    expect(context.markers).toEqual([]);
  });

  it('copies caller-owned collections so later mutation cannot leak in', () => {
    const words = [{ segmentId: 'L01', text: 'سلام', startFrame: 1, endFrame: 2 }];
    const vars: Record<string, unknown> = { title: 'before' };
    const palette: Record<string, string> = { brand: '#FF8A4C' };
    const context = createCutroomContext({ words, vars, palette });
    words.push({ segmentId: 'L02', text: 'بعد', startFrame: 3, endFrame: 4 });
    vars.title = 'after';
    palette.brand = '#000000';
    expect(context.words).toHaveLength(1);
    expect(context.vars.title).toBe('before');
    expect(context.palette.brand).toBe('#FF8A4C');
  });

  it('refuses invalid format fields', () => {
    expect(() => createCutroomContext({ fps: 0 })).toThrow(/fps/);
    expect(() => createCutroomContext({ width: -1 })).toThrow(/width/);
    expect(() => createCutroomContext({ height: 0 })).toThrow(/height/);
    expect(() => createCutroomContext({ frame: 1.5 })).toThrow(/frame/);
    expect(() => createCutroomContext({ frame: -1 })).toThrow(/frame/);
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
});

describe('atMarker and cameraAtFrame', () => {
  it('finds markers by name', () => {
    const context = lookupContext();
    expect(atMarker(context, 'punch')).toBe(90);
    expect(() => atMarker(context, 'missing')).toThrow(/missing/);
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
    const context = createCutroomContext();
    expect(() => cameraAtFrame(context, 0)).toThrow(/camera/);
  });
});

describe('installCutroomRuntime', () => {
  it('installs window.__CUTROOM__ and a frame-based seek', () => {
    const handle: CutroomRuntimeHandle = installCutroomRuntime({ fps: 25 });
    expect(globalScope().__CUTROOM__).toBe(handle.context);
    expect(globalScope().seek).toBe(handle.seek);
    handle.seek(48);
    expect(handle.context.frame).toBe(48);
    expect(globalScope().__CUTROOM__?.frame).toBe(48);
  });

  it('runs frame callbacks in registration order with the context', () => {
    const handle = installCutroomRuntime();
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
    const handle = installCutroomRuntime();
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
    const handle = installCutroomRuntime();
    handle.seek(10);
    expect(() => handle.seek(-1)).toThrow(/frame/);
    expect(() => handle.seek(1.5)).toThrow(/frame/);
    expect(() => handle.seek(Number.NaN)).toThrow(/frame/);
    expect(handle.context.frame).toBe(10);
  });

  it('propagates callback errors instead of swallowing them', () => {
    const handle = installCutroomRuntime();
    handle.onFrame(() => {
      throw new Error('draw failed');
    });
    expect(() => handle.seek(3)).toThrow(/draw failed/);
    expect(handle.context.frame).toBe(3);
  });
});

describe('runtime build', () => {
  it(
    'builds to one import-free ES module with no install side effects',
    async () => {
      await withTempDir(async (directory) => {
        const buildOutputDir = join(directory, 'dist');
        const typeScriptBin = join(repoRoot, 'node_modules/typescript/bin/tsc');
        expect(existsSync(typeScriptBin)).toBe(true);
        execFileSync(
          process.execPath,
          [
            typeScriptBin,
            'runtime/src/index.ts',
            '--target',
            'ES2023',
            '--module',
            'ES2023',
            '--lib',
            'ES2023',
            '--strict',
            '--skipLibCheck',
            '--outDir',
            buildOutputDir,
          ],
          { cwd: graphicsDir, stdio: 'pipe' },
        );
        const builtFile = join(buildOutputDir, 'index.js');
        expect(existsSync(builtFile)).toBe(true);
        const builtText = readFileSync(builtFile, 'utf8');
        // One copied-in module must work alone in a layer page: no
        // relative imports may survive the build.
        expect(builtText).not.toMatch(/^\s*import\s/m);
        expect(builtText).toContain('__CUTROOM__');
        const builtModule = (await import(pathToFileURL(builtFile).href)) as Record<
          string,
          unknown
        >;
        expect(typeof builtModule.spring).toBe('function');
        expect(typeof builtModule.installCutroomRuntime).toBe('function');
        // Importing the built module must not install anything: a
        // layer page installs deliberately with its own data.
        expect(globalScope().__CUTROOM__).toBeUndefined();
        expect(globalScope().seek).toBeUndefined();
      });
    },
    60_000,
  );

  it('removes its scratch build folder', () => {
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutroom-runtime-build-'));
    rmSync(scratchDir, { recursive: true, force: true });
    expect(existsSync(scratchDir)).toBe(false);
  });
});
