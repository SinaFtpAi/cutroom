import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { join } from 'node:path';

import { CutroomError, cacheKey, finding, saveRunState } from '@cutroom/core';
import type { RunOutcome } from '@cutroom/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildRunRegistry, runCommand } from '../src/commands/run.js';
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
function stubVideoPath(): string {
  const path = join(workspaceDir, 'stub-final.mp4');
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
    expect(outcome.findings).toEqual([]);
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
