import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { probeMedia } from '@cutwright/media';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { runCli } from '../src/index.js';
import { decodeThreadsArgs } from '../src/render.js';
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
 * The `render` command (task P3.09): renders a frame range of the
 * final video, or the full final. Layer renders land with the
 * HyperFrames pipeline (P5/P6), so a named layer still refuses with
 * the planned-kind finding instead of pretending to render.
 */

/** Scratch workspace folder for the suite. */
let workspaceDir = '';
/** Absolute edit folder inside the scratch workspace. */
let editDir = '';

beforeAll(() => {
  workspaceDir = makeTempDir('cutwright-render-');
  writeWorkspaceFixture(workspaceDir);
  editDir = workspaceDir;
  writeTextFile(join(editDir, 'renders/.keep'), '');
  writeTextFile(join(editDir, 'footage/fixture.mov'), 'fake');
  const finalPath = join(editDir, 'renders/final.mp4');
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
async function runRender(args: readonly string[]): Promise<{ exitCode: number; stdout: string }> {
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

describe('cutwright render (P3.09)', () => {
  it('caps decodes of 4K finals with -threads 2 and leaves smaller finals uncapped (finding 9)', () => {
    expect(decodeThreadsArgs(3840, 2160)).toEqual(['-threads', '2']);
    expect(decodeThreadsArgs(4096, 2160)).toEqual(['-threads', '2']);
    expect(decodeThreadsArgs(1920, 1080)).toEqual([]);
    expect(decodeThreadsArgs(null, null)).toEqual([]);
  });

  it('renders an exact frame range of the final', async () => {
    const { exitCode, stdout } = await runRender([
      'render',
      '--json',
      editDir,
      '--frames',
      '10-40',
    ]);
    expect(exitCode).toBe(0);
    const result = resultRecord(parseEnvelopeJson(stdout));
    const output = join(editDir, 'renders/render-10-40.mp4');
    expect(result.output).toBe(output);
    expect(pathExists(output)).toBe(true);
    const probe = await probeMedia(output);
    expect(Number(probe.durationFrames)).toBe(30);
  }, 180_000);

  it('renders the full final without switches', async () => {
    const { exitCode, stdout } = await runRender(['render', '--json', editDir]);
    expect(exitCode).toBe(0);
    const result = resultRecord(parseEnvelopeJson(stdout));
    expect(result.output).toBe(join(editDir, 'renders/render-full.mp4'));
    const probe = await probeMedia(result.output as string);
    expect(Number(probe.durationFrames)).toBe(60);
  }, 180_000);

  it('refuses a named layer render as not implemented yet', async () => {
    const { exitCode, stdout } = await runRender(['render', '--json', editDir, '--layer', 'back']);
    expect(exitCode).toBe(1);
    expect(parseEnvelopeJson(stdout).findings[0]?.code).toBe('CR-E4401');
  });

  it('renders the full final with an explicit full layer', async () => {
    const { exitCode, stdout } = await runRender(['render', '--json', editDir, '--layer', 'full']);
    expect(exitCode).toBe(0);
    const result = resultRecord(parseEnvelopeJson(stdout));
    expect(result.output).toBe(join(editDir, 'renders/render-full.mp4'));
  }, 180_000);

  it('refuses a frame range past the end of the final', async () => {
    const { exitCode, stdout } = await runRender([
      'render',
      '--json',
      editDir,
      '--frames',
      '10-9999',
    ]);
    expect(exitCode).toBe(1);
    expect(parseEnvelopeJson(stdout).findings[0]?.code).toBe('CR-E3003');
  });

  it('refuses a final with no readable frame rate instead of guessing 30 fps (finding 12)', async () => {
    const bareDir = makeTempDir('cutwright-render-corrupt-');
    try {
      writeWorkspaceFixture(bareDir);
      mkdirSync(join(bareDir, 'renders'), { recursive: true });
      // An audio-only final probes cleanly but carries no frame rate:
      // the fallback used to guess 30 fps and mistime the trim.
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
      const exitCode = await runCli(['render', '--json', bareDir, '--frames', '10-40'], {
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
  });

  it('refuses when no rendered final exists yet', async () => {
    const bareDir = makeTempDir('cutwright-render-bare-');
    try {
      writeWorkspaceFixture(bareDir);
      let stdout = '';
      const exitCode = await runCli(['render', '--json', bareDir], {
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

  it('refuses an unknown layer name as a usage error', async () => {
    const { exitCode, stdout } = await runRender([
      'render',
      '--json',
      editDir,
      '--layer',
      'middle',
    ]);
    expect(exitCode).toBe(2);
    expect(parseEnvelopeJson(stdout).findings[0]?.code).toBe('CR-E8001');
  });

  it('stamps the render profile on the result and refuses an unknown one (audit #5b M4)', async () => {
    const draft = await runRender(['render', '--json', editDir, '--profile', 'draft']);
    expect(draft.exitCode).toBe(0);
    expect(resultRecord(parseEnvelopeJson(draft.stdout)).profile).toBe('draft');

    const bogus = await runRender(['render', '--json', editDir, '--profile', 'fast']);
    expect(bogus.exitCode).toBe(2);
    expect(parseEnvelopeJson(bogus.stdout).findings[0]?.code).toBe('CR-E8001');
  });

  it('refuses a malformed frame range as a usage error', async () => {
    const { exitCode, stdout } = await runRender([
      'render',
      '--json',
      editDir,
      '--frames',
      'soon-later',
    ]);
    expect(exitCode).toBe(2);
    expect(parseEnvelopeJson(stdout).findings[0]?.code).toBe('CR-E8001');
  });

  it('refuses a reversed frame range as a usage error', async () => {
    const { exitCode, stdout } = await runRender([
      'render',
      '--json',
      editDir,
      '--frames',
      '40-10',
    ]);
    expect(exitCode).toBe(2);
    expect(parseEnvelopeJson(stdout).findings[0]?.code).toBe('CR-E8001');
  });

  it('renders a frame range from a silent final (no-audio branch)', async () => {
    const bareDir = makeTempDir('cutwright-render-silent-');
    try {
      writeWorkspaceFixture(bareDir);
      mkdirSync(join(bareDir, 'renders'), { recursive: true });
      const silentFinal = join(bareDir, 'renders/final.mp4');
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
          'color=c=blue:size=320x240:rate=30:duration=2',
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          '-an',
          silentFinal,
        ],
        { encoding: 'utf8', timeout: 120_000 },
      );
      expect(generated.status, generated.stderr).toBe(0);
      let stdout = '';
      const exitCode = await runCli(['render', '--json', bareDir, '--frames', '10-40'], {
        writeOut: (text: string): void => {
          stdout += text;
        },
        writeErr: (): void => undefined,
        cwd: bareDir,
        env: {},
        isTTY: false,
      });
      expect(exitCode).toBe(0);
      const output = resultRecord(parseEnvelopeJson(stdout)).output as string;
      const probe = await probeMedia(output);
      expect(Number(probe.durationFrames)).toBe(30);
      expect(probe.audio).toBeNull();
    } finally {
      removeTempDir(bareDir);
    }
  }, 180_000);

  it('reports a read-only renders folder as CR-E8004 and leaves no temp file', async () => {
    const bareDir = makeTempDir('cutwright-render-readonly-');
    const rendersDir = join(bareDir, 'renders');
    try {
      writeWorkspaceFixture(bareDir);
      mkdirSync(rendersDir, { recursive: true });
      copyFileSync(join(editDir, 'renders/final.mp4'), join(rendersDir, 'final.mp4'));
      chmodSync(rendersDir, 0o500);
      let stdout = '';
      const exitCode = await runCli(['render', '--json', bareDir], {
        writeOut: (text: string): void => {
          stdout += text;
        },
        writeErr: (): void => undefined,
        cwd: bareDir,
        env: {},
        isTTY: false,
      });
      expect(exitCode).toBe(1);
      expect(parseEnvelopeJson(stdout).findings[0]?.code).toBe('CR-E8004');
      chmodSync(rendersDir, 0o700);
      expect(readdirSync(rendersDir)).not.toContain('.render-full.mp4.tmp');
    } finally {
      chmodSync(rendersDir, 0o700);
      removeTempDir(bareDir);
    }
  });

  it('renders from the published generation pointer when no legacy final exists (finding 5)', async () => {
    const bareDir = makeTempDir('cutwright-render-generation-');
    try {
      writeWorkspaceFixture(bareDir);
      const generationDir = join(bareDir, 'renders/generations/gen-9');
      mkdirSync(generationDir, { recursive: true });
      copyFileSync(join(editDir, 'renders/final.mp4'), join(generationDir, 'final.mp4'));
      writeTextFile(
        join(bareDir, 'renders/current.json'),
        `${JSON.stringify({
          generation: 'gen-9',
          finalPath: 'renders/generations/gen-9/final.mp4',
        })}\n`,
      );
      let stdout = '';
      const exitCode = await runCli(['render', '--json', bareDir, '--frames', '10-40'], {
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
      const probe = await probeMedia(result.output as string);
      expect(Number(probe.durationFrames)).toBe(30);
    } finally {
      removeTempDir(bareDir);
    }
  }, 180_000);

  it('runs overlapping frame-range renders from two edit directories under the heavy lock (finding 9)', async () => {
    const bareDirs = [
      makeTempDir('cutwright-render-overlap-a-'),
      makeTempDir('cutwright-render-overlap-b-'),
    ];
    try {
      for (const bareDir of bareDirs) {
        writeWorkspaceFixture(bareDir);
        mkdirSync(join(bareDir, 'renders'), { recursive: true });
        copyFileSync(join(editDir, 'renders/final.mp4'), join(bareDir, 'renders/final.mp4'));
      }
      const runs = await Promise.all(
        bareDirs.map(async (bareDir) => {
          const exitCode = await runCli(['render', '--json', bareDir, '--frames', '10-40'], {
            writeOut: (): void => undefined,
            writeErr: (): void => undefined,
            cwd: bareDir,
            env: {},
            isTTY: false,
          });
          return { exitCode, bareDir };
        }),
      );
      for (const run of runs) {
        expect(run.exitCode).toBe(0);
        expect(pathExists(join(run.bareDir, 'renders/render-10-40.mp4'))).toBe(true);
      }
    } finally {
      for (const bareDir of bareDirs) {
        removeTempDir(bareDir);
      }
    }
  }, 180_000);
});
