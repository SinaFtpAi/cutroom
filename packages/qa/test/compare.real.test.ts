import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { CutwrightError } from '@cutwright/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { compareVideoFrames } from '../src/compare.js';
import type { VideoCompareResult } from '../src/compare.js';
import { makeScratchDir, makeTestClip, removeScratchDirs, runFfmpeg } from './media-helpers.js';

/**
 * Real-world parity check for frame comparison (task P6.07, `@real`): runs
 * Studio's `compare_frames.py` resolved under `$CUTWRIGHT_FIXTURES` on
 * synthetic clips and checks that the TypeScript port agrees on exit
 * status, frame mismatch lines, PTS values and the final-frame hold report
 * for matching, pixel-mismatch, PTS-mismatch and invalid-format inputs.
 */

/** Fixtures root: `$CUTWRIGHT_FIXTURES`, defaulting to the studio checkout. */
const fixturesRoot = process.env.CUTWRIGHT_FIXTURES ?? '/home/sina/projects/studio';
/** Python comparison tool inside the Studio fixtures checkout. */
const pythonTool = join(fixturesRoot, 'system/studio/tools/compare_frames.py');

/** Frames in each synthetic clip: 0.4 s at 30 fps. */
const FRAME_COUNT = 12;

const scratchDirs: string[] = [];
let scratch = '';
let clipA = '';
let clipB = '';
let clipSmall = '';
let clipShifted = '';

/**
 * Runs the Python comparison tool for one parity case.
 *
 * @param args - Arguments after the script path.
 * @returns Captured status, stdout and stderr.
 */
function runPythonCompare(args: readonly string[]): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const result = spawnSync('python3', [pythonTool, ...args], {
    encoding: 'utf8',
    timeout: 120_000,
  });
  if (result.error !== undefined) {
    throw new Error(`Could not run compare_frames.py: ${result.error.message}`);
  }
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/**
 * Extracts Python's final-frame hold output line.
 *
 * @param stdout - Python tool stdout.
 * @returns The complete `final_frame_hold` line.
 */
function pythonHoldLine(stdout: string): string {
  const line = stdout.split(/\r?\n/).find((entry) => entry.startsWith('final_frame_hold:'));
  if (line === undefined) {
    throw new Error(`compare_frames.py printed no final_frame_hold line: ${stdout}`);
  }
  return line;
}

/**
 * Extracts Python's per-frame mismatch lines.
 *
 * @param stdout - Python tool stdout.
 * @returns Lines such as `frame 0: pixels`.
 */
function pythonFrameLines(stdout: string): string[] {
  return stdout.split(/\r?\n/).filter((line) => /^frame \d+: /.test(line));
}

/**
 * Formats the TypeScript result's mismatch lines in the Python tool's exact
 * shape so frame indexes, pixels and PTS values compare one-to-one.
 *
 * @param result - TypeScript comparison result.
 * @returns One line per mismatching frame.
 */
function tsFrameLines(result: VideoCompareResult): string[] {
  const lines: string[] = [];
  for (const frame of result.frames) {
    const differences: string[] = [];
    if (!frame.pixelsMatch) {
      differences.push('pixels');
    }
    if (!frame.ptsMatch) {
      differences.push(`PTS ${frame.baselinePts}s -> ${frame.candidatePts}s`);
    }
    if (differences.length > 0) {
      lines.push(`frame ${String(frame.index)}: ${differences.join(', ')}`);
    }
  }
  return lines;
}

/**
 * Formats the TypeScript result's hold report as Python prints it.
 *
 * @param result - TypeScript comparison result.
 * @returns The `final_frame_hold` output line.
 */
function tsHoldLine(result: VideoCompareResult): string {
  return `final_frame_hold: baseline=${result.finalFrameHold.baseline}, candidate=${result.finalFrameHold.candidate}`;
}

/**
 * Wraps a call expected to throw a CutwrightError.
 *
 * @param action - Call expected to throw.
 * @returns The thrown CutwrightError.
 */
async function expectCutwrightError(action: Promise<unknown>): Promise<CutwrightError> {
  try {
    await action;
  } catch (error) {
    if (error instanceof CutwrightError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected a CutwrightError to be thrown');
}

beforeAll(() => {
  scratch = makeScratchDir('compare-parity');
  scratchDirs.push(scratch);
  clipA = makeTestClip(join(scratch, 'a.mp4'), { rate: 30, duration: 0.4 });
  clipB = makeTestClip(join(scratch, 'b.mp4'), {
    rate: 30,
    duration: 0.4,
    filter: 'hue=h=90',
  });
  clipSmall = makeTestClip(join(scratch, 'small.mp4'), {
    width: 80,
    height: 60,
    rate: 30,
    duration: 0.4,
  });
  clipShifted = join(scratch, 'shifted.mp4');
  // Remux without re-encoding so decoded pixels stay identical while every
  // presentation timestamp moves by 0.1 s.
  runFfmpeg(['-i', clipA, '-c', 'copy', '-output_ts_offset', '0.1', clipShifted], 'shifted clip');
}, 120_000);

afterAll(() => {
  removeScratchDirs(scratchDirs);
});

describe.skipIf(!existsSync(pythonTool))('compare parity with compare_frames.py (@real)', () => {
  it('matches frames, PTS and hold output for identical clips', async () => {
    const python = runPythonCompare(['--frames', String(FRAME_COUNT), clipA, clipA]);
    expect(python.status).toBe(0);
    expect(python.stderr).toBe('');
    expect(python.stdout).toContain(`PASS: ${String(FRAME_COUNT)} frames match (from frame 0)`);
    const result = await compareVideoFrames({
      baselinePath: clipA,
      candidatePath: clipA,
      frames: FRAME_COUNT,
    });
    expect(result.ok).toBe(true);
    expect(result.mismatches).toBe(0);
    expect(result.frames).toHaveLength(FRAME_COUNT);
    expect(tsFrameLines(result)).toEqual(pythonFrameLines(python.stdout));
    expect(pythonFrameLines(python.stdout)).toEqual([]);
    expect(pythonHoldLine(python.stdout)).not.toContain('n/a');
    expect(tsHoldLine(result)).toBe(pythonHoldLine(python.stdout));
  });

  it('matches pixel-only mismatch frames, PTS and hold output', async () => {
    const python = runPythonCompare(['--frames', String(FRAME_COUNT), clipA, clipB]);
    expect(python.status).toBe(1);
    expect(python.stdout).toContain(
      `FAIL: ${String(FRAME_COUNT)}/${String(FRAME_COUNT)} frames differ`,
    );
    const result = await compareVideoFrames({
      baselinePath: clipA,
      candidatePath: clipB,
      frames: FRAME_COUNT,
    });
    expect(result.ok).toBe(false);
    expect(result.mismatches).toBe(FRAME_COUNT);
    expect(result.frames.every((frame) => !frame.pixelsMatch && frame.ptsMatch)).toBe(true);
    expect(tsFrameLines(result)).toEqual(pythonFrameLines(python.stdout));
    expect(tsFrameLines(result).every((line) => line.endsWith(': pixels'))).toBe(true);
    expect(tsHoldLine(result)).toBe(pythonHoldLine(python.stdout));
  });

  it('matches PTS-only mismatch values, pixels and hold output', async () => {
    const python = runPythonCompare(['--frames', String(FRAME_COUNT), clipA, clipShifted]);
    expect(python.status).toBe(1);
    expect(python.stdout).toContain(
      `FAIL: ${String(FRAME_COUNT)}/${String(FRAME_COUNT)} frames differ`,
    );
    const result = await compareVideoFrames({
      baselinePath: clipA,
      candidatePath: clipShifted,
      frames: FRAME_COUNT,
    });
    expect(result.ok).toBe(false);
    expect(result.mismatches).toBe(FRAME_COUNT);
    expect(result.frames.every((frame) => frame.pixelsMatch && !frame.ptsMatch)).toBe(true);
    expect(result.frames[0]).toMatchObject({
      baselinePts: '0',
      candidatePts: '1/10',
      pixelsMatch: true,
      ptsMatch: false,
    });
    expect(tsFrameLines(result)).toEqual(pythonFrameLines(python.stdout));
    expect(tsFrameLines(result)[0]).toContain('PTS 0s -> 1/10s');
    expect(tsHoldLine(result)).toBe(pythonHoldLine(python.stdout));
  });

  it('matches the invalid-format exit code and refusal', async () => {
    const python = runPythonCompare(['--frames', String(FRAME_COUNT), clipA, clipSmall]);
    expect(python.status).toBe(2);
    expect(python.stdout).toBe('');
    expect(python.stderr).toContain('comparison error: video formats differ:');
    const error = await expectCutwrightError(
      compareVideoFrames({
        baselinePath: clipA,
        candidatePath: clipSmall,
        frames: FRAME_COUNT,
      }),
    );
    expect(error.finding.code).toBe('CR-E3002');
    expect(error.finding.message).toContain('Video formats differ');
  });
});
