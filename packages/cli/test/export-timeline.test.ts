import { existsSync } from 'node:fs';
import { join } from 'node:path';

import {
  createClip,
  createStack,
  createTimeline,
  createTrack,
  createTransition,
  frameRange,
  toFrame,
} from '@cutwright/core';
import { afterEach, describe, expect, it } from 'vitest';

import { runCli } from '../src/index.js';
import {
  asArray,
  asRecord,
  captureCli,
  makeTempDir,
  parseEnvelopeJson,
  readTextFile,
  removeTempDir,
  resultRecord,
  writeTextFile,
  writeWorkspaceFixture,
} from './support.js';

/** Temporary workspaces created by the tests, removed after each test. */
const tempDirs: string[] = [];

/**
 * Builds a default two-segment edit workspace.
 *
 * @param overrides - Extra files keyed by path relative to the workspace.
 * @param editYaml - Optional replacement edit.yaml text.
 * @returns The workspace folder.
 */
function makeWorkspace(
  overrides: Readonly<Record<string, string>> = {},
  editYaml?: string,
): string {
  const directory = makeTempDir('cutwright-export-timeline-');
  tempDirs.push(directory);
  writeWorkspaceFixture(directory, {
    ...(editYaml === undefined ? {} : { editYaml }),
    extraFiles: overrides,
  });
  return directory;
}

/**
 * Runs one CLI invocation in a workspace, capturing stdout and stderr.
 *
 * @param cwd - Workspace working directory.
 * @param args - Arguments after `cutwright`.
 * @returns Exit code, stdout and stderr.
 */
async function runInWorkspace(
  cwd: string,
  args: readonly string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const captured = captureCli({ cwd });
  const exitCode = await runCli(args, captured.io);
  return { exitCode, stdout: captured.stdoutText(), stderr: captured.stderrText() };
}

/**
 * Builds a measured timeline document with a transition, an adjustment
 * track and an audio track, where every clip points at its own footage
 * source.
 *
 * @returns The timeline document.
 */
function timelineWithDrops() {
  const clipA = createClip('A', frameRange(toFrame(0), toFrame(60)), {
    sourcePath: 'footage/a.mov',
  });
  const clipB = createClip('B', frameRange(toFrame(0), toFrame(60)), {
    sourcePath: 'footage/b.mov',
  });
  const adjustment = createClip('grade', frameRange(toFrame(0), toFrame(120)), {
    kind: 'adjustment',
  });
  return createTimeline('measured drops', { num: 30, den: 1 }, [
    createTrack('V1', [clipA, createTransition('dissolve', 'SMPTE_Dissolve', 10, 10), clipB]),
    createTrack('A1', [clipA, clipB], { kind: 'Audio' }),
    createTrack('adjustment', [adjustment]),
  ]);
}

afterEach(() => {
  for (const directory of tempDirs.splice(0)) {
    removeTempDir(directory);
  }
});

describe('cutwright export-timeline (P7.05)', () => {
  it('writes a declared cut to edit/timeline.otio by default', async () => {
    const workspace = makeWorkspace();

    const { exitCode, stdout } = await runInWorkspace(workspace, [
      'export-timeline',
      workspace,
      '--json',
    ]);

    expect(exitCode).toBe(0);
    const envelope = parseEnvelopeJson(stdout);
    expect(envelope.ok).toBe(true);
    expect(envelope.command).toBe('export-timeline');
    const result = resultRecord(envelope);
    expect(result.format).toBe('otio');
    expect(result.source).toBe('declared');
    expect(result.frames).toBe(261);
    expect(result.clips).toBe(2);
    const outputPath = join(workspace, 'edit', 'timeline.otio');
    expect(result.path).toBe(outputPath);
    expect(existsSync(outputPath)).toBe(true);

    const otio = JSON.parse(readTextFile(outputPath)) as {
      OTIO_SCHEMA: string;
      name: string;
      tracks: {
        children: {
          children: { name: string; media_references: { DEFAULT_MEDIA: { target_url: string } } }[];
        }[];
      };
    };
    expect(otio.OTIO_SCHEMA).toBe('Timeline.1');
    expect(otio.name).toBe('CLI fixture reel');
    const videoClips = otio.tracks.children[0]?.children ?? [];
    expect(videoClips.map((clip) => clip.name)).toEqual(['L01', 'L02']);
    expect(videoClips[0]?.media_references.DEFAULT_MEDIA.target_url).toBe(
      join(workspace, 'footage', 'fixture.mov'),
    );
  });

  it('writes a CMX 3600 EDL from declared segments', async () => {
    const workspace = makeWorkspace(
      {},
      [
        'version: 1',
        'kind: reel',
        'preset: demo/reel',
        'title: EDL fixture',
        'sources:',
        '  - id: A',
        '    path: footage/fixture.mov',
        'script: script.yaml',
        'takes:',
        '  from: auto',
        'segments:',
        '  - { id: L01, source: A, in: 0.0, out: 1.0 }',
        '  - { id: L02, source: A, in: 2.0, out: 3.0 }',
        '',
      ].join('\n'),
    );

    const { exitCode, stdout } = await runInWorkspace(workspace, [
      'export-timeline',
      workspace,
      '--format',
      'edl',
      '--json',
    ]);

    expect(exitCode).toBe(0);
    const result = resultRecord(parseEnvelopeJson(stdout));
    expect(result.format).toBe('edl');
    expect(result.source).toBe('declared');
    expect(result.frames).toBe(60);
    const outputPath = join(workspace, 'edit', 'timeline.edl');
    expect(result.path).toBe(outputPath);
    const edl = readTextFile(outputPath);
    expect(edl).toContain('TITLE: EDL fixture');
    expect(edl).toContain('FCM: NON-DROP FRAME');
    expect(edl).toContain(
      '001  FIXTURE  V     C        00:00:00:00 00:00:00:29 00:00:00:00 00:00:00:29',
    );
    expect(edl).toContain(
      '002  FIXTURE  V     C        00:00:02:00 00:00:02:29 00:00:01:00 00:00:01:29',
    );
    expect(edl).toContain('* FROM CLIP NAME: L01');
    expect(edl).toContain(`* SOURCE FILE: ${join(workspace, 'footage', 'fixture.mov')}`);
  });

  it('prefers the measured timeline beside a rendered final', async () => {
    const workspace = makeWorkspace();
    const measured = createTimeline('cut-plan', { num: 30, den: 1 }, [
      createTrack('Video', [
        createClip('L01', frameRange(toFrame(12), toFrame(42)), {
          sourcePath: 'footage/fixture.mov',
        }),
        createClip('L02', frameRange(toFrame(60), toFrame(90)), {
          sourcePath: 'footage/fixture.mov',
        }),
      ]),
      createTrack(
        'Audio',
        [
          createClip('L01', frameRange(toFrame(12), toFrame(42)), {
            sourcePath: 'footage/fixture.mov',
          }),
          createClip('L02', frameRange(toFrame(60), toFrame(90)), {
            sourcePath: 'footage/fixture.mov',
          }),
        ],
        { kind: 'Audio' },
      ),
    ]);
    writeTextFile(join(workspace, 'edit', 'timeline.json'), `${JSON.stringify(measured)}\n`);

    const { exitCode, stdout } = await runInWorkspace(workspace, [
      'export-timeline',
      workspace,
      '--format',
      'edl',
      '--json',
    ]);

    expect(exitCode).toBe(0);
    const result = resultRecord(parseEnvelopeJson(stdout));
    expect(result.source).toBe('measured');
    expect(result.frames).toBe(60);
    const edl = readTextFile(join(workspace, 'edit', 'timeline.edl'));
    expect(edl).toContain(
      '001  FIXTURE  V     C        00:00:00:12 00:00:01:11 00:00:00:00 00:00:00:29',
    );
    expect(edl).toContain(
      '003  FIXTURE  V     C        00:00:02:00 00:00:02:29 00:00:01:00 00:00:01:29',
    );
  });

  it('writes FCPXML and warns about dropped retiming and generators', async () => {
    const workspace = makeWorkspace(
      {},
      [
        'version: 1',
        'kind: reel',
        'preset: demo/reel',
        'title: FCPXML fixture',
        'sources:',
        '  - id: A',
        '    path: footage/fixture.mov',
        'script: script.yaml',
        'takes:',
        '  from: auto',
        'segments:',
        '  - { id: L01, source: A, in: 0.0, out: 1.0 }',
        '  - { id: L02, source: A, in: 2.0, out: 3.0, atempo: 1.25 }',
        'cues:',
        '  - block: series/counter',
        '    at: { frame: 0 }',
        '    layer: front',
        '',
      ].join('\n'),
    );

    const { exitCode, stdout } = await runInWorkspace(workspace, [
      'export-timeline',
      workspace,
      '--format',
      'fcpxml',
      '--json',
    ]);

    expect(exitCode).toBe(0);
    const envelope = parseEnvelopeJson(stdout);
    expect(envelope.ok).toBe(true);
    const codes = envelope.findings.map((item) => item.code);
    expect(codes).toContain('CR-W8302');
    expect(codes).toContain('CR-W8304');
    expect(envelope.findings.every((item) => item.severity === 'warning')).toBe(true);
    const result = resultRecord(envelope);
    const dropped = asArray(result.dropped, 'dropped').map((item) => asRecord(item, 'drop'));
    expect(dropped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ feature: 'retiming', name: 'L02' }),
        expect.objectContaining({ feature: 'generators', name: 'series/counter' }),
      ]),
    );
    const outputPath = join(workspace, 'edit', 'timeline.fcpxml');
    expect(result.path).toBe(outputPath);
    const xml = readTextFile(outputPath);
    expect(xml).toContain('<!DOCTYPE fcpxml>');
    expect(xml).toContain('<fcpxml version="1.8">');
    expect(xml).toContain('width="1080"');
    expect(xml).toContain('height="1920"');
    expect(xml).toContain('name="L01"');
    expect(xml).toContain('name="L02"');
  });

  it('warns about drops in a measured timeline and leaves them out of the EDL', async () => {
    const workspace = makeWorkspace();
    writeTextFile(
      join(workspace, 'edit', 'timeline.json'),
      `${JSON.stringify(timelineWithDrops())}\n`,
    );

    const { exitCode, stdout } = await runInWorkspace(workspace, [
      'export-timeline',
      workspace,
      '--format',
      'edl',
      '--json',
    ]);

    expect(exitCode).toBe(0);
    const envelope = parseEnvelopeJson(stdout);
    const codes = envelope.findings.map((item) => item.code);
    expect(codes).toEqual(expect.arrayContaining(['CR-W8301', 'CR-W8303']));
    const result = resultRecord(envelope);
    const dropped = asArray(result.dropped, 'dropped').map((item) => asRecord(item, 'drop'));
    expect(dropped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ feature: 'effects', name: 'dissolve' }),
        expect.objectContaining({ feature: 'adjustment-clips', name: 'grade' }),
      ]),
    );
    const edl = readTextFile(join(workspace, 'edit', 'timeline.edl'));
    expect(edl).toContain('* FROM CLIP NAME: A');
    expect(edl).toContain('* FROM CLIP NAME: B');
    expect(edl).not.toContain('grade');
    expect(edl.split('\n').filter((line) => /^\d{3}  /.test(line))).toHaveLength(4);
  });

  it('merges edit-level retiming and cues into a measured timeline export without duplicates', async () => {
    const workspace = makeWorkspace(
      {},
      [
        'version: 1',
        'kind: reel',
        'preset: demo/reel',
        'title: Measured edit drops',
        'sources:',
        '  - id: A',
        '    path: footage/fixture.mov',
        'script: script.yaml',
        'takes:',
        '  from: auto',
        'segments:',
        '  - id: L01',
        '    source: A',
        '    in: 0.0',
        '    out: 4.2',
        '  - id: L02',
        '    source: A',
        '    in: 5.0',
        '    out: 9.5',
        '    atempo: 1.25',
        'cues:',
        '  - block: series/counter',
        '    at: { frame: 0 }',
        '    layer: front',
        '  - block: series/counter',
        '    at: { frame: 30 }',
        '    layer: front',
        '',
      ].join('\n'),
    );
    writeTextFile(
      join(workspace, 'edit', 'timeline.json'),
      `${JSON.stringify(timelineWithDrops())}\n`,
    );

    const { exitCode, stdout } = await runInWorkspace(workspace, [
      'export-timeline',
      workspace,
      '--format',
      'edl',
      '--json',
    ]);

    expect(exitCode).toBe(0);
    const envelope = parseEnvelopeJson(stdout);
    const result = resultRecord(envelope);
    expect(result.source).toBe('measured');
    const codes = envelope.findings.map((item) => item.code);
    expect(codes).toEqual(expect.arrayContaining(['CR-W8301', 'CR-W8302', 'CR-W8303', 'CR-W8304']));
    const dropped = asArray(result.dropped, 'dropped').map((item) => asRecord(item, 'drop'));
    expect(dropped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ feature: 'effects', name: 'dissolve' }),
        expect.objectContaining({ feature: 'adjustment-clips', name: 'grade' }),
        expect.objectContaining({ feature: 'retiming', name: 'L02' }),
        expect.objectContaining({ feature: 'generators', name: 'series/counter' }),
      ]),
    );
    expect(dropped).toHaveLength(4);
    expect(codes.filter((code) => code === 'CR-W8304')).toHaveLength(1);
  });

  it('prints human output with the written path', async () => {
    const workspace = makeWorkspace();

    const { exitCode, stdout } = await runInWorkspace(workspace, [
      'export-timeline',
      workspace,
      '--format',
      'edl',
    ]);

    expect(exitCode).toBe(0);
    expect(stdout).toContain('timeline.edl');
  });

  it('refuses an unknown format with a usage error', async () => {
    const workspace = makeWorkspace();

    const { exitCode, stdout } = await runInWorkspace(workspace, [
      'export-timeline',
      workspace,
      '--format',
      'xml',
      '--json',
    ]);

    expect(exitCode).toBe(2);
    const envelope = parseEnvelopeJson(stdout);
    expect(envelope.ok).toBe(false);
    expect(envelope.findings[0]?.code).toBe('CR-E8001');
  });

  it('reports a missing path and an edit with no segments', async () => {
    const missing = await runInWorkspace(makeTempDir('cutwright-export-missing-'), [
      'export-timeline',
      'nope',
      '--json',
    ]);
    // The missing run creates no workspace, so clean its temp folder here.
    expect(missing.exitCode).toBe(1);
    expect(parseEnvelopeJson(missing.stdout).findings[0]?.code).toBe('CR-E8002');

    const workspace = makeWorkspace(
      {},
      [
        'version: 1',
        'kind: reel',
        'preset: demo/reel',
        'title: Empty edit',
        'sources:',
        '  - id: A',
        '    path: footage/fixture.mov',
        'script: script.yaml',
        'takes:',
        '  from: auto',
        '',
      ].join('\n'),
    );
    const empty = await runInWorkspace(workspace, ['export-timeline', workspace, '--json']);
    expect(empty.exitCode).toBe(1);
    expect(parseEnvelopeJson(empty.stdout).findings[0]?.code).toBe('CR-E8301');
  });

  it('builds a timeline from nested stack tracks in a measured document', async () => {
    const workspace = makeWorkspace();
    const nested = createStack('nested', [
      createTrack('inner', [
        createClip('inner clip', frameRange(toFrame(0), toFrame(30)), {
          sourcePath: 'footage/inner.mov',
        }),
      ]),
    ]);
    const measured = createTimeline('nested', { num: 30, den: 1 }, [createTrack('V1', [nested])]);
    writeTextFile(join(workspace, 'edit', 'timeline.json'), `${JSON.stringify(measured)}\n`);

    const { exitCode, stdout } = await runInWorkspace(workspace, [
      'export-timeline',
      workspace,
      '--format',
      'otio',
      '--json',
    ]);

    expect(exitCode).toBe(0);
    const result = resultRecord(parseEnvelopeJson(stdout));
    expect(result.source).toBe('measured');
    expect(result.clips).toBe(1);
    const otio = JSON.parse(readTextFile(join(workspace, 'edit', 'timeline.otio'))) as {
      tracks: {
        children: {
          children: { children: { children: { name: string }[] }[] }[];
        }[];
      };
    };
    expect(otio.tracks.children[0]?.children[0]?.children[0]?.children[0]?.name).toBe('inner clip');
  });
});
