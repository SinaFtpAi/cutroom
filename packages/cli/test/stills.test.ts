import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { probeMedia } from '@cutwright/media';
import { buildCutTimeline } from '@cutwright/nodes';
import type { PlannedSegment } from '@cutwright/nodes';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { runCli } from '../src/index.js';
import {
  makeTempDir,
  parseEnvelopeJson,
  pathExists,
  removeTempDir,
  resultRecord,
  writeTextFile,
  writeWorkspaceFixture,
} from './support.js';

/**
 * The `stills` command (task P3.09): captures PNG stills from the
 * rendered final at seconds, frames, cuts and anchors. The fixture is
 * a two-second synthetic final with two declared segments, so cuts and
 * anchors resolve on the declared timeline.
 */

/** Scratch workspace folder for the suite. */
let workspaceDir = '';
/** Absolute edit folder inside the scratch workspace. */
let editDir = '';

beforeAll(() => {
  workspaceDir = makeTempDir('cutwright-stills-');
  writeWorkspaceFixture(workspaceDir, {
    editYaml: [
      'version: 1',
      'kind: story',
      'preset: demo/reel',
      'title: Stills fixture story',
      'sources:',
      '  - id: A',
      '    path: footage/fixture.mov',
      'script: script.yaml',
      'segments:',
      '  - id: L01',
      '    source: A',
      '    in: 0.0',
      '    out: 1.0',
      '  - id: L02',
      '    source: A',
      '    in: 1.2',
      '    out: 2.0',
      'markers:',
      '  - { name: middle, at: 1.5 }',
      'export:',
      '  - story',
      '',
    ].join('\n'),
  });
  editDir = workspaceDir;
  const finalPath = join(editDir, 'renders/final.mp4');
  writeTextFile(join(editDir, 'renders/.keep'), '');
  writeTextFile(join(editDir, 'footage/fixture.mov'), 'fake');
  const run = spawnSync(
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
      'color=c=blue:size=320x240:rate=30:duration=2',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:sample_rate=48000:duration=2',
      '-map',
      '0:v',
      '-map',
      '1:a',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      finalPath,
    ],
    { encoding: 'utf8', timeout: 120_000 },
  );
  expect(run.status, `fixture final failed: ${run.stderr}`).toBe(0);
  // Fix round, finding 15: cut/anchor stills refuse without a measured
  // timeline, so the shared fixture carries one matching the declared
  // spans (L01 source frames 0-30, L02 36-60 at 30 fps).
  const planned = (id: string, inFrame: number, outFrame: number): PlannedSegment => ({
    id,
    source: 'A',
    sourcePath: 'footage/fixture.mov',
    inFrame,
    outFrame,
    inSeconds: inFrame / 30,
    outSeconds: outFrame / 30,
    inPinned: false,
    outPinned: false,
    firstOnsetSeconds: inFrame / 30,
    lastOffsetSeconds: outFrame / 30,
    windowStartFrame: inFrame,
    windowEndFrame: outFrame,
    skipBeforeFrames: 0,
    skipAfterFrames: 0,
  });
  const measured = buildCutTimeline([planned('L01', 0, 30), planned('L02', 36, 60)], {
    num: 30,
    den: 1,
  });
  writeTextFile(join(editDir, 'edit/timeline.json'), `${JSON.stringify(measured)}\n`);
}, 180_000);

afterAll(() => {
  removeTempDir(workspaceDir);
});

/**
 * Runs the CLI in the fixture workspace, capturing stdout.
 *
 * @param args - Arguments after `cutwright`.
 * @returns The exit code and everything written to stdout.
 */
async function runStills(args: readonly string[]): Promise<{ exitCode: number; stdout: string }> {
  let stdout = '';
  const exitCode = await runCli(args, {
    writeOut: (text: string): void => {
      stdout += text;
    },
    writeErr: (): void => undefined,
    cwd: workspaceDir,
    env: {},
    isTTY: false,
  });
  return { exitCode, stdout };
}

describe('cutwright stills (P3.09)', () => {
  it('captures stills at seconds, frames, cuts and anchors', async () => {
    const { exitCode, stdout } = await runStills([
      'stills',
      '--json',
      editDir,
      '--at',
      '0.5',
      '--at',
      'f45',
      '--at',
      'cut',
      '--at',
      'anchor',
    ]);
    expect(exitCode).toBe(0);
    const result = resultRecord(parseEnvelopeJson(stdout));
    const stills = result.stills as { frame: number; path: string }[];
    // 0.5 s = frame 15, f45 = frame 45, the cut after L01 (1.0 s of
    // declared timeline) = frame 30, the marker at source 1.5 s sits
    // 0.3 s into L02, whose timeline start is frame 30, so frame 39.
    expect(stills.map((still) => still.frame)).toEqual([15, 30, 39, 45]);
    for (const still of stills) {
      expect(pathExists(still.path)).toBe(true);
      const probe = await probeMedia(still.path);
      expect(probe.width).toBe(320);
      expect(probe.height).toBe(240);
    }
  }, 180_000);

  it('refuses stills without --at as a usage error', async () => {
    const { exitCode, stdout } = await runStills(['stills', '--json', editDir]);
    expect(exitCode).toBe(2);
    expect(parseEnvelopeJson(stdout).findings[0]?.code).toBe('CR-E8001');
  });

  it('refuses an unknown --at value', async () => {
    const { exitCode, stdout } = await runStills(['stills', '--json', editDir, '--at', 'soon']);
    expect(exitCode).toBe(1);
    expect(parseEnvelopeJson(stdout).findings[0]?.code).toBe('CR-E1104');
  });

  it('refuses when no rendered final exists yet', async () => {
    const bareDir = makeTempDir('cutwright-stills-bare-');
    try {
      writeWorkspaceFixture(bareDir);
      let stdout = '';
      const exitCode = await runCli(['stills', '--json', bareDir, '--at', '0.5'], {
        writeOut: (text: string): void => {
          stdout += text;
        },
        writeErr: (): void => undefined,
        cwd: bareDir,
        env: {},
        isTTY: false,
      });
      expect(exitCode).toBe(1);
      expect(parseEnvelopeJson(stdout).findings[0]?.code).toBe('CR-E8002');
    } finally {
      removeTempDir(bareDir);
    }
  });

  it('refuses an anchor still when the edit declares no markers', async () => {
    const bareDir = makeTempDir('cutwright-stills-nomarkers-');
    try {
      writeWorkspaceFixture(bareDir);
      const { copyFileSync, mkdirSync } = await import('node:fs');
      mkdirSync(join(bareDir, 'renders'), { recursive: true });
      copyFileSync(join(editDir, 'renders/final.mp4'), join(bareDir, 'renders/final.mp4'));
      // A measured timeline must sit beside the final, or anchor
      // resolution refuses earlier for its absence (finding 15); this
      // test pins the no-markers refusal behind it.
      mkdirSync(join(bareDir, 'edit'), { recursive: true });
      copyFileSync(join(editDir, 'edit/timeline.json'), join(bareDir, 'edit/timeline.json'));
      let stdout = '';
      const exitCode = await runCli(['stills', '--json', bareDir, '--at', 'anchor'], {
        writeOut: (text: string): void => {
          stdout += text;
        },
        writeErr: (): void => undefined,
        cwd: bareDir,
        env: {},
        isTTY: false,
      });
      expect(exitCode).toBe(1);
      expect(parseEnvelopeJson(stdout).findings[0]?.code).toBe('CR-E1104');
    } finally {
      removeTempDir(bareDir);
    }
  }, 180_000);

  it('resolves cut and anchor stills from the measured timeline, not the declared spans', async () => {
    // Fix round, finding 8: the persisted measured timeline has L01
    // spanning timeline frames 0-20 and L02 starting at frame 20,
    // while the declared edit spans put the cut at frame 30. The
    // final was built from the measured edges, so stills follow them.
    const bareDir = makeTempDir('cutwright-stills-measured-');
    try {
      writeWorkspaceFixture(bareDir, {
        editYaml: [
          'version: 1',
          'kind: story',
          'preset: demo/reel',
          'title: Measured stills story',
          'sources:',
          '  - id: A',
          '    path: footage/fixture.mov',
          'script: script.yaml',
          'segments:',
          '  - id: L01',
          '    source: A',
          '    in: 0.0',
          '    out: 1.0',
          '  - id: L02',
          '    source: A',
          '    in: 1.2',
          '    out: 2.0',
          'markers:',
          '  - { name: middle, at: 1.5 }',
          'export:',
          '  - story',
          '',
        ].join('\n'),
      });
      mkdirSync(join(bareDir, 'renders'), { recursive: true });
      copyFileSync(join(editDir, 'renders/final.mp4'), join(bareDir, 'renders/final.mp4'));
      const planned = (id: string, inFrame: number, outFrame: number): PlannedSegment => ({
        id,
        source: 'A',
        sourcePath: 'footage/fixture.mov',
        inFrame,
        outFrame,
        inSeconds: inFrame / 30,
        outSeconds: outFrame / 30,
        inPinned: false,
        outPinned: false,
        firstOnsetSeconds: inFrame / 30,
        lastOffsetSeconds: outFrame / 30,
        windowStartFrame: inFrame,
        windowEndFrame: outFrame,
        skipBeforeFrames: 0,
        skipAfterFrames: 0,
      });
      const measured = buildCutTimeline([planned('L01', 0, 20), planned('L02', 36, 56)], {
        num: 30,
        den: 1,
      });
      writeTextFile(join(bareDir, 'edit/timeline.json'), `${JSON.stringify(measured)}\n`);
      let stdout = '';
      const exitCode = await runCli(
        ['stills', '--json', bareDir, '--at', 'cut', '--at', 'anchor'],
        {
          writeOut: (text: string): void => {
            stdout += text;
          },
          writeErr: (): void => undefined,
          cwd: bareDir,
          env: {},
          isTTY: false,
        },
      );
      expect(exitCode).toBe(0);
      const stills = resultRecord(parseEnvelopeJson(stdout)).stills as {
        frame: number;
        path: string;
      }[];
      // Cut at measured frame 20 (declared would be 30); the marker at
      // source frame 45 sits 9 frames into measured L02 (36-56), so
      // timeline frame 29 (declared would be 39).
      expect(stills.map((still) => still.frame)).toEqual([20, 29]);
    } finally {
      removeTempDir(bareDir);
    }
  }, 180_000);

  it('refuses cut stills when no measured timeline sits beside the final (finding 15)', async () => {
    const bareDir = makeTempDir('cutwright-stills-no-timeline-');
    try {
      writeWorkspaceFixture(bareDir);
      mkdirSync(join(bareDir, 'renders'), { recursive: true });
      copyFileSync(join(editDir, 'renders/final.mp4'), join(bareDir, 'renders/final.mp4'));
      let stdout = '';
      const exitCode = await runCli(['stills', '--json', bareDir, '--at', 'cut'], {
        writeOut: (text: string): void => {
          stdout += text;
        },
        writeErr: (): void => undefined,
        cwd: bareDir,
        env: {},
        isTTY: false,
      });
      expect(exitCode).toBe(1);
      const findings = parseEnvelopeJson(stdout).findings;
      expect(findings[0]?.code).toBe('CR-E3003');
      expect(findings[0]?.data).toMatchObject({ reason: 'missing-measured-timeline' });
    } finally {
      removeTempDir(bareDir);
    }
  }, 180_000);

  it('refuses a final with no readable frame rate instead of guessing one (finding 12)', async () => {
    const bareDir = makeTempDir('cutwright-stills-corrupt-');
    try {
      writeWorkspaceFixture(bareDir);
      mkdirSync(join(bareDir, 'renders'), { recursive: true });
      // An audio-only final probes cleanly but carries no frame rate:
      // the fallback used to guess the preset rate and mistime stills.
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
          'sine=frequency=440:sample_rate=48000:duration=2',
          '-c:a',
          'aac',
          join(bareDir, 'renders/final.mp4'),
        ],
        { encoding: 'utf8', timeout: 120_000 },
      );
      expect(generated.status, generated.stderr).toBe(0);
      let stdout = '';
      const exitCode = await runCli(['stills', '--json', bareDir, '--at', '0.5'], {
        writeOut: (text: string): void => {
          stdout += text;
        },
        writeErr: (): void => undefined,
        cwd: bareDir,
        env: {},
        isTTY: false,
      });
      expect(exitCode).toBe(1);
      const findings = parseEnvelopeJson(stdout).findings;
      expect(findings.map((item) => item.code)).toContain('CR-E3003');
      expect(findings.at(-1)?.data).toMatchObject({ reason: 'unknown-frame-rate' });
    } finally {
      removeTempDir(bareDir);
    }
  }, 180_000);

  it('resolves the published generation once: video and timeline from the same pointer (finding 5)', async () => {
    const bareDir = makeTempDir('cutwright-stills-generation-');
    try {
      writeWorkspaceFixture(bareDir);
      const generationDir = join(bareDir, 'renders/generations/gen-1');
      mkdirSync(generationDir, { recursive: true });
      copyFileSync(join(editDir, 'renders/final.mp4'), join(generationDir, 'final.mp4'));
      copyFileSync(join(editDir, 'edit/timeline.json'), join(generationDir, 'timeline.json'));
      writeTextFile(
        join(bareDir, 'renders/current.json'),
        `${JSON.stringify({
          generation: 'gen-1',
          finalPath: 'renders/generations/gen-1/final.mp4',
          timelinePath: 'renders/generations/gen-1/timeline.json',
        })}\n`,
      );
      // No legacy renders/final.mp4 or edit/timeline.json exists in
      // this fixture: only the pointer can satisfy the command.
      let stdout = '';
      const exitCode = await runCli(['stills', '--json', bareDir, '--at', '0.5', '--at', 'cut'], {
        writeOut: (text: string): void => {
          stdout += text;
        },
        writeErr: (): void => undefined,
        cwd: bareDir,
        env: {},
        isTTY: false,
      });
      expect(exitCode).toBe(0);
      const result = resultRecord(parseEnvelopeJson(stdout));
      expect(result.final).toBe(join(generationDir, 'final.mp4'));
      const stills = result.stills as { frame: number; path: string }[];
      expect(stills.map((still) => still.frame)).toEqual([15, 30]);
    } finally {
      removeTempDir(bareDir);
    }
  }, 180_000);

  it('ignores a generation pointer escaping the edit folder and falls back to the legacy pair', async () => {
    const bareDir = makeTempDir('cutwright-stills-escape-');
    try {
      writeWorkspaceFixture(bareDir);
      mkdirSync(join(bareDir, 'renders'), { recursive: true });
      mkdirSync(join(bareDir, 'edit'), { recursive: true });
      copyFileSync(join(editDir, 'renders/final.mp4'), join(bareDir, 'renders/final.mp4'));
      copyFileSync(join(editDir, 'edit/timeline.json'), join(bareDir, 'edit/timeline.json'));
      writeTextFile(
        join(bareDir, 'renders/current.json'),
        `${JSON.stringify({
          generation: 'evil',
          finalPath: '../outside.mp4',
          timelinePath: '../outside.json',
        })}\n`,
      );
      let stdout = '';
      const exitCode = await runCli(['stills', '--json', bareDir, '--at', '0.5'], {
        writeOut: (text: string): void => {
          stdout += text;
        },
        writeErr: (): void => undefined,
        cwd: bareDir,
        env: {},
        isTTY: false,
      });
      expect(exitCode).toBe(0);
      expect(resultRecord(parseEnvelopeJson(stdout)).final).toBe(
        join(bareDir, 'renders/final.mp4'),
      );
    } finally {
      removeTempDir(bareDir);
    }
  }, 180_000);

  it('runs overlapping stills from two edit directories under the heavy lock (finding 9)', async () => {
    const bareDirs = [
      makeTempDir('cutwright-stills-overlap-a-'),
      makeTempDir('cutwright-stills-overlap-b-'),
    ];
    try {
      for (const bareDir of bareDirs) {
        writeWorkspaceFixture(bareDir);
        mkdirSync(join(bareDir, 'renders'), { recursive: true });
        mkdirSync(join(bareDir, 'edit'), { recursive: true });
        copyFileSync(join(editDir, 'renders/final.mp4'), join(bareDir, 'renders/final.mp4'));
        copyFileSync(join(editDir, 'edit/timeline.json'), join(bareDir, 'edit/timeline.json'));
      }
      const runs = await Promise.all(
        bareDirs.map(async (bareDir) => {
          let stdout = '';
          const exitCode = await runCli(['stills', '--json', bareDir, '--at', '0.5'], {
            writeOut: (text: string): void => {
              stdout += text;
            },
            writeErr: (): void => undefined,
            cwd: bareDir,
            env: {},
            isTTY: false,
          });
          return { exitCode, stdout, bareDir };
        }),
      );
      for (const run of runs) {
        expect(run.exitCode).toBe(0);
        expect(pathExists(join(run.bareDir, 'renders/stills/still-15.png'))).toBe(true);
      }
    } finally {
      for (const bareDir of bareDirs) {
        removeTempDir(bareDir);
      }
    }
  }, 180_000);

  it('refuses a frame past the end of the final', async () => {
    const { exitCode, stdout } = await runStills(['stills', '--json', editDir, '--at', 'f600']);
    expect(exitCode).toBe(1);
    expect(parseEnvelopeJson(stdout).findings[0]?.code).toBe('CR-E3003');
  });
});
