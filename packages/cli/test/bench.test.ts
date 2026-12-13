import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { BenchEngineRunner } from '@cutroom/core';
import type { AudioBridgeRunner } from '@cutroom/nodes';

import { createNodeBenchRunner, runBenchCommand } from '../src/commands/bench.js';

/**
 * Tests for the `cutroom bench` command wiring (task P8.02): the
 * command writes `bench/<host>.json` plus its Markdown table under
 * the bench folder, defaults to skipped runs for engines without a
 * registered runner or a synced tool env, and scores a real
 * transcribe node execution (through a fake bridge runner) against
 * its reference transcript.
 */

/**
 * Builds one temp repo root with a bench folder and a synced-looking
 * transcribe tool env marker.
 *
 * @returns The temp repo root path.
 */
function makeRepoRoot(): string {
  const repoRoot = mkdtempSync(join(tmpdir(), 'cutroom-bench-cli-'));
  mkdirSync(join(repoRoot, 'bench'), { recursive: true });
  mkdirSync(join(repoRoot, 'py', 'tools', 'transcribe', '.venv'), { recursive: true });
  writeFileSync(
    join(repoRoot, 'bench', 'fixtures.yaml'),
    [
      'version: 1',
      'fixtures:',
      '  - id: talking-head-10s',
      '    kind: manifest',
      '    description: Ten seconds of talking head.',
      '    duration_s: 10',
      '    path: footage/talk.mov',
      '    start_s: 60',
      '',
    ].join('\n'),
  );
  return repoRoot;
}

/** Fake core runner: passes quality on every engine it is asked to run. */
const PASSING_RUNNER: BenchEngineRunner = async () => ({
  status: 'ok',
  qualityValue: 0.05,
  outputBytes: 42,
  cpuTimeSeconds: 1.5,
  peakRssMb: 300,
});

describe('runBenchCommand', () => {
  it('writes the JSON report and Markdown table and returns an ok envelope', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const result = await runBenchCommand({
        repoRoot,
        cwd: repoRoot,
        env: {},
        node: 'transcribe',
        engine: 'taraneh',
        runner: PASSING_RUNNER,
        fixtures: [{ id: 'talking-head-10s', path: '/fixtures/talk.mov', durationSeconds: 10 }],
        host: 'test-host--CPU',
        generatedAt: '2026-12-14T00:00:00.000Z',
      });
      expect(result.exitCode).toBe(0);
      expect(result.findings).toEqual([]);
      expect(existsSync(result.reportPath)).toBe(true);
      expect(existsSync(result.markdownPath)).toBe(true);
      const reportOnDisk: unknown = JSON.parse(readFileSync(result.reportPath, 'utf8'));
      expect(reportOnDisk).toMatchObject({ host: 'test-host--CPU' });
      const markdown = readFileSync(result.markdownPath, 'utf8');
      expect(markdown).toContain('taraneh');
      expect(result.text).toContain('taraneh');
      expect(result.envelope.ok).toBe(true);
      expect(result.envelope.command).toBe('bench');
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('returns a usage exit code and a finding for an unknown node filter', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const result = await runBenchCommand({
        repoRoot,
        cwd: repoRoot,
        env: {},
        node: 'no-such-node',
        runner: PASSING_RUNNER,
        fixtures: [{ id: 'talking-head-10s', path: '/fixtures/talk.mov', durationSeconds: 10 }],
        host: 'test-host--CPU',
      });
      expect(result.exitCode).toBe(2);
      expect(result.findings.map((item) => item.code)).toContain('CR-E8001');
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('fails with the bench data code when fixtures.yaml is invalid', async () => {
    const repoRoot = makeRepoRoot();
    try {
      writeFileSync(join(repoRoot, 'bench', 'fixtures.yaml'), 'version: 2\nfixtures: []\n');
      const result = await runBenchCommand({
        repoRoot,
        cwd: repoRoot,
        env: {},
        runner: PASSING_RUNNER,
        fixtures: [{ id: 'f1', path: '/f.mov', durationSeconds: 1 }],
        host: 'test-host--CPU',
      });
      expect(result.exitCode).toBe(1);
      expect(result.findings.length).toBeGreaterThan(0);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

describe('createNodeBenchRunner', () => {
  it('scores a transcribe node run against the reference transcript with word error rate', async () => {
    const repoRoot = makeRepoRoot();
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutroom-bench-node-'));
    try {
      const fixturePath = join(scratchDir, 'talk.wav');
      writeFileSync(fixturePath, 'fake audio bytes');
      const referencePath = join(scratchDir, 'reference.json');
      writeFileSync(
        referencePath,
        JSON.stringify({
          words: [
            { text: 'hello', start: 0, end: 0.5 },
            { text: 'world', start: 0.6, end: 1.1 },
          ],
        }),
      );
      let bridgeCalls = 0;
      const fakeBridgeRunner: AudioBridgeRunner = async (options) => {
        bridgeCalls += 1;
        const transcriptPath = join(options.outDir, 'transcript.json');
        mkdirSync(options.outDir, { recursive: true });
        writeFileSync(
          transcriptPath,
          JSON.stringify({
            words: [
              { text: 'hello', start: 0.1, end: 0.5 },
              { text: 'world', start: 0.6, end: 1.1 },
            ],
          }),
        );
        return {
          protocol: 1,
          ok: true,
          outputs: { transcript: transcriptPath },
          findings: [],
          tool_version: 'fake-1',
        };
      };
      const runner = createNodeBenchRunner({
        repoRoot,
        env: {},
        bridgeRunner: fakeBridgeRunner,
      });
      const outcome = await runner({
        spec: {
          node: 'transcribe',
          name: 'taraneh',
          licence: 'MIT',
          devices: ['cpu', 'cuda'],
          runtime: 'torch',
          quality: { metric: 'word_error_rate', threshold: 0.15, against: 'reference' },
        },
        device: 'cpu',
        fixture: {
          id: 'talking-head-10s',
          path: fixturePath,
          durationSeconds: 10,
          referenceTranscriptPath: referencePath,
        },
        outDir: join(scratchDir, 'run'),
        signal: new AbortController().signal,
      });
      expect(bridgeCalls).toBe(1);
      expect(outcome.status).toBe('ok');
      expect(outcome.qualityValue).toBe(0);
      expect(outcome.outputBytes).toBeGreaterThan(0);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  it('skips a bridge engine when its tool env is not synced, without calling the bridge', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'cutroom-bench-nosync-'));
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutroom-bench-nosync-run-'));
    try {
      const fixturePath = join(scratchDir, 'talk.wav');
      writeFileSync(fixturePath, 'fake audio bytes');
      let bridgeCalls = 0;
      const fakeBridgeRunner: AudioBridgeRunner = async () => {
        bridgeCalls += 1;
        return { protocol: 1, ok: true, outputs: {}, findings: [], tool_version: 'fake-1' };
      };
      const runner = createNodeBenchRunner({
        repoRoot,
        env: {},
        bridgeRunner: fakeBridgeRunner,
      });
      const outcome = await runner({
        spec: {
          node: 'transcribe',
          name: 'taraneh',
          licence: 'MIT',
          devices: ['cpu'],
          runtime: 'torch',
          quality: { metric: 'word_error_rate', threshold: 0.15, against: 'reference' },
        },
        device: 'cpu',
        fixture: { id: 'f1', path: fixturePath, durationSeconds: 10 },
        outDir: join(scratchDir, 'run'),
        signal: new AbortController().signal,
      });
      expect(bridgeCalls).toBe(0);
      expect(outcome.status).toBe('skipped');
      expect(outcome.reason).toContain('not synced');
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  it('skips engines with no registered bench runner and the gemini engine without its key', async () => {
    const repoRoot = makeRepoRoot();
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutroom-bench-skip-'));
    try {
      const fixturePath = join(scratchDir, 'talk.mov');
      writeFileSync(fixturePath, 'fake video bytes');
      const runner = createNodeBenchRunner({ repoRoot, env: {} });
      const baseRequest = {
        device: 'cpu' as const,
        fixture: { id: 'f1', path: fixturePath, durationSeconds: 10 },
        outDir: join(scratchDir, 'run'),
        signal: new AbortController().signal,
      };
      const matteOutcome = await runner({
        ...baseRequest,
        spec: {
          node: 'matte',
          name: 'mattehq',
          licence: 'MIT',
          devices: ['cpu'],
          runtime: 'torch',
          quality: { metric: 'alpha_iou', threshold: 0.9, against: 'reference' },
        },
      });
      expect(matteOutcome.status).toBe('skipped');
      expect(matteOutcome.reason).toContain('no bench runner');
      const geminiOutcome = await runner({
        ...baseRequest,
        spec: {
          node: 'transcribe',
          name: 'gemini',
          licence: 'proprietary',
          devices: ['cpu'],
          runtime: 'none',
          quality: { metric: 'word_error_rate', threshold: 0.15, against: 'reference' },
        },
      });
      expect(geminiOutcome.status).toBe('skipped');
      expect(geminiOutcome.reason).toContain('OPENROUTER_API_KEY');
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });
});
