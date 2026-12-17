import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { runCli } from '../src/index.js';
import {
  makeTempDir,
  parseEnvelopeJson,
  removeTempDir,
  resultRecord,
  writeTextFile,
  writeWorkspaceFixture,
} from './support.js';

/**
 * The `qa` command (task P6.06): runs the TypeScript export QA over a
 * rendered final found through an edit folder or given directly as a
 * video file. The synthetic fixture is a real 1.5 second delivery file
 * matching a 320x240 preset so both the passing and failing verdicts
 * come from real ffprobe and ffmpeg scans.
 */

/** Scratch folders removed after the suite. */
const scratchDirs: string[] = [];

/** Workspace holding the passing 320x240 preset and final. */
let workspaceDir = '';
/** Workspace with the default 1080x1920 preset and the same 320x240 final. */
let wrongSizeWorkspace = '';
/** Standalone passing 320x240 final file for the direct-file mode. */
let finalFile = '';

/**
 * Creates one real delivery video matching a 320x240 30 fps profile.
 *
 * @param path - Output MP4 path.
 */
function writePassingFinal(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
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
}

/** Preset text with the 320x240 fixture delivery format. */
const SMALL_PRESET_YAML = [
  'version: 1',
  'extends: base/reel',
  'creator:',
  '  id: demo',
  'language:',
  '  ui: fa',
  '  digits: persian',
  '  latin_terms: latin',
  'format:',
  '  width: 320',
  '  height: 240',
  '  fps: 30',
  '  export: reel',
  '',
].join('\n');

beforeAll(() => {
  const fixtureDir = makeTempDir('cutwright-qa-fixture-');
  scratchDirs.push(fixtureDir);
  finalFile = join(fixtureDir, 'final.mp4');
  writePassingFinal(finalFile);

  workspaceDir = makeTempDir('cutwright-qa-');
  scratchDirs.push(workspaceDir);
  writeWorkspaceFixture(workspaceDir, { presetYaml: SMALL_PRESET_YAML });
  mkdirSync(join(workspaceDir, 'renders'), { recursive: true });
  copyFileSync(finalFile, join(workspaceDir, 'renders/final.mp4'));

  wrongSizeWorkspace = makeTempDir('cutwright-qa-wrong-size-');
  scratchDirs.push(wrongSizeWorkspace);
  writeWorkspaceFixture(wrongSizeWorkspace);
  mkdirSync(join(wrongSizeWorkspace, 'renders'), { recursive: true });
  copyFileSync(finalFile, join(wrongSizeWorkspace, 'renders/final.mp4'));
}, 180_000);

afterAll(() => {
  for (const dir of scratchDirs.splice(0)) {
    removeTempDir(dir);
  }
});

/**
 * Runs the CLI in one directory, capturing both output streams.
 *
 * @param args - Arguments after `cutwright`.
 * @param cwd - Working directory.
 * @returns Exit code and captured output.
 */
async function runQaCli(
  args: readonly string[],
  cwd: string = workspaceDir,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const exitCode = await runCli(args, {
    writeOut: (text: string): void => {
      stdout += text;
    },
    writeErr: (text: string): void => {
      stderr += text;
    },
    cwd,
    env: {},
    isTTY: false,
  });
  return { exitCode, stdout, stderr };
}

describe('cutwright qa (P6.06)', () => {
  it('passes export QA on the edit final using the preset delivery profile', async () => {
    const { exitCode, stdout } = await runQaCli(['qa', '--json', workspaceDir]);
    expect(exitCode).toBe(0);
    const envelope = parseEnvelopeJson(stdout);
    expect(envelope.command).toBe('qa');
    expect(envelope.findings).toEqual([]);
    const result = resultRecord(envelope);
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect((result.checks as unknown[]).length).toBe(19);
    expect(result.file).toBe(join(workspaceDir, 'renders/final.mp4'));

    const viaEditFile = await runQaCli(['qa', '--json', join(workspaceDir, 'edit.yaml')]);
    expect(viaEditFile.exitCode).toBe(0);
    expect(resultRecord(parseEnvelopeJson(viaEditFile.stdout)).ok).toBe(true);
  }, 120_000);

  it('prints the pass summary in human mode', async () => {
    const { exitCode, stdout } = await runQaCli(['qa', workspaceDir]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain('PASS:');
    expect(stdout).toContain(join(workspaceDir, 'renders/final.mp4'));
  }, 120_000);

  it('fails with E7xxx findings when the final breaks the preset profile', async () => {
    const { exitCode, stdout } = await runQaCli(
      ['qa', '--json', wrongSizeWorkspace],
      wrongSizeWorkspace,
    );
    expect(exitCode).toBe(1);
    const envelope = parseEnvelopeJson(stdout);
    const finding = envelope.findings.find((item) => item.code === 'CR-E7002');
    expect(finding).toBeDefined();
    expect(finding?.data).toEqual({ check: 'resolution' });
    const result = resultRecord(envelope);
    expect(result.ok).toBe(false);
    expect(result.errors).toContain('resolution');
  }, 120_000);

  it('accepts a rendered video file directly with the default delivery profile', async () => {
    const { exitCode, stdout } = await runQaCli(['qa', '--json', finalFile]);
    expect(exitCode).toBe(1);
    const envelope = parseEnvelopeJson(stdout);
    expect(envelope.findings.map((item) => item.code)).toContain('CR-E7002');
    const result = resultRecord(envelope);
    expect(result.file).toBe(finalFile);
    expect(result.ok).toBe(false);
    expect(result.errors).toContain('resolution');
  }, 120_000);

  it('refuses a missing final and a missing path with CR-E8002', async () => {
    const noFinalDir = makeTempDir('cutwright-qa-no-final-');
    scratchDirs.push(noFinalDir);
    writeWorkspaceFixture(noFinalDir);
    const noFinal = await runQaCli(['qa', '--json', noFinalDir]);
    expect(noFinal.exitCode).toBe(1);
    const noFinalEnvelope = parseEnvelopeJson(noFinal.stdout);
    expect(noFinalEnvelope.findings[0]?.code).toBe('CR-E8002');
    expect(noFinalEnvelope.findings[0]?.hint).toContain('cutwright run');

    const missing = await runQaCli(['qa', '--json', join(noFinalDir, 'nope')]);
    expect(missing.exitCode).toBe(1);
    expect(parseEnvelopeJson(missing.stdout).findings[0]?.code).toBe('CR-E8002');
  }, 120_000);

  it('rejects a non-video file passed directly with a clear usage finding', async () => {
    const textFile = join(workspaceDir, 'notes.txt');
    writeTextFile(textFile, 'not a video');
    const { exitCode, stdout } = await runQaCli(['qa', '--json', textFile]);
    expect(exitCode).toBe(1);
    expect(parseEnvelopeJson(stdout).findings[0]?.code).toBe('CR-E2001');
  }, 120_000);
});
