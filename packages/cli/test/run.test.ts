import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import {
  ContentStore,
  CutwrightError,
  IssueStore,
  MUSIC_BED_ASSET_KEY,
  NodeKindRegistry,
  cacheKey,
  executePlan,
  finding,
  makeIssueEvent,
  saveRunState,
} from '@cutwright/core';
import type { Asset, NodeContext, RunOutcome } from '@cutwright/core';
import { buildCutTimeline, finishNode } from '@cutwright/nodes';
import type { PlannedSegment } from '@cutwright/nodes';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildRunRegistry, runCommand } from '../src/commands/run.js';
import { resolveFinalGeneration } from '../src/render.js';
import { runCli } from '../src/index.js';
import type { CommandContext } from '../src/index.js';
import {
  asRecord,
  makeTempDir,
  parseEnvelopeJson,
  pathExists,
  removeTempDir,
  resultRecord,
  writeTextFile,
  writeWorkspaceFixture,
} from './support.js';

/**
 * The `run` command (task P3.09): prints the plan summary, executes the
 * selected plan through the executor, streams progress, copies the
 * final video into `renders/`, and exits 3 with the exact next command
 * at a human gate. The executor is injected, so these tests pin the
 * command's own mapping. The YouTube finish test supplies the mastered
 * inputs and runs the real finish nodes.
 */

/** Scratch workspace folder for one test. */
let workspaceDir = '';
/** Absolute edit folder inside the scratch workspace. */
let editDir = '';
/** Byte length of the fake source footage. */
const SOURCE_BYTES = 'fake footage bytes for the run command fixture';

beforeEach(() => {
  workspaceDir = makeTempDir('cutwright-run-');
  writeWorkspaceFixture(workspaceDir);
  writeTextFile(join(workspaceDir, 'footage/fixture.mov'), SOURCE_BYTES);
  editDir = workspaceDir;
});

afterEach(() => {
  removeTempDir(workspaceDir);
});

/**
 * Writes one tiny real video the stub executor can report as its asset.
 *
 * @returns The video path.
 */
function stubVideoPath(directory: string = workspaceDir): string {
  const path = join(directory, 'stub-final.mp4');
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
      'color=c=blue:size=64x64:rate=30:duration=0.2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      path,
    ],
    { encoding: 'utf8', timeout: 60_000 },
  );
  expect(run.status, `stub video generation failed: ${run.stderr}`).toBe(0);
  return path;
}

/**
 * Writes a minimal story workspace for the fix-round run tests: the
 * default story target is `export-qa`, behind `encode-final`, with
 * pass-through kinds (voice-clean, grade, camera, music, sfx) in the
 * slice.
 *
 * @param directory - Folder to write the workspace into.
 * @param options - Whether the edit declares a music bed, plus extra YAML
 *   lines appended to the creator preset or the edit for the
 *   requested-processing branches (round 3, finding 2).
 * @returns The edit folder (the directory itself).
 */
function writeStoryFixture(
  directory: string,
  options: {
    withMusicBed?: boolean;
    presetExtraLines?: readonly string[];
    editExtraLines?: readonly string[];
  } = {},
): string {
  const soundLines =
    options.withMusicBed === true ? ['sound:', '  bed:', '    path: music/bed.mp3', ''] : [];
  writeWorkspaceFixture(directory, {
    // A story preset (extends base/story, matte off): the reel preset
    // would enable the matte chain and count as a processing request.
    extraFiles: {
      'presets/demo/story.yaml': [
        'version: 1',
        'extends: base/story',
        'creator:',
        '  id: demo',
        'language:',
        '  ui: fa',
        '  digits: persian',
        '  latin_terms: latin',
        ...(options.presetExtraLines ?? []),
        '',
      ].join('\n'),
    },
    editYaml: [
      'version: 1',
      'kind: story',
      'preset: demo/story',
      'title: Fix round story',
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
      'export:',
      '  - story',
      ...soundLines,
      ...(options.editExtraLines ?? []),
      '',
    ].join('\n'),
  });
  writeTextFile(join(directory, 'footage/fixture.mov'), SOURCE_BYTES);
  return directory;
}

/**
 * Builds one stub video asset for `runCommand` executor doubles.
 *
 * @param directory - Folder holding the stub video file.
 * @param nodeId - Producing node id the asset claims.
 * @param kind - Producing node kind the asset claims.
 * @returns The asset record for a `RunOutcome`.
 */
function stubVideoAsset(
  directory: string,
  nodeId: string,
  kind: string,
): { key: string; asset: RunOutcome['assets'][string] } {
  const path = stubVideoPath(directory);
  return {
    key: `${nodeId}:video`,
    asset: {
      key: `${nodeId}:video`,
      type: 'video',
      path,
      sha256: 'c'.repeat(64),
      bytes: statSync(path).size,
      producedBy: { node: nodeId, kind, kindVersion: '1', inputs: [] },
    },
  };
}

/**
 * Builds the run context with an injected executor stub.
 *
 * @param runExecutor - Executor stub the command should call.
 * @param stderrLines - Sink for progress lines the command writes.
 * @returns The command context.
 */
function runContext(
  runExecutor: NonNullable<CommandContext['runExecutor']>,
  stderrLines: string[] = [],
  jsonMode = true,
): CommandContext {
  return {
    cwd: workspaceDir,
    env: {},
    repoRoot: new URL('../../../', import.meta.url).pathname,
    runExecutor,
    json: jsonMode,
    writeErr: (text: string): void => {
      stderrLines.push(text);
    },
  };
}

describe('cutwright run (P3.09)', () => {
  it('summarizes the plan and reports progress without publishing a final for a non-encode target', async () => {
    const videoPath = stubVideoPath();
    const stderrLines: string[] = [];
    let calledWithNodeIds: string[] = [];
    let summarySeenBeforeExecutor = false;
    const context = runContext((plan, options) => {
      // Finding 14: the structured plan summary must already be on
      // stderr before the executor is ever called.
      summarySeenBeforeExecutor = stderrLines.some((line) => line.includes('plan-summary'));
      calledWithNodeIds = plan.nodes.map((node) => node.id);
      options.progress?.emit({ type: 'node-start', nodeId: 'ingest:source-A' });
      options.progress?.emit({ type: 'node-end', nodeId: 'ingest:source-A' });
      const outcome: RunOutcome = {
        exitCode: 0,
        state: { nodes: { 'ingest:source-A': { status: 'done' } } },
        assets: {
          'ingest:source-A:video': {
            key: 'ingest:source-A:video',
            type: 'video',
            path: videoPath,
            sha256: 'a'.repeat(64),
            bytes: statSync(videoPath).size,
            producedBy: {
              node: 'ingest:source-A',
              kind: 'ingest',
              kindVersion: '1',
              inputs: [],
            },
          },
        },
        findings: [],
      };
      return Promise.resolve(outcome);
    }, stderrLines);
    const outcome = await runCommand({ path: editDir, until: 'ingest:source-A' }, context);
    expect(calledWithNodeIds).toEqual(['ingest:source-A']);
    expect(outcome.findings).toEqual([]);
    expect(outcome.exitCode).toBeUndefined();
    const result = asRecord(outcome.result, 'run result');
    expect(result.summary).toMatchObject({
      nodesToRun: ['ingest:source-A'],
      cached: [],
      estimatedDiskBytes: Buffer.byteLength(SOURCE_BYTES),
      estimatedMemoryMb: expect.any(Number) as number,
      memoryBudgetMb: expect.any(Number) as number,
      heavySteps: expect.any(Array) as unknown[],
    });
    // Inline fixture segments total 8.7 s: one node (2 s) plus 8.7 s at
    // 0.5 s/s (4.35 s), rounded to 6 s.
    expect(asRecord(result.summary, 'summary').estimatedSeconds).toBe(6);
    // Finding 14: the summary is a structured stderr event emitted
    // before execution, never part of the final human lines.
    expect(summarySeenBeforeExecutor).toBe(true);
    const summaryEvent = JSON.parse(stderrLines[0] ?? '{}') as Record<string, unknown>;
    expect(summaryEvent.type).toBe('plan-summary');
    expect(summaryEvent.nodesToRun).toEqual(['ingest:source-A']);
    expect(summaryEvent.memoryBudgetMb).toBe(summaryEvent.estimatedMemoryMb);
    expect(summaryEvent.estimatedSeconds).toBe(6);
    expect(outcome.humanLines?.join('\n')).not.toContain('Plan summary');
    expect(outcome.humanLines?.join('\n')).toContain('ingest:source-A done');
    // Fix round, finding 16: an `--until ingest` partial run must not
    // pose as the final for stills/render (finding 5: no generation
    // pointer is flipped for a partial slice).
    const finalPath = join(editDir, 'renders/final.mp4');
    expect(pathExists(finalPath)).toBe(false);
    expect(pathExists(join(editDir, 'renders/current.json'))).toBe(false);
    expect(result.finalPath).toBeUndefined();
    expect(stderrLines.join('')).toContain('ingest:source-A');
  }, 120_000);

  it('hashes the music bed the reel music build reads (P6.09)', async () => {
    const bedBytes = 'fake music bed bytes for the run command fixture';
    writeWorkspaceFixture(editDir, {
      editYaml: [
        'version: 1',
        'kind: reel',
        'preset: demo/reel',
        'title: CLI fixture reel',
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
        'sound:',
        '  bed:',
        '    path: audio/music/bed.wav',
        'export:',
        '  - reel',
        '',
      ].join('\n'),
    });
    const bedPath = join(editDir, 'audio/music/bed.wav');
    writeTextFile(bedPath, bedBytes);
    let capturedInputs: Readonly<Record<string, { path: string; sha256: string }>> | undefined;
    const context = runContext((_plan, options) => {
      capturedInputs = options.inputAssets;
      const outcome: RunOutcome = { exitCode: 0, state: { nodes: {} }, assets: {}, findings: [] };
      return Promise.resolve(outcome);
    });
    const outcome = await runCommand({ path: editDir, until: 'music' }, context);
    expect(outcome.findings.filter((item) => item.severity === 'error')).toEqual([]);
    const bedAsset = capturedInputs?.[MUSIC_BED_ASSET_KEY];
    expect(bedAsset).toMatchObject({
      path: bedPath,
      sha256: createHash('sha256').update(bedBytes).digest('hex'),
    });
  });

  it('does not require the music bed for a slice before the sound tail (P6.09)', async () => {
    // The compile keeps the music build out of a slice that stops at
    // ingest, so a not-yet-placed bed must not fail the run before any
    // work starts.
    writeWorkspaceFixture(editDir, {
      editYaml: [
        'version: 1',
        'kind: reel',
        'preset: demo/reel',
        'title: CLI fixture reel',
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
        'sound:',
        '  bed:',
        '    path: audio/music/not-placed-yet.wav',
        'export:',
        '  - reel',
        '',
      ].join('\n'),
    });
    let executed = false;
    const context = runContext(() => {
      executed = true;
      const outcome: RunOutcome = { exitCode: 0, state: { nodes: {} }, assets: {}, findings: [] };
      return Promise.resolve(outcome);
    });
    const outcome = await runCommand({ path: editDir, until: 'ingest:source-A' }, context);
    expect(outcome.findings).toEqual([]);
    expect(executed).toBe(true);
  });

  it('estimates exact run time from an external segments file', async () => {
    writeWorkspaceFixture(editDir, {
      editYaml: [
        'version: 1',
        'kind: reel',
        'preset: demo/reel',
        'title: External segment estimate',
        'sources:',
        '  - id: A',
        '    path: footage/fixture.mov',
        'script: script.yaml',
        'segments: segments.yaml',
        'export:',
        '  - reel',
        '',
      ].join('\n'),
      extraFiles: {
        'segments.yaml':
          '- id: L01\n  source: A\n  in: 0.0\n  out: 2.0\n- id: L02\n  source: A\n  in: 2.0\n  out: 4.0\n',
      },
    });
    const stderrLines: string[] = [];
    const context = runContext(() => {
      const outcome: RunOutcome = { exitCode: 0, state: { nodes: {} }, assets: {}, findings: [] };
      return Promise.resolve(outcome);
    }, stderrLines);
    const outcome = await runCommand({ path: editDir, until: 'ingest:source-A' }, context);
    expect(outcome.findings).toEqual([]);
    const summary = asRecord(asRecord(outcome.result, 'run result').summary, 'summary');
    // External segments total 4 s: one node (2 s) plus 4 s at 0.5 s/s
    // (2 s) is exactly 4 s.
    expect(summary.estimatedSeconds).toBe(4);
    const summaryEvent = JSON.parse(
      stderrLines.find((line) => line.includes('plan-summary')) ?? '{}',
    ) as Record<string, unknown>;
    expect(summaryEvent.estimatedSeconds).toBe(4);
  });

  it('reports zero estimated time when every selected node is cached', async () => {
    const generated = stubVideoPath();
    const { copyFileSync } = await import('node:fs');
    copyFileSync(generated, join(workspaceDir, 'footage/fixture.mov'));
    const stderrLines: string[] = [];
    const context: CommandContext = {
      cwd: workspaceDir,
      env: {},
      repoRoot: new URL('../../../', import.meta.url).pathname,
      json: true,
      writeErr: (text: string): void => {
        stderrLines.push(text);
      },
    };
    const first = await runCommand({ path: editDir, until: 'ingest:source-A' }, context);
    expect(first.findings.filter((item) => item.severity === 'error')).toEqual([]);
    expect(asRecord(asRecord(first.result, 'run result').summary, 'summary').estimatedSeconds).toBe(
      6,
    );
    stderrLines.length = 0;
    const second = await runCommand({ path: editDir, until: 'ingest:source-A' }, context);
    expect(second.findings.filter((item) => item.severity === 'error')).toEqual([]);
    const secondSummary = asRecord(asRecord(second.result, 'run result').summary, 'summary');
    expect(secondSummary.nodesToRun).toEqual([]);
    expect(secondSummary.cached).toContain('ingest:source-A');
    expect(secondSummary.estimatedSeconds).toBe(0);
    const summaryEvent = JSON.parse(
      stderrLines.find((line) => line.includes('plan-summary')) ?? '{}',
    ) as Record<string, unknown>;
    expect(summaryEvent.estimatedSeconds).toBe(0);
  }, 120_000);

  it('publishes renders/final.mp4 only for an encode target', async () => {
    const videoPath = stubVideoPath();
    const context = runContext((plan) => {
      const outcome: RunOutcome = {
        exitCode: 0,
        state: { nodes: {} },
        assets: {
          'encode:video': {
            key: 'encode:video',
            type: 'video',
            path: videoPath,
            sha256: 'b'.repeat(64),
            bytes: statSync(videoPath).size,
            producedBy: {
              node: 'encode',
              kind: 'encode',
              kindVersion: '2',
              inputs: [],
            },
          },
        },
        findings: [],
      };
      // The fixture edit is a reel, whose finish kind is `encode`.
      expect(plan.nodes.map((node) => node.id)).toContain('encode');
      return Promise.resolve(outcome);
    });
    const outcome = await runCommand({ path: editDir, until: 'encode' }, context);
    // The reel plan to `encode` includes punch, and the base preset's
    // camera anchor is not centre: the run warns CR-W4309 (finding 7)
    // instead of silently centre-framing.
    expect(outcome.findings.map((item) => item.code)).toEqual(['CR-W4309']);
    // Round 4, finding 3: the warning is anchor-only, so its data
    // names the anchor and never implies layouts also warn. Round 5,
    // finding 3 pins the exact base-preset value (`head` in both base
    // presets), so a missing anchor fails here too.
    expect(outcome.findings[0]?.data?.anchor).toBe('head');
    expect(outcome.findings[0]?.data).not.toHaveProperty('layouts');
    // Finding 5: publication is the generation pointer, resolved
    // once by readers; the legacy path is not written any more.
    const finalPath = asRecord(outcome.result, 'run result').finalPath as string;
    expect(finalPath).toContain(join('renders', 'generations'));
    expect(pathExists(finalPath)).toBe(true);
    expect(pathExists(join(editDir, 'renders/final.mp4'))).toBe(false);
    const generation = await resolveFinalGeneration(editDir);
    expect(generation.finalPath).toBe(finalPath);
    expect(generation.generation).toBeTypeOf('string');
  }, 120_000);

  it('streams a throttled progress line in human mode', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const stderrLines: string[] = [];
      const context = runContext(
        (_plan, options) => {
          options.progress?.emit({ type: 'node-start', nodeId: 'ingest:source-A' });
          // Zero elapsed time must say unknown instead of a misleading ETA 0s.
          options.progress?.emit({
            type: 'node-progress',
            nodeId: 'ingest:source-A',
            framesDone: 10,
            framesTotal: 100,
          });
          vi.advanceTimersByTime(100);
          options.progress?.emit({
            type: 'node-progress',
            nodeId: 'ingest:source-A',
            framesDone: 20,
            framesTotal: 100,
          });
          options.progress?.emit({ type: 'node-end', nodeId: 'ingest:source-A' });
          const outcome: RunOutcome = {
            exitCode: 0,
            state: { nodes: {} },
            assets: {},
            findings: [],
          };
          return Promise.resolve(outcome);
        },
        stderrLines,
        false,
      );
      const outcome = await runCommand({ path: editDir, until: 'ingest:source-A' }, context);
      expect(outcome.findings).toEqual([]);
      const streamed = stderrLines.join('');
      expect(streamed).toContain('ingest:source-A running');
      expect(streamed).toContain('Plan summary:');
      expect(streamed).toContain('estimated time');
      expect(streamed).toContain('\ringest:source-A 10/100 frames, ETA unknown');
      expect(streamed).not.toContain('ETA 0s');
      expect(streamed).not.toContain('20/100');
      expect(streamed).toContain('\ringest:source-A done\n');
    } finally {
      vi.useRealTimers();
    }
  });

  it('estimates ETA from elapsed time on the updating progress line', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const stderrLines: string[] = [];
      const context = runContext(
        (_plan, options) => {
          options.progress?.emit({ type: 'node-start', nodeId: 'ingest:source-A' });
          vi.advanceTimersByTime(2_000);
          options.progress?.emit({
            type: 'node-progress',
            nodeId: 'ingest:source-A',
            framesDone: 10,
            framesTotal: 50,
          });
          const outcome: RunOutcome = {
            exitCode: 0,
            state: { nodes: {} },
            assets: {},
            findings: [],
          };
          return Promise.resolve(outcome);
        },
        stderrLines,
        false,
      );
      const outcome = await runCommand({ path: editDir, until: 'ingest:source-A' }, context);
      expect(outcome.findings).toEqual([]);
      expect(stderrLines.join('')).toContain('ingest:source-A 10/50 frames, ETA 8s');
    } finally {
      vi.useRealTimers();
    }
  });

  it('terminates an open progress line when a node fails without node-end', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const stderrLines: string[] = [];
      const context = runContext(
        (_plan, options) => {
          options.progress?.emit({ type: 'node-start', nodeId: 'ingest:source-A' });
          options.progress?.emit({
            type: 'node-progress',
            nodeId: 'ingest:source-A',
            framesDone: 5,
            framesTotal: 10,
          });
          return Promise.reject(
            new CutwrightError(
              finding('CR-E4304', {
                message: 'Node "ingest:source-A" failed.',
                hint: 'Fix the failed node and run again.',
              }),
            ),
          );
        },
        stderrLines,
        false,
      );
      const outcome = await runCommand({ path: editDir, until: 'ingest:source-A' }, context);
      expect(outcome.findings[0]?.code).toBe('CR-E4304');
      const streamed = stderrLines.join('');
      expect(streamed).toContain('ingest:source-A 5/10 frames');
      // The failed node emitted no node-end, so the command must close the
      // carriage-returned line before the outcome renders.
      expect(streamed.endsWith('\n')).toBe(true);
      const progressLine = streamed.split('\n').find((line) => line.includes('5/10 frames')) ?? '';
      expect(progressLine.replace(/^\r/, '')).toBe('ingest:source-A 5/10 frames, ETA unknown');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps concurrent node progress lines separate with --jobs greater than 1', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const stderrLines: string[] = [];
      const context = runContext(
        (_plan, options) => {
          options.progress?.emit({ type: 'node-start', nodeId: 'ingest:source-A' });
          options.progress?.emit({
            type: 'node-progress',
            nodeId: 'ingest:source-A',
            framesDone: 1,
            framesTotal: 10,
          });
          vi.advanceTimersByTime(1_000);
          options.progress?.emit({ type: 'node-start', nodeId: 'transcribe:source-A' });
          options.progress?.emit({
            type: 'node-progress',
            nodeId: 'transcribe:source-A',
            framesDone: 2,
            framesTotal: 20,
          });
          vi.advanceTimersByTime(1_000);
          options.progress?.emit({
            type: 'node-progress',
            nodeId: 'ingest:source-A',
            framesDone: 5,
            framesTotal: 10,
          });
          options.progress?.emit({
            type: 'node-progress',
            nodeId: 'transcribe:source-A',
            framesDone: 4,
            framesTotal: 20,
          });
          options.progress?.emit({ type: 'node-end', nodeId: 'ingest:source-A' });
          options.progress?.emit({ type: 'node-end', nodeId: 'transcribe:source-A' });
          const outcome: RunOutcome = {
            exitCode: 0,
            state: { nodes: {} },
            assets: {},
            findings: [],
          };
          return Promise.resolve(outcome);
        },
        stderrLines,
        false,
      );
      const outcome = await runCommand(
        { path: editDir, until: 'transcribe:source-A', jobs: 2 },
        context,
      );
      expect(outcome.findings).toEqual([]);
      const streamed = stderrLines.join('');
      const lines = streamed.split('\n').map((line) => line.replace(/^\r/, ''));
      const progressLines = lines.filter((line) => line.includes('frames,'));
      expect(progressLines).toHaveLength(4);
      for (const line of progressLines) {
        const nodeIds = ['ingest:source-A', 'transcribe:source-A'].filter((nodeId) =>
          line.includes(nodeId),
        );
        expect(nodeIds).toHaveLength(1);
        expect(line).not.toContain('running');
        expect(line).not.toContain('done');
      }
      expect(streamed).toContain('ingest:source-A 1/10 frames');
      expect(streamed).toContain('ingest:source-A 5/10 frames');
      expect(streamed).toContain('transcribe:source-A 2/20 frames');
      expect(streamed).toContain('transcribe:source-A 4/20 frames');
      expect(streamed).toContain('\ringest:source-A done\n');
      expect(streamed).toContain('\rtranscribe:source-A done\n');
    } finally {
      vi.useRealTimers();
    }
  });

  it('exits 3 with the exact next command at a human gate', async () => {
    const context = runContext(() => {
      const outcome: RunOutcome = {
        exitCode: 3,
        waitingNodeId: 'picks',
        state: { nodes: { picks: { status: 'waiting-human' } } },
        assets: {},
        findings: [],
      };
      return Promise.resolve(outcome);
    });
    const outcome = await runCommand({ path: editDir }, context);
    expect(outcome.exitCode).toBe(3);
    expect(outcome.findings[0]?.code).toBe('CR-I4307');
    expect(outcome.findings[0]?.data).toMatchObject({
      waitingNodeId: 'picks',
      nextCommand: `cutwright run ${editDir}`,
    });
    expect(outcome.humanLines?.join('\n')).toContain(`Next: cutwright run ${editDir}`);
  });

  it('maps a gate outcome to process exit 3 through the CLI', async () => {
    let stdout = '';
    const exitCode = await runCli(['run', '--json', editDir], {
      writeOut: (text: string): void => {
        stdout += text;
      },
      writeErr: (): void => undefined,
      cwd: workspaceDir,
      env: {},
      isTTY: false,
      repoRoot: new URL('../../../', import.meta.url).pathname,
      runExecutor: () => {
        const outcome: RunOutcome = {
          exitCode: 3,
          waitingNodeId: 'picks',
          state: { nodes: { picks: { status: 'waiting-human' } } },
          assets: {},
          findings: [],
        };
        return Promise.resolve(outcome);
      },
    });
    expect(exitCode).toBe(3);
    const envelope = parseEnvelopeJson(stdout);
    expect(envelope.command).toBe('run');
    expect(resultRecord(envelope)).toMatchObject({ waitingNodeId: 'picks' });
  });

  it('refuses before executing when a source file is missing', async () => {
    let executed = false;
    const context = runContext(() => {
      executed = true;
      throw new Error('executor must not run');
    });
    // Remove the footage the fixture wrote.
    const { rmSync } = await import('node:fs');
    rmSync(join(workspaceDir, 'footage/fixture.mov'));
    const outcome = await runCommand({ path: editDir }, context);
    expect(executed).toBe(false);
    expect(outcome.findings[0]?.code).toBe('CR-E8002');
  });

  it('validates --from ancestors against current inputs, materializes tampered outputs, replays findings, then refuses a stale ancestor (finding 3)', async () => {
    // The stub executor mimics the real one's persisted state: a
    // done transcribe record (the sole ancestor of align) whose
    // cache key is computed from the exact params, input hash,
    // tools and rate the CLI handed it, with real output bytes
    // under the run work folder and a blob in the content store.
    // A bare hand-saved `done` record (the old mocked resume test)
    // must NOT satisfy a slice any more.
    const workDir = join(editDir, '.cutwright/runs/run-current/work');
    await mkdir(workDir, { recursive: true });
    const videoBytes = Buffer.from('validated transcript bytes');
    const videoPath = join(workDir, 'transcribe-transcript.json');
    writeTextFile(videoPath, videoBytes.toString('utf8'));
    const hashOf = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
    const store = new ContentStore(join(editDir, '.cutwright/cache'));
    const videoBlob = await store.putBlobFromFile(videoPath);
    let stubCalls = 0;
    let lastInputAssets: Record<string, unknown> | undefined;
    let ancestorWarningRecorded = false;
    const context = runContext((plan, options) => {
      stubCalls += 1;
      lastInputAssets = options.inputAssets;
      if (!ancestorWarningRecorded) {
        ancestorWarningRecorded = true;
        const ingestNode = plan.nodes.find((node) => node.id === 'transcribe:source-A');
        const kindDefinition = options.registry.get('transcribe');
        if (ingestNode !== undefined && kindDefinition !== undefined) {
          const inputHashes = Object.keys(kindDefinition.inputs)
            .sort()
            .map((portName) => ({
              portName,
              sha256: options.inputAssets?.[ingestNode.inputs[portName] ?? '']?.sha256 ?? '',
            }));
          const nodes: RunOutcome['state']['nodes'] = {
            'transcribe:source-A': {
              status: 'done',
              cacheKey: cacheKey({
                kind: ingestNode.kind,
                kindVersion: kindDefinition.version,
                params: ingestNode.params,
                inputs: inputHashes,
                tools: options.tools ?? {},
                rate: options.rate,
              }),
              outputHashes: { transcript: videoBlob.sha256 },
              outputPaths: { transcript: videoPath },
              outputBytes: { transcript: videoBlob.bytes },
              findings: [
                finding('CR-W4308', {
                  message: 'Ancestor transcribe replayed warning.',
                  hint: 'This warning must replay on the resumed slice.',
                  data: { replay: 'ancestor' },
                }),
              ],
            },
          };
          return saveRunState(editDir, 'run-current', { nodes }).then(() => ({
            exitCode: 0 as const,
            state: { nodes },
            assets: {},
            findings: [],
          }));
        }
      }
      const outcome: RunOutcome = {
        exitCode: 0,
        state: { nodes: {} },
        assets: {},
        findings: [],
      };
      return Promise.resolve(outcome);
    });

    const first = await runCommand({ path: editDir, until: 'transcribe:source-A' }, context);
    expect(first.findings).toEqual([]);
    expect(stubCalls).toBe(1);

    // Tamper with the recorded output: the validated resume must
    // rematerialize it from the content-store blob and supply the
    // ancestor asset with its recorded hash.
    writeTextFile(videoPath, 'tampered bytes');
    const resumed = await runCommand(
      { path: editDir, from: 'align:source-A', until: 'align:source-A' },
      context,
    );
    expect(stubCalls).toBe(2);
    expect(readFileSync(videoPath, 'utf8')).toBe(videoBytes.toString('utf8'));
    const suppliedIngest = lastInputAssets?.['transcribe:source-A:transcript'] as
      { sha256?: string } | undefined;
    expect(suppliedIngest?.sha256).toBe(hashOf(videoBytes));
    // The ancestor's recorded findings replay into the slice outcome.
    expect(resumed.findings.map((item) => item.code)).toContain('CR-W4308');

    // Changing the ancestor's input (the source footage, which is
    // also transcribe's audio input) recomputes a different
    // transcribe cache key: the slice refuses CR-E4204 before the
    // executor runs again.
    writeTextFile(join(workspaceDir, 'footage/fixture.mov'), 'changed ancestor input bytes');
    const stale = await runCommand(
      { path: editDir, from: 'align:source-A', until: 'align:source-A' },
      context,
    );
    expect(stubCalls).toBe(2);
    expect(stale.findings[0]?.code).toBe('CR-E4204');
    expect(stale.findings[0]?.data).toMatchObject({ node: 'transcribe:source-A' });
  }, 180_000);

  it('runs two consecutive real executor ingests, then refuses a --from slice after the ancestor input changes (finding 3)', async () => {
    // No injected executor: the real executePlan ingests a tiny real
    // video twice (second time resumed through --from), proving the
    // CLI validation accepts the executor's own recorded keys.
    const generated = stubVideoPath();
    const { copyFileSync } = await import('node:fs');
    copyFileSync(generated, join(workspaceDir, 'footage/fixture.mov'));
    const realContext: CommandContext = {
      cwd: workspaceDir,
      env: {},
      repoRoot: new URL('../../../', import.meta.url).pathname,
      json: true,
      writeErr: (): void => undefined,
    };
    const first = await runCommand({ path: editDir, until: 'ingest:source-A' }, realContext);
    // Ingest probes report info findings for the synthetic source
    // (unknown colour/Apple-Log metadata); neither run may error.
    expect(first.findings.filter((item) => item.severity === 'error')).toEqual([]);
    const second = await runCommand(
      { path: editDir, from: 'ingest:source-A', until: 'ingest:source-A' },
      realContext,
    );
    expect(second.findings.filter((item) => item.severity === 'error')).toEqual([]);
    expect(asRecord(second.result, 'run result').state).toMatchObject({
      'ingest:source-A': 'done',
    });

    // Change the ancestor input, then resume from a descendant:
    // the slice refuses CR-E4204 before align (or anything else)
    // runs, and no align record is ever persisted.
    writeTextFile(join(workspaceDir, 'footage/fixture.mov'), 'changed ancestor input');
    const refused = await runCommand(
      { path: editDir, from: 'align:source-A', until: 'align:source-A' },
      realContext,
    );
    expect(refused.findings.map((item) => item.code)).toContain('CR-E4204');
    expect(refused.findings[0]?.data).toMatchObject({ fromNode: 'align:source-A' });
    const persisted = JSON.parse(
      readFileSync(join(editDir, '.cutwright/runs/run-current/state.json'), 'utf8'),
    ) as { nodes: Record<string, { status: string }> };
    expect(persisted.nodes['transcribe:source-A']).toBeUndefined();
    // Record preservation: the slice runs above never erased the
    // ancestor's done record.
    expect(persisted.nodes['ingest:source-A']?.status).toBe('done');
  }, 180_000);

  it('refuses a --from whose ancestors no previous run finished', async () => {
    const context = runContext(() => {
      throw new Error('executor must not run');
    });
    const outcome = await runCommand({ path: editDir, from: 'transcribe:source-A' }, context);
    expect(outcome.findings[0]?.code).toBe('CR-E4204');
  });

  it('refuses an unknown --until node and a zero job count', async () => {
    const context = runContext(() => {
      throw new Error('executor must not run');
    });
    const unknownUntil = await runCommand({ path: editDir, until: 'nope' }, context);
    expect(unknownUntil.findings[0]?.code).toBe('CR-E4204');
    const zeroJobs = await runCommand({ path: editDir, jobs: 0 }, context);
    expect(zeroJobs.findings[0]?.code).toBe('CR-E4305');
    // Task P8.08 (audit #5b M4): an unknown profile refuses as usage.
    const bogusProfile = await runCommand({ path: editDir, profile: 'fast' }, context);
    expect(bogusProfile.findings[0]?.code).toBe('CR-E8001');
  });

  it('refuses a missing path, a non-edit file and a folder without edit.yaml', async () => {
    const context = runContext(() => {
      throw new Error('executor must not run');
    });
    const missing = await runCommand({ path: join(workspaceDir, 'nope') }, context);
    expect(missing.findings[0]?.code).toBe('CR-E8002');
    writeTextFile(join(workspaceDir, 'notes.txt'), 'not an edit');
    const notEdit = await runCommand({ path: join(workspaceDir, 'notes.txt') }, context);
    expect(notEdit.findings[0]?.code).toBe('CR-E1104');
    const emptyDir = makeTempDir('cutwright-run-empty-');
    try {
      const noEdit = await runCommand({ path: emptyDir }, context);
      expect(noEdit.findings[0]?.code).toBe('CR-E8002');
    } finally {
      removeTempDir(emptyDir);
    }
  });

  it('reports the executor failure with the plan summary kept', async () => {
    const stderrLines: string[] = [];
    const context = runContext(
      () =>
        Promise.reject(
          new CutwrightError(finding('CR-E4304', { message: 'Node "ingest:source-A" failed.' })),
        ),
      stderrLines,
    );
    const outcome = await runCommand({ path: editDir, until: 'ingest:source-A' }, context);
    expect(outcome.findings[0]?.code).toBe('CR-E4304');
    // Finding 14: the summary was already emitted to stderr before
    // execution, so it survives the failure there.
    expect(stderrLines.join('')).toContain('plan-summary');
    expect(outcome.humanLines?.join('\n')).not.toContain('Plan summary');
  });

  it('reports cached nodes on a second run and honours --force, --no-cache and source changes', async () => {
    // Fix rounds, findings 5 and 7: the stub mimics the real
    // executor's persisted state (cache keys computed from params,
    // input hashes and tools), so the summary explanation must find
    // the first run's nodes cached on the second.
    const outputHashFor = (nodeId: string, portName: string): string =>
      createHash('sha256').update(`${nodeId}:${portName}`).digest('hex');
    let lastCutPlanSourceHashes: unknown;
    const context = runContext((plan, options) => {
      for (const node of plan.nodes) {
        if (node.id === 'cut-plan') {
          lastCutPlanSourceHashes = (node.params as { sourceHashes?: unknown }).sourceHashes;
        }
      }
      const nodes: Record<
        string,
        {
          status: 'done';
          cacheKey: string;
          outputHashes: Record<string, string>;
          outputPaths: Record<string, string>;
          outputBytes: Record<string, number>;
        }
      > = {};
      for (const node of plan.nodes) {
        const kindDefinition = options.registry.get(node.kind);
        if (kindDefinition === undefined) {
          throw new Error(`stub executor: no kind ${node.kind}`);
        }
        const inputHashes = Object.keys(kindDefinition.inputs)
          .sort()
          .map((portName) => {
            const assetKey = node.inputs[portName] ?? '';
            const externalHash = options.inputAssets?.[assetKey]?.sha256;
            if (externalHash !== undefined && externalHash !== '') {
              return { portName, sha256: externalHash };
            }
            const separatorIndex = assetKey.lastIndexOf(':');
            return {
              portName,
              sha256: outputHashFor(
                assetKey.slice(0, separatorIndex),
                assetKey.slice(separatorIndex + 1),
              ),
            };
          });
        const outputHashes: Record<string, string> = {};
        const outputPaths: Record<string, string> = {};
        const outputBytes: Record<string, number> = {};
        for (const portName of Object.keys(kindDefinition.outputs)) {
          outputHashes[portName] = outputHashFor(node.id, portName);
          outputPaths[portName] = join(workspaceDir, 'footage/fixture.mov');
          outputBytes[portName] = 1;
        }
        nodes[node.id] = {
          status: 'done',
          cacheKey: cacheKey({
            kind: node.kind,
            kindVersion: kindDefinition.version,
            params: node.params,
            inputs: inputHashes,
            tools: options.tools ?? {},
          }),
          outputHashes,
          outputPaths,
          outputBytes,
        };
      }
      return saveRunState(editDir, 'run-current', { nodes }).then(() => ({
        exitCode: 0 as const,
        state: { nodes },
        assets: {},
        findings: [],
      }));
    });
    const summaryOf = async (args: Parameters<typeof runCommand>[0]) => {
      const outcome = await runCommand(args, context);
      expect(outcome.findings).toEqual([]);
      return asRecord(asRecord(outcome.result, 'run result').summary, 'summary');
    };

    // Ingest is the deterministic root of the fixture plan (the
    // transcribe kind is declared non-deterministic, so nothing
    // downstream of it can ever report cached).
    const first = await summaryOf({ path: editDir, until: 'ingest:source-A' });
    expect(first.cached).toEqual([]);

    const second = await summaryOf({ path: editDir, until: 'ingest:source-A' });
    expect(second.cached).toContain('ingest:source-A');

    const forced = await summaryOf({
      path: editDir,
      until: 'ingest:source-A',
      force: 'ingest:source-A',
    });
    expect(forced.cached).not.toContain('ingest:source-A');
    expect(forced.nodesToRun).toContain('ingest:source-A');

    const uncached = await summaryOf({ path: editDir, until: 'ingest:source-A', noCache: true });
    expect(uncached.cached).toEqual([]);

    // Finding 7 at run wiring: cut-plan params carry the per-source
    // content hashes, so changing source bytes at the same path
    // changes its cache key even though it declares only the first
    // source's video input.
    await summaryOf({ path: editDir, until: 'cut-plan' });
    const hashesBefore = lastCutPlanSourceHashes;
    expect(hashesBefore).toBeTypeOf('object');
    expect((hashesBefore as Record<string, unknown>).A).toMatch(/^[0-9a-f]{64}$/);

    writeTextFile(join(workspaceDir, 'footage/fixture.mov'), 'changed footage bytes');
    const afterSourceChange = await summaryOf({ path: editDir, until: 'ingest:source-A' });
    expect(afterSourceChange.cached).not.toContain('ingest:source-A');
    await summaryOf({ path: editDir, until: 'cut-plan' });
    expect(lastCutPlanSourceHashes).not.toEqual(hashesBefore);
  });

  it('runs the YouTube finish by default and publishes the chaptered video', async () => {
    writeWorkspaceFixture(editDir, {
      editYaml: [
        'version: 1',
        'kind: youtube',
        'preset: demo/youtube',
        'title: Short YouTube edit',
        'sources: [{ id: A, path: footage/fixture.mov }]',
        'segments: [{ id: L01, source: A, in: 0, out: 2 }]',
        'chapters: [{ title: Intro, at: 0 }, { title: Second, at: 1 }]',
      ].join('\n'),
      extraFiles: {
        'presets/demo/youtube.yaml': [
          'version: 1',
          'extends: base/youtube',
          'creator: { id: demo }',
          'format: { width: 320, height: 180 }',
          'youtube: { thumbnail_width: 160, thumbnail_height: 90, thumbnail_at_s: 1 }',
        ].join('\n'),
      },
    });
    const masteredVideo = join(editDir, 'mastered.mp4');
    const generated = spawnSync(
      'ffmpeg',
      [
        '-nostdin',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=320x180:rate=30:duration=2',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=1000:duration=2:sample_rate=48000',
        '-af',
        'volume=2.3',
        '-c:v',
        'libx264',
        '-c:a',
        'aac',
        '-ac',
        '2',
        masteredVideo,
      ],
      { encoding: 'utf8', timeout: 30_000 },
    );
    expect(generated.status, generated.stderr).toBe(0);
    const finishIds = ['encode-final', 'chapters', 'thumbnail', 'export-qa'];
    const context = runContext((plan, options) => {
      expect(plan.targets).toEqual(['export-qa']);
      const nodes = plan.nodes.filter((node) => finishIds.includes(node.id));
      expect(nodes.map((node) => node.id)).toEqual(finishIds);
      const video: RunOutcome['assets'][string] = {
        key: 'audio-chain:video',
        type: 'video',
        path: masteredVideo,
        sha256: createHash('sha256').update(readFileSync(masteredVideo)).digest('hex'),
        bytes: statSync(masteredVideo).size,
        producedBy: { node: 'audio-chain', kind: 'audio-chain', kindVersion: '1', inputs: [] },
      };
      // Supply deterministic upstream assets while running the real finish
      // nodes through the same executor and registry used by the command.
      const captions = {
        ...video,
        key: 'captions:captionsAss',
        type: 'captions' as const,
        producedBy: { node: 'captions', kind: 'captions', kindVersion: '1', inputs: [] },
      };
      return executePlan(
        {
          ...plan,
          nodes,
          edges: plan.edges.filter(
            ([from, to]) => finishIds.includes(from) && finishIds.includes(to),
          ),
        },
        { ...options, inputAssets: { [video.key]: video, [captions.key]: captions } },
      );
    });

    const outcome = await runCommand({ path: editDir }, context);
    expect(outcome.findings.filter((item) => item.severity === 'error')).toEqual([]);
    const result = asRecord(outcome.result, 'YouTube run result');
    expect(result.state).toMatchObject({
      'encode-final': 'done',
      chapters: 'done',
      thumbnail: 'done',
      'export-qa': 'done',
    });
    const generation = await resolveFinalGeneration(editDir);
    expect(result.finalPath).toBe(generation.finalPath);
    const probe = spawnSync(
      'ffprobe',
      ['-v', 'error', '-show_chapters', '-of', 'json', generation.finalPath],
      { encoding: 'utf8', timeout: 30_000 },
    );
    expect(probe.status, probe.stderr).toBe(0);
    expect(JSON.parse(probe.stdout)).toMatchObject({
      chapters: [
        { start_time: '0.000000', tags: { title: 'Intro' } },
        { start_time: '1.000000', tags: { title: 'Second' } },
      ],
    });
    const assets = result.assets as { type: string; path: string }[];
    const thumbnail = assets.find((asset) => asset.type === 'image');
    expect(pathExists(thumbnail?.path ?? '')).toBe(true);
    const report = assets.find((asset) => asset.type === 'report');
    expect(JSON.parse(readFileSync(report?.path ?? '', 'utf8'))).toMatchObject({ ok: true });
  }, 120_000);

  it('publishes the encode-final asset and measured timeline for the default story target (findings 2 and 5)', async () => {
    // The default story target is export-qa, which sits behind
    // encode-final in the plan: a successful default run must still
    // publish renders/final.mp4, and the measured timeline lands
    // beside it in the same publish.
    const storyDir = makeTempDir('cutwright-run-story-');
    try {
      writeStoryFixture(storyDir);
      const video = stubVideoAsset(storyDir, 'encode-final', 'encode-final');
      const timelinePath = join(storyDir, 'stub-timeline.json');
      writeTextFile(timelinePath, 'measured timeline v1\n');
      const context = runContext((plan) => {
        expect(plan.nodes.map((node) => node.id)).toContain('export-qa');
        expect(plan.nodes.map((node) => node.id)).toContain('encode-final');
        const outcome: RunOutcome = {
          exitCode: 0,
          state: { nodes: {} },
          assets: {
            [video.key]: video.asset,
            'cut-plan:timeline': {
              key: 'cut-plan:timeline',
              type: 'timeline',
              path: timelinePath,
              sha256: 'd'.repeat(64),
              bytes: 21,
              producedBy: { node: 'cut-plan', kind: 'cut-plan', kindVersion: '1', inputs: [] },
            },
          },
          findings: [],
        };
        return Promise.resolve(outcome);
      });
      // runContext points cwd at the suite workspace; the story
      // folder carries its own workspace file, located from the path.
      const outcome = await runCommand({ path: storyDir }, context);
      const codes = outcome.findings.map((item) => item.code);
      // Every story kind before export-qa is real now, so no
      // CR-W4308 pass-through warning remains; the base camera still
      // warns CR-W4309 (finding 7) and neither is an error, so the
      // final still publishes.
      expect(codes).not.toContain('CR-W4308');
      expect(codes).toContain('CR-W4309');
      expect(outcome.findings.every((item) => item.severity !== 'error')).toBe(true);
      // Finding 5: one generation pointer pairs the final video with
      // this run's measured timeline; legacy paths stay unwritten.
      const generation = await resolveFinalGeneration(storyDir);
      expect(pathExists(generation.finalPath)).toBe(true);
      expect(generation.timelinePath).toBeDefined();
      expect(readFileSync(generation.timelinePath ?? '', 'utf8')).toBe('measured timeline v1\n');
      expect(pathExists(join(storyDir, 'renders/final.mp4'))).toBe(false);
      expect(pathExists(join(storyDir, 'edit/timeline.json'))).toBe(false);
    } finally {
      removeTempDir(storyDir);
    }
  }, 120_000);

  it('publishes nothing when the story outcome carries errors, and a later partial run leaves the published timeline byte-identical (findings 1 and 5)', async () => {
    const storyDir = makeTempDir('cutwright-run-story-errors-');
    try {
      writeStoryFixture(storyDir);
      const video = stubVideoAsset(storyDir, 'encode-final', 'encode-final');
      const timelinePath = join(storyDir, 'stub-timeline.json');
      writeTextFile(timelinePath, 'measured timeline v1\n');
      const timelineAsset = {
        key: 'cut-plan:timeline',
        type: 'timeline' as const,
        path: timelinePath,
        sha256: 'd'.repeat(64),
        bytes: 21,
        producedBy: { node: 'cut-plan', kind: 'cut-plan', kindVersion: '1', inputs: [] },
      };
      // First: a failed QA outcome (error finding) publishes no final
      // and no timeline, even though the encode asset exists.
      const failingContext = runContext(() => {
        const outcome: RunOutcome = {
          exitCode: 0,
          state: { nodes: {} },
          assets: { [video.key]: video.asset, 'cut-plan:timeline': timelineAsset },
          findings: [
            finding('CR-E3003', {
              message: 'Export QA check failed.',
              data: { check: 'loudness' },
            }),
          ],
        };
        return Promise.resolve(outcome);
      });
      const failed = await runCommand({ path: storyDir }, failingContext);
      expect(failed.findings.map((item) => item.code)).toContain('CR-E3003');
      expect(pathExists(join(storyDir, 'renders/current.json'))).toBe(false);
      expect(pathExists(join(storyDir, 'renders/final.mp4'))).toBe(false);
      expect(pathExists(join(storyDir, 'edit/timeline.json'))).toBe(false);

      // Then a clean full run publishes timeline v1 as a generation.
      const cleanContext = runContext(() => {
        const outcome: RunOutcome = {
          exitCode: 0,
          state: { nodes: {} },
          assets: { [video.key]: video.asset, 'cut-plan:timeline': timelineAsset },
          findings: [],
        };
        return Promise.resolve(outcome);
      });
      await runCommand({ path: storyDir }, cleanContext);
      const goodGeneration = await resolveFinalGeneration(storyDir);
      expect(readFileSync(goodGeneration.timelinePath ?? '', 'utf8')).toBe(
        'measured timeline v1\n',
      );

      // Finally a partial `--until ingest` run whose outcome happens
      // to carry a newer cut-plan timeline asset: it must not replace
      // the published generation that describes the current final.
      writeTextFile(timelinePath, 'measured timeline v2 CHANGED\n');
      const partialContext = runContext(() => {
        const outcome: RunOutcome = {
          exitCode: 0,
          state: { nodes: {} },
          assets: { 'cut-plan:timeline': timelineAsset },
          findings: [],
        };
        return Promise.resolve(outcome);
      });
      await runCommand({ path: storyDir, until: 'ingest:source-A' }, partialContext);
      const afterPartial = await resolveFinalGeneration(storyDir);
      expect(afterPartial.generation).toBe(goodGeneration.generation);
      expect(readFileSync(afterPartial.timelinePath ?? '', 'utf8')).toBe('measured timeline v1\n');
    } finally {
      removeTempDir(storyDir);
    }
  }, 120_000);

  it('executes a story pass-through kind as an unchanged copy (finding 3)', async () => {
    // Execution pin, not just registry shape: a still-planned review
    // tail kind (contact-sheet) copies its single-port input unchanged.
    const registry = buildRunRegistry('story');
    const kind = registry.get('contact-sheet');
    expect(kind).toBeDefined();
    if (kind === undefined) {
      throw new Error('story registry must carry contact-sheet');
    }
    const dir = makeTempDir('cutwright-run-passthrough-');
    try {
      const inputPath = join(dir, 'sheet.png');
      writeTextFile(inputPath, 'sheet bytes');
      await mkdir(join(dir, 'tmp'), { recursive: true });
      const silent = (): void => undefined;
      const lock = (): Promise<{ path: string; release: () => Promise<void> }> =>
        Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
      const lockApi = { acquireHeavy: lock, acquireGpu: lock, acquireRunLock: lock };
      const result = await kind.execute({
        params: {},
        inputs: {
          image: {
            key: 'image-in',
            type: 'image',
            path: inputPath,
            sha256: 'a'.repeat(64),
            bytes: 11,
            producedBy: { node: 'test', kind: 'test', kindVersion: '1', inputs: [] },
          },
        },
        tmpDir: join(dir, 'tmp'),
        outDir: dir,
        rate: { num: 30, den: 1 },
        log: { debug: silent, info: silent, warn: silent, error: silent },
        signal: new AbortController().signal,
        findings: { add: silent },
        locks: lockApi,
      });
      const output = Object.values(result)[0];
      expect(output).toBeDefined();
      if (output === undefined) {
        throw new Error('pass-through must produce one output');
      }
      expect(readFileSync(output.path, 'utf8')).toBe('sheet bytes');
    } finally {
      removeTempDir(dir);
    }
  });

  it('refuses a story edit that requests a pass-through kind processing (finding 3)', async () => {
    // A music bed in the edit requests the music kind, which is only
    // a pass-through: the run refuses CR-E4401 before executing
    // anything instead of delivering a story with no music bed.
    const storyDir = makeTempDir('cutwright-run-story-bed-');
    try {
      writeStoryFixture(storyDir, { withMusicBed: true });
      let executed = false;
      const context = runContext(() => {
        executed = true;
        throw new Error('executor must not run');
      });
      const outcome = await runCommand({ path: storyDir }, context);
      expect(executed).toBe(false);
      const refusal = outcome.findings.filter((item) => item.code === 'CR-E4401');
      expect(refusal).toHaveLength(1);
      expect(refusal[0]?.data).toMatchObject({ kind: 'music' });
    } finally {
      removeTempDir(storyDir);
    }
  }, 120_000);

  // Task P6.09 fix round, finding 1: every implemented reel kind is
  // real in the run registry now, so requesting its processing no
  // longer refuses CR-E4401 before execution; only the absent music
  // story path keeps the early refusal (pinned above).
  const requestedProcessingCases: readonly {
    label: string;
    options: Parameters<typeof writeStoryFixture>[1];
    expectedKinds: readonly string[];
  }[] = [
    {
      label: 'explicit cues in the edit refuse for the cues kind',
      options: {
        editExtraLines: [
          'cues:',
          '  - block: series/counter',
          '    at: {segment: L01}',
          '    layer: front',
          '    vars: {from: 1, to: 2}',
        ],
      },
      expectedKinds: ['cues'],
    },
    {
      // Preset sections are complete when present (each nested key is
      // required at load), so each case restates the base story section
      // with the one requested key set beyond the base.
      label: 'a creator voice-clean engine refuses for voice-clean',
      options: {
        presetExtraLines: [
          'sound:',
          '  voice:',
          '    clean: deepfilternet',
          '  bed:',
          '    under_voice_lu: 13',
          '    highpass_hz: 40',
          '  master:',
          '    lufs: -14',
          '    true_peak: -1.5',
          '    limiter: 0.89',
        ],
      },
      expectedKinds: ['voice-clean'],
    },
    {
      label: 'a creator grade LUT refuses for grade',
      options: {
        presetExtraLines: [
          'grade:',
          '  input: auto',
          '  lut: looks/warm.cube',
          '  look: null',
          '  skin_check: true',
        ],
      },
      expectedKinds: ['grade'],
    },
    {
      // Edit overrides merge partially, so drift can be requested
      // without restating layouts or the anchor in a creator preset
      // section (restating the base `head` anchor beyond base would
      // refuse at compile first, and restating layouts would trip
      // the beyond-base layouts refusal).
      label: 'creator camera drift refuses for camera',
      options: {
        editExtraLines: ['overrides:', '  camera:', '    drift:', '      rate: 0.01'],
      },
      expectedKinds: ['camera'],
    },
    {
      label: 'a matte-enabled story preset refuses for matte',
      options: {
        presetExtraLines: [
          'matte:',
          '  enabled: true',
          '  engine: mattehq',
          '  device: auto',
          '  erode_px: 2',
          '  feather_px: 1.5',
        ],
      },
      expectedKinds: ['matte'],
    },
    {
      label: 'anchored sound effects in the edit refuse for sfx',
      options: {
        editExtraLines: [
          'sound:',
          '  sfx:',
          '    - at: {segment: L01}',
          '      sound: click-soft',
          '      gain_db: -18',
        ],
      },
      expectedKinds: ['sfx'],
    },
    {
      label: 'a creator hyperframes caption engine refuses for the compose kinds',
      options: {
        presetExtraLines: [
          'captions:',
          '  engine: hyperframes',
          '  style: band',
          '  font: Vazirmatn',
          '  weight: 800',
          '  words: [3, 5]',
          '  position:',
          '    marginV: 165',
          '  highlights:',
          "    bad: '#ff7a7a'",
          "    safe: '#71e39b'",
          "    blue: '#7ec8ff'",
          "    brand: '#ffd166'",
        ],
      },
      // Composite is a real kind since P6.09, so only the still-passed-
      // through compose layers refuse.
      expectedKinds: ['compose-layers', 'render-layer'],
    },
    {
      // Audit #1, major 1: naming an enhancement engine plans the
      // voice-enhance node, which a story only passes through, so
      // the run used to ship an unenhanced story with a warning.
      label: 'a creator voice-enhance engine refuses for voice-enhance',
      options: {
        presetExtraLines: ['nodes:', '  voice-enhance:', '    engine: mossformer2'],
      },
      expectedKinds: ['voice-enhance'],
    },
    {
      label: 'an edit override naming the voice-enhance engine refuses for voice-enhance',
      options: {
        editExtraLines: [
          'overrides:',
          '  nodes:',
          '    voice-enhance:',
          '      engine: mossformer2',
        ],
      },
      expectedKinds: ['voice-enhance'],
    },
  ];
  for (const requestedCase of requestedProcessingCases) {
    it(`runs requested real kind processing: ${requestedCase.label} (P6.09 fix round)`, async () => {
      const storyDir = makeTempDir('cutwright-run-story-requested-');
      try {
        writeStoryFixture(storyDir, requestedCase.options);
        let executed = false;
        const context = runContext(() => {
          executed = true;
          const outcome: RunOutcome = {
            exitCode: 0,
            state: { nodes: {} },
            assets: {},
            findings: [],
          };
          return Promise.resolve(outcome);
        });
        const outcome = await runCommand({ path: storyDir }, context);
        expect(executed).toBe(true);
        const refusedKinds = outcome.findings
          .filter((item) => item.code === 'CR-E4401')
          .map((item) => item.data?.kind);
        expect(refusedKinds).toEqual([]);
        for (const kindName of requestedCase.expectedKinds) {
          expect(buildRunRegistry('story').get(kindName)?.version).not.toBe('0');
        }
      } finally {
        removeTempDir(storyDir);
      }
    }, 120_000);
  }

  it('plans and runs the real finish node when the preset sets look.finish (audit #2 M2)', async () => {
    // A look.finish block used to fail the completeness check or be
    // dropped; now it plans the finish node after the grade, the run
    // registry carries the real finish kind (not a placeholder or a
    // pass-through), and no pass-through warning or refusal names it.
    const storyDir = makeTempDir('cutwright-run-story-finish-');
    try {
      writeStoryFixture(storyDir, {
        presetExtraLines: [
          'look:',
          '  finish:',
          '    grain_strength: 0.2',
          '    vignette_strength: 0.3',
        ],
      });
      let finishParams: unknown;
      let plannedIds: string[] = [];
      const context = runContext((plan) => {
        plannedIds = plan.nodes.map((node) => node.id);
        finishParams = plan.nodes.find((node) => node.id === 'finish')?.params;
        const outcome: RunOutcome = { exitCode: 0, state: { nodes: {} }, assets: {}, findings: [] };
        return Promise.resolve(outcome);
      });
      const outcome = await runCommand({ path: storyDir }, context);
      expect(plannedIds.indexOf('finish')).toBe(plannedIds.indexOf('grade') + 1);
      expect(finishParams).toEqual({ grainStrength: 0.2, vignetteStrength: 0.3 });
      const finishFindings = outcome.findings.filter((item) => item.data?.kind === 'finish');
      expect(finishFindings).toEqual([]);
      expect(buildRunRegistry('story').get('finish')).toBe(finishNode);
      expect(buildRunRegistry('reel').get('finish')).toBe(finishNode);
    } finally {
      removeTempDir(storyDir);
    }
  }, 120_000);

  it('does not warn CR-W4309 for a centre camera anchor with the base empty layouts (round 3, finding 6)', async () => {
    // Both base presets always ship empty F/S layouts, so warning on
    // layouts alone fired on every ordinary run. Only a non-centre
    // anchor warns now.
    const storyDir = makeTempDir('cutwright-run-story-centre-');
    try {
      // A partial edit override sets only the anchor beyond base, so
      // the base layouts keep their base origin and compile passes.
      writeStoryFixture(storyDir, {
        editExtraLines: ['overrides:', '  camera:', '    anchor: centre'],
      });
      const context = runContext(() => {
        const outcome: RunOutcome = { exitCode: 0, state: { nodes: {} }, assets: {}, findings: [] };
        return Promise.resolve(outcome);
      });
      const outcome = await runCommand({ path: storyDir }, context);
      const codes = outcome.findings.map((item) => item.code);
      expect(codes).not.toContain('CR-W4309');
      expect(codes).not.toContain('CR-W4308');
    } finally {
      removeTempDir(storyDir);
    }
  }, 120_000);

  it('preserves the existing good generation when a replacement publish fails staging (finding 5)', async () => {
    const storyDir = makeTempDir('cutwright-run-story-gen-fail-');
    try {
      writeStoryFixture(storyDir);
      const video = stubVideoAsset(storyDir, 'encode-final', 'encode-final');
      const timelinePath = join(storyDir, 'stub-timeline.json');
      writeTextFile(timelinePath, 'measured timeline v1\n');
      const timelineAsset = {
        key: 'cut-plan:timeline',
        type: 'timeline' as const,
        path: timelinePath,
        sha256: 'd'.repeat(64),
        bytes: 21,
        producedBy: { node: 'cut-plan', kind: 'cut-plan', kindVersion: '1', inputs: [] },
      };
      const goodContext = runContext(() => {
        const outcome: RunOutcome = {
          exitCode: 0,
          state: { nodes: {} },
          assets: { [video.key]: video.asset, 'cut-plan:timeline': timelineAsset },
          findings: [],
        };
        return Promise.resolve(outcome);
      });
      await runCommand({ path: storyDir }, goodContext);
      const goodGeneration = await resolveFinalGeneration(storyDir);
      const goodFinalBytes = readFileSync(goodGeneration.finalPath);

      // The replacement run's timeline asset points at a missing
      // file, so staging fails before the pointer flip.
      const brokenTimelineAsset = {
        ...timelineAsset,
        path: join(storyDir, 'no-such-timeline.json'),
      };
      const failingContext = runContext(() => {
        const outcome: RunOutcome = {
          exitCode: 0,
          state: { nodes: {} },
          assets: { [video.key]: video.asset, 'cut-plan:timeline': brokenTimelineAsset },
          findings: [],
        };
        return Promise.resolve(outcome);
      });
      const outcome = await runCommand({ path: storyDir }, failingContext);
      expect(outcome.findings.map((item) => item.code)).toContain('CR-E8004');
      expect(asRecord(outcome.result, 'run result').finalPath).toBeUndefined();
      const afterFailure = await resolveFinalGeneration(storyDir);
      expect(afterFailure.generation).toBe(goodGeneration.generation);
      expect(afterFailure.finalPath).toBe(goodGeneration.finalPath);
      expect(readFileSync(afterFailure.finalPath)).toEqual(goodFinalBytes);
      expect(readFileSync(afterFailure.timelinePath ?? '', 'utf8')).toBe('measured timeline v1\n');
    } finally {
      removeTempDir(storyDir);
    }
  }, 120_000);

  it('leaves no pointer when the first publish fails staging (finding 5)', async () => {
    const storyDir = makeTempDir('cutwright-run-story-gen-first-fail-');
    try {
      writeStoryFixture(storyDir);
      const video = stubVideoAsset(storyDir, 'encode-final', 'encode-final');
      const context = runContext(() => {
        const outcome: RunOutcome = {
          exitCode: 0,
          state: { nodes: {} },
          assets: {
            [video.key]: video.asset,
            'cut-plan:timeline': {
              key: 'cut-plan:timeline',
              type: 'timeline',
              path: join(storyDir, 'no-such-timeline.json'),
              sha256: 'd'.repeat(64),
              bytes: 21,
              producedBy: { node: 'cut-plan', kind: 'cut-plan', kindVersion: '1', inputs: [] },
            },
          },
          findings: [],
        };
        return Promise.resolve(outcome);
      });
      const outcome = await runCommand({ path: storyDir }, context);
      expect(outcome.findings.map((item) => item.code)).toContain('CR-E8004');
      expect(pathExists(join(storyDir, 'renders/current.json'))).toBe(false);
      const generation = await resolveFinalGeneration(storyDir);
      expect(pathExists(generation.finalPath)).toBe(false);
    } finally {
      removeTempDir(storyDir);
    }
  }, 120_000);

  it('refuses a concurrent run on the same edit while the first holds the edit lock (finding 5)', async () => {
    let enteredResolve: (() => void) | undefined;
    const entered = new Promise<void>((resolvePromise) => {
      enteredResolve = resolvePromise;
    });
    let releaseResolve: (() => void) | undefined;
    const releaseGate = new Promise<void>((resolvePromise) => {
      releaseResolve = resolvePromise;
    });
    let executorCalls = 0;
    const context = runContext(async () => {
      executorCalls += 1;
      enteredResolve?.();
      await releaseGate;
      const outcome: RunOutcome = { exitCode: 0, state: { nodes: {} }, assets: {}, findings: [] };
      return outcome;
    });
    const firstRun = runCommand({ path: editDir, until: 'ingest:source-A' }, context);
    await entered;
    const second = await runCommand({ path: editDir, until: 'ingest:source-A' }, context);
    expect(second.findings.map((item) => item.code)).toContain('CR-E4301');
    expect(executorCalls).toBe(1);
    releaseResolve?.();
    const first = await firstRun;
    expect(first.findings).toEqual([]);
  }, 120_000);

  it('pins the CLI gate sequence: exit 3 waiting-human, choices saved, then a completed downstream publish (finding 6)', async () => {
    // First invocation waits at picks (exit 3 through the CLI);
    // after the choices document is saved at the picks node's
    // choicesPath, the next invocation completes and publishes.
    const video = stubVideoAsset(workspaceDir, 'encode', 'encode');
    const timelinePath = join(workspaceDir, 'gate-timeline.json');
    writeTextFile(timelinePath, 'gate timeline\n');
    let gateOpen = false;
    let choicesSeenByExecutor = false;
    const executor = (plan: { nodes: { id: string; params: unknown }[] }): Promise<RunOutcome> => {
      const picksNode = plan.nodes.find((node) => node.id === 'picks');
      const choicesPath =
        picksNode !== undefined && typeof picksNode.params === 'object' && picksNode.params !== null
          ? (picksNode.params as { choicesPath?: unknown }).choicesPath
          : undefined;
      choicesSeenByExecutor =
        typeof choicesPath === 'string' && pathExists(choicesPath) && gateOpen;
      if (!gateOpen) {
        const waiting: RunOutcome = {
          exitCode: 3,
          waitingNodeId: 'picks',
          state: { nodes: { picks: { status: 'waiting-human' } } },
          assets: {},
          findings: [],
        };
        return Promise.resolve(waiting);
      }
      const completed: RunOutcome = {
        exitCode: 0,
        state: { nodes: {} },
        assets: {
          [video.key]: video.asset,
          'cut-plan:timeline': {
            key: 'cut-plan:timeline',
            type: 'timeline',
            path: timelinePath,
            sha256: 'e'.repeat(64),
            bytes: 14,
            producedBy: { node: 'cut-plan', kind: 'cut-plan', kindVersion: '1', inputs: [] },
          },
        },
        findings: [],
      };
      return Promise.resolve(completed);
    };
    let stdout = '';
    const io = {
      writeOut: (text: string): void => {
        stdout += text;
      },
      writeErr: (): void => undefined,
      cwd: workspaceDir,
      env: {},
      isTTY: false,
      repoRoot: new URL('../../../', import.meta.url).pathname,
      runExecutor: executor,
    };
    const waitingExit = await runCli(['run', '--json', editDir, '--until', 'encode'], io);
    expect(waitingExit).toBe(3);
    expect(resultRecord(parseEnvelopeJson(stdout))).toMatchObject({ waitingNodeId: 'picks' });
    expect(pathExists(join(editDir, 'renders/current.json'))).toBe(false);

    writeTextFile(
      join(editDir, 'edit/choices.json'),
      `${JSON.stringify({ words: [{ text: 'hello', start: 0, end: 0.5 }] })}\n`,
    );
    gateOpen = true;
    stdout = '';
    const completedExit = await runCli(['run', '--json', editDir, '--until', 'encode'], io);
    expect(completedExit).toBe(0);
    expect(choicesSeenByExecutor).toBe(true);
    const generation = await resolveFinalGeneration(editDir);
    expect(pathExists(generation.finalPath)).toBe(true);
    expect(readFileSync(generation.timelinePath ?? '', 'utf8')).toBe('gate timeline\n');
  }, 180_000);

  it('refuses malformed --jobs tokens as CR-E8001 before loading the edit (finding 13)', async () => {
    let executed = false;
    const io = {
      writeOut: (): void => undefined,
      writeErr: (): void => undefined,
      cwd: workspaceDir,
      env: {},
      isTTY: false,
      repoRoot: new URL('../../../', import.meta.url).pathname,
      runExecutor: () => {
        executed = true;
        const outcome: RunOutcome = { exitCode: 0, state: { nodes: {} }, assets: {}, findings: [] };
        return Promise.resolve(outcome);
      },
    };
    for (const token of ['abc', '2.5', '0', '1e2', '0x10', '99999999999999999999999']) {
      let stdout = '';
      const capturedIo = {
        ...io,
        writeOut: (text: string): void => {
          stdout += text;
        },
      };
      const exitCode = await runCli(
        ['run', '--json', editDir, '--until', 'ingest:source-A', `--jobs=${token}`],
        capturedIo,
      );
      expect(exitCode, token).toBe(2);
      expect(parseEnvelopeJson(stdout).findings[0]?.code, token).toBe('CR-E8001');
    }
    expect(executed).toBe(false);

    // A plain decimal token still runs.
    let stdout = '';
    const validIo = {
      ...io,
      writeOut: (text: string): void => {
        stdout += text;
      },
    };
    const validExit = await runCli(
      ['run', '--json', editDir, '--until', 'ingest:source-A', '--jobs', '2'],
      validIo,
    );
    expect(validExit).toBe(0);
    expect(executed).toBe(true);
    expect(stdout).not.toBe('');
  }, 120_000);

  it('fingerprints the uv bridge environment and passes rate and font manifest into execution (finding 11)', async () => {
    const storyDir = makeTempDir('cutwright-run-story-libass-');
    try {
      writeStoryFixture(storyDir, {
        presetExtraLines: [
          'captions:',
          '  engine: libass',
          '  style: band',
          '  font: Vazirmatn',
          '  weight: 800',
          '  words: [3, 5]',
          '  position:',
          '    marginV: 165',
          '  highlights:',
          "    bad: '#ff7a7a'",
          "    safe: '#71e39b'",
          "    blue: '#7ec8ff'",
          "    brand: '#ffd166'",
        ],
      });
      let capturedTools: Record<string, string> | undefined;
      let capturedRate: unknown;
      let capturedFontManifest: unknown;
      const context = runContext((plan, options) => {
        capturedTools = options.tools;
        capturedRate = options.rate;
        const encodeNode = plan.nodes.find((node) => node.id === 'encode-final');
        capturedFontManifest = (encodeNode?.params as { fontsManifest?: unknown } | undefined)
          ?.fontsManifest;
        const outcome: RunOutcome = { exitCode: 0, state: { nodes: {} }, assets: {}, findings: [] };
        return Promise.resolve(outcome);
      });
      const outcome = await runCommand({ path: storyDir, until: 'encode-final' }, context);
      expect(outcome.findings.map((item) => item.code)).not.toContain('CR-E8004');
      expect(capturedTools?.uv).toMatch(/uv/);
      expect(capturedTools?.bridgePython).toMatch(/Python/);
      expect(capturedTools?.bridgeLockSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(capturedTools?.python3).toBeUndefined();
      expect(capturedRate).toEqual({ num: 30, den: 1 });
      const manifest = capturedFontManifest as Record<string, string>;
      expect(Object.keys(manifest)).toContain('Vazirmatn-Regular.ttf');
      expect(manifest['Vazirmatn-Regular.ttf']).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      removeTempDir(storyDir);
    }
  }, 180_000);

  it('treats a corrupt plan sidecar as no previous run instead of throwing (finding 11)', async () => {
    writeTextFile(
      join(workspaceDir, '.cutwright/runs/run-current/plan.json'),
      '{"nodes":[{}],"tools":{},"externalHashes":{},"kindVersions":{}}\n',
    );
    let executed = false;
    const context = runContext(() => {
      executed = true;
      const outcome: RunOutcome = { exitCode: 0, state: { nodes: {} }, assets: {}, findings: [] };
      return Promise.resolve(outcome);
    });
    const outcome = await runCommand({ path: editDir, until: 'ingest:source-A' }, context);
    expect(executed).toBe(true);
    expect(outcome.findings).toEqual([]);
  });

  it('never overwrites an existing head-track file (finding 7)', async () => {
    writeTextFile(join(workspaceDir, '.cutwright/head-track.json'), '{"custom":true}\n');
    const context = runContext(() => {
      const outcome: RunOutcome = { exitCode: 0, state: { nodes: {} }, assets: {}, findings: [] };
      return Promise.resolve(outcome);
    });
    await runCommand({ path: editDir, until: 'ingest:source-A' }, context);
    expect(readFileSync(join(workspaceDir, '.cutwright/head-track.json'), 'utf8')).toBe(
      '{"custom":true}\n',
    );
  });

  it('builds a run registry with the real kinds over the planned ones', () => {
    const registry = buildRunRegistry();
    expect(registry.get('punch')?.inputs).toEqual({
      video: 'video',
      headTrack: 'json',
      timeline: 'timeline',
    });
    expect(registry.get('cut-plan')?.inputs).toEqual({ video: 'video', gate: 'words' });
    expect(registry.get('cut-reel')?.inputs).toEqual({ timeline: 'timeline' });
    expect(registry.get('cut-reel')?.version).toBe('3');
    expect(registry.get('captions')?.inputs).toEqual({ words: 'words', timeline: 'timeline' });
    expect(registry.get('export-qa')?.outputs).toEqual({ report: 'report' });
    // Task P6.09: the P6 finish and compositor kinds are registered
    // with their real ports and resources so a reel run executes them.
    expect(registry.get('mix')?.inputs).toEqual({ video: 'video', bed: 'audio' });
    // The processed voice enters the sound tail at sfx (finding 2).
    expect(registry.get('sfx')?.optionalInputs).toEqual({ voice: 'audio' });
    expect(registry.get('loudness')?.outputs).toEqual({ video: 'video', report: 'json' });
    expect(registry.get('encode')?.outputs).toEqual({ video: 'video' });
    expect(registry.get('composite')?.optionalInputs).toMatchObject({
      back: 'video',
      front: 'video',
    });
    expect(registry.get('mix')?.version).not.toBe('0');
    // Task P6.09 fix round: every implemented reel kind resolves to a
    // real version; only the absent P6.07/P6.08 review-tail kinds stay
    // planned.
    for (const kindName of [
      'match-takes',
      'picks',
      'voice-clean',
      'voice-enhance',
      'tighten',
      'grade',
      'base',
      'matte',
      'camera',
      'reframe',
      'cues',
      'compose-layers',
      'render-layer',
      'sfx',
      'overlay',
    ]) {
      expect(registry.get(kindName)?.version, kindName).not.toBe('0');
    }
    for (const kindName of ['stills', 'contact-sheet', 'cover', 'review-pack', 'cue-qa']) {
      expect(registry.get(kindName)?.version, kindName).toBe('0');
    }

    // Story runs register the same real kinds; the reel-only music build
    // stays planned for stories so a bed refuses CR-E4401 early.
    const storyRegistry = buildRunRegistry('story');
    expect(storyRegistry.get('tighten')?.version).not.toBe('0');
    expect(storyRegistry.get('picks')?.version).not.toBe('0');
    expect(storyRegistry.get('picks')?.humanGate).toBe(true);
    expect(storyRegistry.get('music')?.version).toBe('0');
  });

  it('hands the executor a workspace issue sink and the preset family (P7.09)', async () => {
    let seenPresetFamily: string | undefined;
    const context = runContext(async (_plan, options) => {
      seenPresetFamily = options.presetFamily;
      // The sink the executor records through must land in the
      // workspace issues file, so a real failed run leaves its event
      // where `cutwright issues list` reads it.
      await options.issueSink?.record(
        makeIssueEvent({
          source: 'run',
          kind: 'crash',
          code: 'CR-E4304',
          text: 'Node "ingest" failed.',
          data: { node: 'ingest' },
        }),
      );
      const outcome: RunOutcome = { exitCode: 0, state: { nodes: {} }, assets: {}, findings: [] };
      return outcome;
    });
    await runCommand({ path: editDir, until: 'ingest:source-A' }, context);
    expect(seenPresetFamily).toBe('demo/reel');
    const events = await new IssueStore(workspaceDir).readAll();
    expect(events).toHaveLength(1);
    expect(events[0]?.kind).toBe('crash');
    expect(events[0]?.data).toMatchObject({ node: 'ingest' });
  });

  it('resolves every implemented reel plan kind to a real version and executes a synthetic fixture (P6.09 fix round, finding 1)', async () => {
    writeWorkspaceFixture(editDir, {
      editYaml: [
        'version: 1',
        'kind: reel',
        'preset: demo/reel',
        'title: Synthetic reel fixture',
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
        'cues:',
        '  - block: series/counter',
        '    at: {segment: L01}',
        '    layer: front',
        '    vars: {value: "1400"}',
        'overlay:',
        '  card: cards/stat.png',
        '  start_s: 0.0',
        '  end_s: 1.0',
        '  x: 0',
        '  y: 0',
        '  width: 32',
        '  height: 32',
        'sound:',
        '  bed:',
        '    path: audio/music/bed.wav',
        '  sfx:',
        '    - {at: {segment: L01}, sound: click-soft, gain_db: -12}',
        'export:',
        '  - reel',
        '',
      ].join('\n'),
    });
    writeTextFile(join(editDir, 'footage/fixture.mov'), SOURCE_BYTES);
    writeTextFile(join(editDir, 'audio/music/bed.wav'), 'synthetic music bed bytes');
    mkdirSync(join(editDir, 'edit'), { recursive: true });
    writeTextFile(join(editDir, 'edit/choices.json'), '{"lines":[]}\n');

    // Real media the real nodes read (finding 4): a silent 1 s
    // picture at the timeline rate (the shape base/composite emit,
    // with no audio stream), a mono voice tone, a bed tone, an
    // overlay card and one credited library click. The nodes under
    // test (captions, cues, compose-layers, overlay, composite,
    // sfx, mix, loudness) run for real against these files; the
    // remaining kinds stub to copies of them.
    const fixtureDir = join(editDir, 'fixture-media');
    mkdirSync(fixtureDir, { recursive: true });
    const generateFixture = (args: readonly string[], label: string): string => {
      const outPath = args[args.length - 1] ?? '';
      const run = spawnSync(
        'ffmpeg',
        ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', ...args],
        {
          encoding: 'utf8',
          timeout: 60_000,
        },
      );
      expect(run.status, `${label} generation failed: ${run.stderr}`).toBe(0);
      return outPath;
    };
    const silentVideo = generateFixture(
      [
        '-f',
        'lavfi',
        '-i',
        'color=c=blue:s=160x160:r=30:d=1',
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        join(fixtureDir, 'silent.mp4'),
      ],
      'silent picture',
    );
    const voiceTone = generateFixture(
      [
        '-f',
        'lavfi',
        '-i',
        'aevalsrc=0.5*sin(2*PI*440*t):d=1:s=48000:c=mono',
        '-c:a',
        'pcm_s16le',
        join(fixtureDir, 'voice.wav'),
      ],
      'voice tone',
    );
    const bedTone = generateFixture(
      [
        '-f',
        'lavfi',
        '-i',
        'aevalsrc=0.4*sin(2*PI*220*t):d=1:s=48000:c=mono',
        '-c:a',
        'pcm_s16le',
        join(fixtureDir, 'bed-tone.wav'),
      ],
      'bed tone',
    );
    mkdirSync(join(editDir, 'cards'), { recursive: true });
    const cardPath = generateFixture(
      [
        '-f',
        'lavfi',
        '-i',
        'color=c=red:s=64x64:d=0.04:r=30',
        '-frames:v',
        '1',
        join(editDir, 'cards', 'stat.png'),
      ],
      'overlay card',
    );
    expect(cardPath).toBe(join(editDir, 'cards', 'stat.png'));
    mkdirSync(join(editDir, 'sound', 'sfx'), { recursive: true });
    copyFileSync(voiceTone, join(editDir, 'sound', 'sfx', 'click-soft.wav'));
    writeTextFile(join(editDir, 'sound', 'sfx', 'credits.txt'), 'click-soft: fixture click\n');

    // The words and measured-timeline documents the stubbed align
    // and cut-plan kinds hand the real captions node: four words
    // inside L01's source span, one clip measured 0 to 4.2 s.
    const wordsDocument = {
      words: [
        { text: 'alpha', start: 0.5, end: 0.9 },
        { text: 'beta', start: 1.0, end: 1.4 },
        { text: 'gamma', start: 1.5, end: 1.9 },
        { text: 'delta', start: 2.0, end: 2.4 },
      ],
    };
    const plannedSegment: PlannedSegment = {
      id: 'L01',
      source: 'A',
      sourcePath: 'footage/fixture.mov',
      inFrame: 0,
      outFrame: 126,
      inSeconds: 0,
      outSeconds: 4.2,
      inPinned: false,
      outPinned: false,
      firstOnsetSeconds: 0,
      lastOffsetSeconds: 4.2,
      windowStartFrame: 0,
      windowEndFrame: 126,
      skipBeforeFrames: 0,
      skipAfterFrames: 0,
    };
    const timelineDocument = buildCutTimeline([plannedSegment], { num: 30, den: 1 });
    const wordsDocPath = join(fixtureDir, 'words.json');
    const timelineDocPath = join(fixtureDir, 'timeline.json');
    writeTextFile(wordsDocPath, `${JSON.stringify(wordsDocument)}\n`);
    writeTextFile(timelineDocPath, `${JSON.stringify(timelineDocument)}\n`);

    // Finding 4: the kinds whose input contracts the fix round
    // changed run their REAL execute here; every other kind stubs to
    // a copy of the generated fixture media (or a words/timeline
    // document in the real shape), so a wiring break in captions,
    // cues, compose-layers, overlay, composite, sfx, mix or loudness
    // fails this run instead of passing behind synthetic bytes.
    const realKinds = new Set([
      'captions',
      'cues',
      'compose-layers',
      'overlay',
      'composite',
      'sfx',
      'mix',
      'loudness',
    ]);
    const executedKinds: string[] = [];
    const executedRealKinds: string[] = [];
    const context = runContext((plan, options) => {
      const registry = options.registry;
      const plannedKinds = new Set(['cue-qa', 'stills', 'contact-sheet', 'cover', 'review-pack']);
      for (const node of plan.nodes) {
        if (!plannedKinds.has(node.kind)) {
          expect(registry.get(node.kind)?.version, node.kind).not.toBe('0');
          expect(registry.get(node.kind)?.params.safeParse(node.params).success, node.kind).toBe(
            true,
          );
        }
      }
      // The compiled wiring under test (findings 1-3): cues resolves
      // against the captions asset, the processed voice reaches sfx,
      // and the overlay card arrives on its external.
      const sfxNode = plan.nodes.find((node) => node.kind === 'sfx');
      expect(sfxNode?.inputs).toMatchObject({ voice: 'voice-clean:cleaned' });
      const overlayNode = plan.nodes.find((node) => node.kind === 'overlay');
      expect(overlayNode?.inputs).toMatchObject({ card: 'external:overlay-card' });
      const cuesNode = plan.nodes.find((node) => node.kind === 'cues');
      const cuesParams = cuesNode?.params as { manifests?: { name: string }[] };
      expect(cuesParams.manifests?.map((entry) => entry.name)).toContain('series/counter');

      let outputCounter = 0;
      const wrappedKinds = registry.list().map((kind) => {
        if (realKinds.has(kind.kind)) {
          return {
            ...kind,
            execute: async (
              ctx: NodeContext<Record<string, unknown>>,
            ): Promise<Record<string, Asset>> => {
              executedRealKinds.push(kind.kind);
              return kind.execute(ctx);
            },
          };
        }
        return {
          ...kind,
          execute: async (
            ctx: NodeContext<Record<string, unknown>>,
          ): Promise<Record<string, Asset>> => {
            executedKinds.push(kind.kind);
            outputCounter += 1;
            await mkdir(ctx.tmpDir, { recursive: true });
            const outputs: Record<string, Asset> = {};
            for (const [portName, portType] of Object.entries(kind.outputs)) {
              // Each stubbed port copies the fixture file its real
              // kind would emit: silent picture for video-shaped
              // ports, the voice tone for audio, real words and
              // timeline documents, '{}' for plain JSON reports.
              let sourcePath = '';
              let extension = '.bin';
              if (portType === 'video' || portType === 'matte' || portType === 'frames') {
                sourcePath = silentVideo;
                extension = '.mp4';
              } else if (portType === 'audio') {
                sourcePath = kind.kind === 'music' ? bedTone : voiceTone;
                extension = '.wav';
              } else if (portType === 'words') {
                sourcePath = wordsDocPath;
                extension = '.json';
              } else if (portType === 'timeline') {
                sourcePath = timelineDocPath;
                extension = '.json';
              }
              const outputPath = join(
                ctx.tmpDir,
                `synthetic-${String(outputCounter)}-${portName}${extension}`,
              );
              if (sourcePath !== '') {
                copyFileSync(sourcePath, outputPath);
              } else {
                writeFileSync(outputPath, '{}\n');
              }
              const bytes = statSync(outputPath).size;
              const sha256 = createHash('sha256').update(readFileSync(outputPath)).digest('hex');
              outputs[portName] = {
                key: `${kind.kind}:${portName}`,
                type: portType,
                path: outputPath,
                sha256,
                bytes,
                producedBy: {
                  node: kind.kind,
                  kind: kind.kind,
                  kindVersion: kind.version,
                  inputs: [],
                },
              };
            }
            return outputs;
          },
        };
      });
      return executePlan(plan, {
        ...options,
        registry: new NodeKindRegistry(wrappedKinds),
      });
    });
    const outcome = await runCommand({ path: editDir, until: 'export-qa' }, context);
    expect(outcome.findings.filter((item) => item.severity === 'error')).toEqual([]);
    const result = asRecord(outcome.result, 'reel run result');
    expect(result.state).toMatchObject({ 'export-qa': 'done' });
    expect(executedKinds).toContain('match-takes');
    expect(executedKinds).toContain('tighten');
    expect(executedKinds).toContain('camera');
    expect(executedKinds).toContain('encode');
    // The real-node chain actually ran end to end on the fixture.
    for (const kindName of realKinds) {
      expect(executedRealKinds, kindName).toContain(kindName);
    }
  }, 120_000);

  it('reports peak memory and the jobs-aware budget in the run summary (fix round, finding 5)', async () => {
    writeWorkspaceFixture(editDir, {
      editYaml: [
        'version: 1',
        'kind: reel',
        'preset: demo/reel',
        'title: Synthetic summary fixture',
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
        'sound:',
        '  bed:',
        '    path: audio/music/bed.wav',
        'export:',
        '  - reel',
        '',
      ].join('\n'),
    });
    writeTextFile(join(editDir, 'footage/fixture.mov'), SOURCE_BYTES);
    writeTextFile(join(editDir, 'audio/music/bed.wav'), 'synthetic music bed bytes');
    mkdirSync(join(editDir, 'edit'), { recursive: true });
    writeTextFile(join(editDir, 'edit/choices.json'), '{"lines":[]}\n');
    const stderrLines: string[] = [];
    let peak = 0;
    let total = 0;
    const context = runContext((plan, options) => {
      const registry = options.registry;
      for (const node of plan.nodes) {
        const memoryMb = registry.get(node.kind)?.resources.memoryMb ?? 0;
        peak = Math.max(peak, memoryMb);
        total += memoryMb;
      }
      const outcome: RunOutcome = { exitCode: 0, state: { nodes: {} }, assets: {}, findings: [] };
      return Promise.resolve(outcome);
    }, stderrLines);
    const outcome = await runCommand({ path: editDir, until: 'composite', jobs: 2 }, context);
    expect(outcome.findings.filter((item) => item.severity === 'error')).toEqual([]);
    const summaryEvent = JSON.parse(stderrLines[0] ?? '{}') as Record<string, unknown>;
    expect(summaryEvent.type).toBe('plan-summary');
    expect(summaryEvent.estimatedMemoryMb).toBe(peak);
    expect(summaryEvent.memoryBudgetMb).toBe(peak * 2);
    expect(Number(summaryEvent.estimatedMemoryMb)).toBeLessThan(total);
    // No kind declares a time budget yet: the estimate is an explicit
    // null in the summary event, not an invented number (finding 5).
    expect(summaryEvent.estimatedTimeSeconds).toBeNull();
  });

  it('runs the compiled story tail through the real executor with no bed and refuses a bed early (fix round, finding 2)', async () => {
    const storyDir = makeTempDir('cutwright-run-story-bed-fix-');
    try {
      writeStoryFixture(storyDir);
      const masteredVideo = join(storyDir, 'mastered.mp4');
      const generated = spawnSync(
        'ffmpeg',
        [
          '-nostdin',
          '-v',
          'error',
          '-f',
          'lavfi',
          '-i',
          'testsrc2=size=320x180:rate=30:duration=1',
          '-f',
          'lavfi',
          '-i',
          'sine=frequency=1000:duration=1:sample_rate=48000',
          '-c:v',
          'libx264',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-ac',
          '2',
          masteredVideo,
        ],
        { encoding: 'utf8', timeout: 30_000 },
      );
      expect(generated.status, generated.stderr).toBe(0);
      const context = runContext((plan, options) => {
        expect(plan.nodes.map((node) => node.kind)).not.toContain('music');
        const tailNodes = plan.nodes.filter((node) => node.kind === 'sfx');
        expect(tailNodes).toHaveLength(1);
        const video: Asset = {
          key: 'composite:video',
          type: 'video',
          path: masteredVideo,
          sha256: createHash('sha256').update(readFileSync(masteredVideo)).digest('hex'),
          bytes: statSync(masteredVideo).size,
          producedBy: { node: 'composite', kind: 'composite', kindVersion: '1', inputs: [] },
        };
        // The compiled sfx also takes the processed voice on its
        // voice port (finding 2); the mastered file carries that
        // soundtrack here, as the voice-clean output would.
        const voice: Asset = {
          key: 'voice-clean:cleaned',
          type: 'audio',
          path: masteredVideo,
          sha256: video.sha256,
          bytes: video.bytes,
          producedBy: { node: 'voice-clean', kind: 'voice-clean', kindVersion: '1', inputs: [] },
        };
        return executePlan(
          {
            nodes: tailNodes,
            edges: [],
            targets: ['sfx'],
          },
          { ...options, inputAssets: { [video.key]: video, [voice.key]: voice } },
        );
      });
      const outcome = await runCommand({ path: storyDir, until: 'export-qa' }, context);
      expect(outcome.findings.filter((item) => item.severity === 'error')).toEqual([]);
      expect(asRecord(outcome.result, 'story run result').state).toMatchObject({ sfx: 'done' });

      writeStoryFixture(join(storyDir, 'with-bed'), { withMusicBed: true });
      const realContext: CommandContext = {
        cwd: storyDir,
        env: {},
        repoRoot: new URL('../../../', import.meta.url).pathname,
        json: true,
        writeErr: (): void => undefined,
      };
      const refused = await runCommand({ path: join(storyDir, 'with-bed') }, realContext);
      expect(refused.findings.map((item) => item.code)).toContain('CR-E4401');
      expect(refused.findings.find((item) => item.code === 'CR-E4401')?.data).toMatchObject({
        kind: 'music',
      });
    } finally {
      removeTempDir(storyDir);
    }
  }, 120_000);
});
