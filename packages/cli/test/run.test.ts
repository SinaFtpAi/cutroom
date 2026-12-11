import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { CutroomError, cacheKey, finding, saveRunState } from '@cutroom/core';
import type { RunOutcome } from '@cutroom/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildRunRegistry, removePublishedFinal, runCommand } from '../src/commands/run.js';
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
 * command's own mapping without rendering media; the real node round
 * trips live in the nodes package tests.
 */

/** Scratch workspace folder for one test. */
let workspaceDir = '';
/** Absolute edit folder inside the scratch workspace. */
let editDir = '';
/** Byte length of the fake source footage. */
const SOURCE_BYTES = 'fake footage bytes for the run command fixture';

beforeEach(() => {
  workspaceDir = makeTempDir('cutroom-run-');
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
      'presets/sina/story.yaml': [
        'version: 1',
        'extends: base/story',
        'creator:',
        '  id: sina',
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
      'preset: sina/story',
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

describe('cutroom run (P3.09)', () => {
  it('summarizes the plan and reports progress without publishing a final for a non-encode target', async () => {
    const videoPath = stubVideoPath();
    const stderrLines: string[] = [];
    let calledWithNodeIds: string[] = [];
    const context = runContext((plan, options) => {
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
    });
    expect(outcome.humanLines?.[0]).toContain('1 node(s) to run');
    expect(outcome.humanLines?.join('\n')).toContain('ingest:source-A done');
    // Fix round, finding 16: an `--until ingest` partial run must not
    // pose as the final for stills/render.
    const finalPath = join(editDir, 'renders/final.mp4');
    expect(pathExists(finalPath)).toBe(false);
    expect(result.finalPath).toBeUndefined();
    expect(stderrLines.join('')).toContain('ingest:source-A');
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
    const finalPath = join(editDir, 'renders/final.mp4');
    expect(pathExists(finalPath)).toBe(true);
    expect(asRecord(outcome.result, 'run result').finalPath).toBe(finalPath);
  }, 120_000);

  it('streams a throttled progress line in human mode', async () => {
    const stderrLines: string[] = [];
    const context = runContext(
      (_plan, options) => {
        options.progress?.emit({ type: 'node-start', nodeId: 'ingest:source-A' });
        options.progress?.emit({
          type: 'node-progress',
          nodeId: 'ingest:source-A',
          framesDone: 10,
          framesTotal: 100,
        });
        options.progress?.emit({
          type: 'node-progress',
          nodeId: 'ingest:source-A',
          framesDone: 20,
          framesTotal: 100,
        });
        options.progress?.emit({ type: 'node-end', nodeId: 'ingest:source-A' });
        const outcome: RunOutcome = { exitCode: 0, state: { nodes: {} }, assets: {}, findings: [] };
        return Promise.resolve(outcome);
      },
      stderrLines,
      false,
    );
    const outcome = await runCommand({ path: editDir, until: 'ingest:source-A' }, context);
    expect(outcome.findings).toEqual([]);
    const streamed = stderrLines.join('');
    expect(streamed).toContain('ingest:source-A running');
    expect(streamed).toContain('ingest:source-A 10/100 frames');
    expect(streamed).not.toContain('20/100');
    expect(streamed).toContain('ingest:source-A done');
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
      nextCommand: `cutroom run ${editDir}`,
    });
    expect(outcome.humanLines?.join('\n')).toContain(`Next: cutroom run ${editDir}`);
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

  it('resumes from a node with the previous run state satisfying ancestors', async () => {
    await saveRunState(editDir, 'run-current', {
      nodes: {
        'ingest:source-A': { status: 'done' },
        'cut-plan': { status: 'done' },
      },
    });
    let selectedNodeIds: string[] = [];
    const context = runContext((plan) => {
      selectedNodeIds = plan.nodes.map((node) => node.id);
      const outcome: RunOutcome = {
        exitCode: 0,
        state: { nodes: {} },
        assets: {},
        findings: [],
      };
      return Promise.resolve(outcome);
    });
    const outcome = await runCommand(
      { path: editDir, from: 'transcribe:source-A', until: 'transcribe:source-A' },
      context,
    );
    expect(outcome.findings).toEqual([]);
    expect(selectedNodeIds).toEqual(['transcribe:source-A']);
  });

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
    const emptyDir = makeTempDir('cutroom-run-empty-');
    try {
      const noEdit = await runCommand({ path: emptyDir }, context);
      expect(noEdit.findings[0]?.code).toBe('CR-E8002');
    } finally {
      removeTempDir(emptyDir);
    }
  });

  it('reports the executor failure with the plan summary kept', async () => {
    const context = runContext(() =>
      Promise.reject(
        new CutroomError(finding('CR-E4304', { message: 'Node "ingest:source-A" failed.' })),
      ),
    );
    const outcome = await runCommand({ path: editDir, until: 'ingest:source-A' }, context);
    expect(outcome.findings[0]?.code).toBe('CR-E4304');
    expect(outcome.humanLines?.[0]).toContain('Plan summary:');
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
              return externalHash;
            }
            const separatorIndex = assetKey.lastIndexOf(':');
            return outputHashFor(
              assetKey.slice(0, separatorIndex),
              assetKey.slice(separatorIndex + 1),
            );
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

  it('publishes the encode-final asset and measured timeline for the default story target (findings 2 and 5)', async () => {
    // The default story target is export-qa, which sits behind
    // encode-final in the plan: a successful default run must still
    // publish renders/final.mp4, and the measured timeline lands
    // beside it in the same publish.
    const storyDir = makeTempDir('cutroom-run-story-');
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
      // Pass-through kinds warn CR-W4308 per skipped kind (finding 3)
      // and the base camera warns CR-W4309 (finding 7); neither is an
      // error, so the final still publishes.
      expect(codes).toContain('CR-W4308');
      expect(codes).toContain('CR-W4309');
      expect(outcome.findings.every((item) => item.severity !== 'error')).toBe(true);
      expect(pathExists(join(storyDir, 'renders/final.mp4'))).toBe(true);
      expect(readFileSync(join(storyDir, 'edit/timeline.json'), 'utf8')).toBe(
        'measured timeline v1\n',
      );
    } finally {
      removeTempDir(storyDir);
    }
  }, 120_000);

  it('publishes nothing when the story outcome carries errors, and a later partial run leaves the published timeline byte-identical (findings 1 and 5)', async () => {
    const storyDir = makeTempDir('cutroom-run-story-errors-');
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
      expect(pathExists(join(storyDir, 'renders/final.mp4'))).toBe(false);
      expect(pathExists(join(storyDir, 'edit/timeline.json'))).toBe(false);

      // Then a clean full run publishes timeline v1.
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
      expect(readFileSync(join(storyDir, 'edit/timeline.json'), 'utf8')).toBe(
        'measured timeline v1\n',
      );

      // Finally a partial `--until ingest` run whose outcome happens
      // to carry a newer cut-plan timeline asset: it must not replace
      // the published timeline that describes the current final.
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
      expect(readFileSync(join(storyDir, 'edit/timeline.json'), 'utf8')).toBe(
        'measured timeline v1\n',
      );
    } finally {
      removeTempDir(storyDir);
    }
  }, 120_000);

  it('executes a story pass-through kind as an unchanged copy (finding 3)', async () => {
    // Execution pin, not just registry shape: the lifted voice-clean
    // kind copies its input bytes to its output unchanged.
    const registry = buildRunRegistry('story');
    const kind = registry.get('voice-clean');
    expect(kind).toBeDefined();
    if (kind === undefined) {
      throw new Error('story registry must carry voice-clean');
    }
    const dir = makeTempDir('cutroom-run-passthrough-');
    try {
      const inputPath = join(dir, 'voice.wav');
      writeTextFile(inputPath, 'voice bytes');
      await mkdir(join(dir, 'tmp'), { recursive: true });
      const silent = (): void => undefined;
      const lock = (): Promise<{ path: string; release: () => Promise<void> }> =>
        Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
      const lockApi = { acquireHeavy: lock, acquireGpu: lock, acquireRunLock: lock };
      const result = await kind.execute({
        params: {},
        inputs: {
          video: {
            key: 'video-in',
            type: 'video',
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
      expect(readFileSync(output.path, 'utf8')).toBe('voice bytes');
    } finally {
      removeTempDir(dir);
    }
  });

  it('refuses a story edit that requests a pass-through kind processing (finding 3)', async () => {
    // A music bed in the edit requests the music kind, which is only
    // a pass-through: the run refuses CR-E4401 before executing
    // anything instead of delivering a story with no music bed.
    const storyDir = makeTempDir('cutroom-run-story-bed-');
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

  // Round 3, finding 2: every requested-processing branch refuses
  // CR-E4401 before executing. Only the music branch was pinned before;
  // the rest silently warned and shipped unprocessed stories.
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
      expectedKinds: ['matte', 'head-track'],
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
      expectedKinds: ['compose-layers', 'render-layer', 'composite'],
    },
  ];
  for (const requestedCase of requestedProcessingCases) {
    it(`refuses requested pass-through processing: ${requestedCase.label} (round 3, finding 2)`, async () => {
      const storyDir = makeTempDir('cutroom-run-story-requested-');
      try {
        writeStoryFixture(storyDir, requestedCase.options);
        let executed = false;
        const context = runContext(() => {
          executed = true;
          throw new Error('executor must not run');
        });
        const outcome = await runCommand({ path: storyDir }, context);
        expect(executed).toBe(false);
        const refusedKinds = outcome.findings
          .filter((item) => item.code === 'CR-E4401')
          .map((item) => item.data?.kind);
        expect(refusedKinds).toEqual(expect.arrayContaining([...requestedCase.expectedKinds]));
      } finally {
        removeTempDir(storyDir);
      }
    }, 120_000);
  }

  it('does not warn CR-W4309 for a centre camera anchor with the base empty layouts (round 3, finding 6)', async () => {
    // Both base presets always ship empty F/S layouts, so warning on
    // layouts alone fired on every ordinary run. Only a non-centre
    // anchor warns now.
    const storyDir = makeTempDir('cutroom-run-story-centre-');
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
      expect(codes).toContain('CR-W4308');
    } finally {
      removeTempDir(storyDir);
    }
  }, 120_000);

  it('removes the just-published final when the timeline publish fails (round 3, finding 4)', async () => {
    // The final is renamed into place before the measured timeline
    // publishes; a timeline failure must not leave a new final beside
    // the old timeline, and the outcome must not report a finalPath.
    const storyDir = makeTempDir('cutroom-run-story-timeline-fail-');
    try {
      writeStoryFixture(storyDir);
      const video = stubVideoAsset(storyDir, 'encode-final', 'encode-final');
      const timelinePath = join(storyDir, 'stub-timeline.json');
      writeTextFile(timelinePath, 'measured timeline v1\n');
      // A directory at the timeline destination makes the atomic
      // rename onto it fail deterministically.
      await mkdir(join(storyDir, 'edit/timeline.json'), { recursive: true });
      const context = runContext(() => {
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
      const outcome = await runCommand({ path: storyDir }, context);
      expect(outcome.findings.map((item) => item.code)).toContain('CR-E8004');
      expect(pathExists(join(storyDir, 'renders/final.mp4'))).toBe(false);
      expect(asRecord(outcome.result, 'run result').finalPath).toBeUndefined();
    } finally {
      removeTempDir(storyDir);
    }
  }, 120_000);

  it('keeps the finalPath reported when the rollback removal fails (round 5, finding 2)', async () => {
    // Same timeline-failure setup as the successful-removal test above,
    // but the injected remover refuses without deleting: the caller must
    // push the rollback finding AND keep finalPath reported, because
    // the remaining final still sits beside the still-current timeline.
    // Reverting the caller to an unconditional `finalPath = undefined`
    // would hide that mismatch and fail this test even though the
    // helper-level pin below would stay green.
    const storyDir = makeTempDir('cutroom-run-story-timeline-rollback-fail-');
    try {
      writeStoryFixture(storyDir);
      const video = stubVideoAsset(storyDir, 'encode-final', 'encode-final');
      const timelinePath = join(storyDir, 'stub-timeline.json');
      writeTextFile(timelinePath, 'measured timeline v1\n');
      await mkdir(join(storyDir, 'edit/timeline.json'), { recursive: true });
      const finalPath = join(storyDir, 'renders/final.mp4');
      const removerCalls: string[] = [];
      const context = runContext(() => {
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
      context.removePublishedFinal = (path: string) => {
        removerCalls.push(path);
        return Promise.resolve(
          finding('CR-E8004', {
            message: `The just-published final video at ${path} could not be removed after its timeline publish failed: stub refusal`,
            hint: `Remove ${path} manually, then run again; until then the final beside the still-current timeline may not match it.`,
            location: { file: path },
            data: { path, reason: 'final-rollback-failed' },
          }),
        );
      };
      const outcome = await runCommand({ path: storyDir }, context);
      expect(removerCalls).toEqual([finalPath]);
      // Both failures are reported: the timeline publish (data.path is
      // the timeline destination) and the rollback (reason marker).
      const fileIoFindings = outcome.findings.filter((item) => item.code === 'CR-E8004');
      expect(fileIoFindings).toHaveLength(2);
      expect(
        fileIoFindings.some((item) => item.data?.path === join(storyDir, 'edit/timeline.json')),
      ).toBe(true);
      const rollbackFinding = fileIoFindings.find(
        (item) => item.data?.reason === 'final-rollback-failed',
      );
      expect(rollbackFinding?.data?.path).toBe(finalPath);
      expect(rollbackFinding?.message).toContain(finalPath);
      // The whole point of the branch: the surviving final stays
      // reported, in the result and in the human lines, and remains
      // on disk for the user to remove manually.
      expect(pathExists(finalPath)).toBe(true);
      expect(asRecord(outcome.result, 'run result').finalPath).toBe(finalPath);
      expect(outcome.humanLines).toContain(`Final video: ${finalPath}`);
    } finally {
      removeTempDir(storyDir);
    }
  }, 120_000);

  it('removePublishedFinal removes a published final and reports no finding', async () => {
    const rollbackDir = makeTempDir('cutroom-run-rollback-ok-');
    try {
      const finalPath = join(rollbackDir, 'final.mp4');
      writeTextFile(finalPath, 'video bytes');
      const result = await removePublishedFinal(finalPath);
      expect(result).toBeUndefined();
      expect(pathExists(finalPath)).toBe(false);
    } finally {
      removeTempDir(rollbackDir);
    }
  });

  it('removePublishedFinal surfaces CR-E8004 and leaves the final when removal fails (round 4, finding 2)', async () => {
    // A non-empty directory at the final path makes the real fs rm
    // fail, which is exactly the silent-rollback case: the caller must
    // learn the file remains (so it stays reported beside the old
    // timeline) instead of clearing the path and hiding the mismatch.
    const rollbackDir = makeTempDir('cutroom-run-rollback-fail-');
    try {
      const finalPath = join(rollbackDir, 'final.mp4');
      await mkdir(join(finalPath, 'nested'), { recursive: true });
      writeTextFile(join(finalPath, 'nested', 'keep.txt'), 'kept');
      const result = await removePublishedFinal(finalPath);
      expect(result?.code).toBe('CR-E8004');
      expect(result?.data?.path).toBe(finalPath);
      expect(result?.message).toContain(finalPath);
      expect(pathExists(join(finalPath, 'nested', 'keep.txt'))).toBe(true);
    } finally {
      removeTempDir(rollbackDir);
    }
  });

  it('treats a corrupt plan sidecar as no previous run instead of throwing (finding 11)', async () => {
    writeTextFile(
      join(workspaceDir, '.cutroom/runs/run-current/plan.json'),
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
    writeTextFile(join(workspaceDir, '.cutroom/head-track.json'), '{"custom":true}\n');
    const context = runContext(() => {
      const outcome: RunOutcome = { exitCode: 0, state: { nodes: {} }, assets: {}, findings: [] };
      return Promise.resolve(outcome);
    });
    await runCommand({ path: editDir, until: 'ingest:source-A' }, context);
    expect(readFileSync(join(workspaceDir, '.cutroom/head-track.json'), 'utf8')).toBe(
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
    expect(registry.get('cut-reel')?.version).toBe('1');
    expect(registry.get('captions')?.inputs).toEqual({ words: 'words', timeline: 'timeline' });
    expect(registry.get('export-qa')?.outputs).toEqual({ report: 'report' });
    // Kinds with no real node yet stay planned, so a reel run stops honestly.
    expect(registry.get('tighten')?.version).toBe('0');

    // Story runs pass single-port planned kinds through unchanged so
    // the implemented finish can complete (fix round, findings 1-2);
    // the human gate never passes through.
    const storyRegistry = buildRunRegistry('story');
    expect(storyRegistry.get('tighten')?.version).toBe('1');
    expect(storyRegistry.get('picks')?.version).toBe('0');
    expect(storyRegistry.get('picks')?.humanGate).toBe(true);
  });
});
