import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { BenchEngineRunner, LockHandle, Locks } from '@cutwright/core';
import type { AudioBridgeRunner } from '@cutwright/nodes';
import type { BenchFixturesFile } from '@cutwright/schema';

import {
  benchCommand,
  benchMediaCachePath,
  createMeasuredBridgeRunner,
  createNodeBenchRunner,
  parseTimeMeasurements,
  resolveBenchFixtures,
  runBenchCommand,
  syntheticBenchCacheDir,
} from '../src/commands/bench.js';

/**
 * Tests for the `cutwright bench` command wiring (task P8.02): the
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
  const repoRoot = mkdtempSync(join(tmpdir(), 'cutwright-bench-cli-'));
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

/** Fake machine locks: bench tests must never wait on the real heavy lock. */
const FAKE_LOCKS: Locks = {
  acquireHeavy: (): Promise<LockHandle> =>
    Promise.resolve({
      path: 'fake-heavy.lock',
      release: (): Promise<void> => Promise.resolve(),
    }),
  acquireGpu: (): Promise<LockHandle> =>
    Promise.resolve({
      path: 'fake-gpu.lock',
      release: (): Promise<void> => Promise.resolve(),
    }),
  acquireRunLock: (): Promise<LockHandle> =>
    Promise.resolve({
      path: 'fake-run.lock',
      release: (): Promise<void> => Promise.resolve(),
    }),
};

/** Fake core runner: passes quality on every engine it is asked to run. */
const PASSING_RUNNER: BenchEngineRunner = () =>
  Promise.resolve({
    status: 'ok' as const,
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
        locks: FAKE_LOCKS,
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
        locks: FAKE_LOCKS,
        fixtures: [{ id: 'talking-head-10s', path: '/fixtures/talk.mov', durationSeconds: 10 }],
        host: 'test-host--CPU',
      });
      expect(result.exitCode).toBe(2);
      expect(result.findings.map((item) => item.code)).toContain('CR-E8001');
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('merges a filtered run into the existing host report instead of erasing other nodes', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const existingReport = {
        host: 'test-host--CPU',
        generatedAt: '2026-01-01T00:00:00.000Z',
        entries: [
          { node: 'matte', engine: 'mattehq', device: 'cpu', qualityPass: true },
          { node: 'transcribe', engine: 'taraneh', device: 'cpu', qualityPass: false },
        ],
        runs: [
          {
            node: 'matte',
            engine: 'mattehq',
            device: 'cpu',
            fixture: 'synthetic-talking-head',
            status: 'ok',
          },
          {
            node: 'transcribe',
            engine: 'taraneh',
            device: 'cpu',
            fixture: 'talking-head-10s',
            status: 'failed',
          },
        ],
      };
      writeFileSync(
        join(repoRoot, 'bench', 'test-host--CPU.json'),
        `${JSON.stringify(existingReport, null, 2)}\n`,
      );
      const result = await runBenchCommand({
        repoRoot,
        cwd: repoRoot,
        env: {},
        node: 'transcribe',
        engine: 'taraneh',
        runner: PASSING_RUNNER,
        locks: FAKE_LOCKS,
        fixtures: [{ id: 'talking-head-10s', path: '/fixtures/talk.mov', durationSeconds: 10 }],
        host: 'test-host--CPU',
        generatedAt: '2026-12-14T00:00:00.000Z',
      });
      expect(result.exitCode).toBe(0);
      const merged = JSON.parse(readFileSync(result.reportPath, 'utf8')) as {
        entries: { node: string; engine: string; qualityPass?: boolean }[];
        runs: { node: string; status: string }[];
      };
      expect(merged.entries.map((entry) => `${entry.node}/${entry.engine}`)).toEqual([
        'matte/mattehq',
        'transcribe/taraneh',
      ]);
      expect(merged.entries.find((entry) => entry.node === 'transcribe')?.qualityPass).toBe(true);
      expect(merged.runs.map((run) => `${run.node}:${run.status}`)).toEqual([
        'matte:ok',
        'transcribe:ok',
      ]);
      expect(result.report.entries).toHaveLength(2);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('leaves the host report untouched on a usage error', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const existingText = `${JSON.stringify({ host: 'test-host--CPU', entries: [], runs: [] })}\n`;
      const hostReportPath = join(repoRoot, 'bench', 'test-host--CPU.json');
      writeFileSync(hostReportPath, existingText);
      const result = await runBenchCommand({
        repoRoot,
        cwd: repoRoot,
        env: {},
        node: 'no-such-node',
        runner: PASSING_RUNNER,
        locks: FAKE_LOCKS,
        fixtures: [{ id: 'talking-head-10s', path: '/fixtures/talk.mov', durationSeconds: 10 }],
        host: 'test-host--CPU',
      });
      expect(result.exitCode).toBe(2);
      expect(readFileSync(hostReportPath, 'utf8')).toBe(existingText);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('exits 130 and writes nothing when interrupted before any run', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const controller = new AbortController();
      controller.abort('user interrupt');
      const result = await runBenchCommand({
        repoRoot,
        cwd: repoRoot,
        env: {},
        node: 'transcribe',
        engine: 'taraneh',
        runner: PASSING_RUNNER,
        locks: FAKE_LOCKS,
        fixtures: [{ id: 'talking-head-10s', path: '/fixtures/talk.mov', durationSeconds: 10 }],
        host: 'test-host--CPU',
        signal: controller.signal,
      });
      expect(result.exitCode).toBe(130);
      expect(result.findings.map((item) => item.code)).toContain('CR-E4306');
      expect(existsSync(result.reportPath)).toBe(false);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('exits 130 and keeps recorded runs when interrupted mid-bench', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const controller = new AbortController();
      const abortingRunner: BenchEngineRunner = () => {
        controller.abort('user interrupt');
        return Promise.resolve({
          status: 'ok' as const,
          qualityValue: 0.05,
          outputBytes: 42,
          cpuTimeSeconds: 1.5,
          peakRssMb: 300,
        });
      };
      const result = await runBenchCommand({
        repoRoot,
        cwd: repoRoot,
        env: {},
        node: 'transcribe',
        engine: 'taraneh',
        runner: abortingRunner,
        locks: FAKE_LOCKS,
        fixtures: [
          { id: 'f1', path: '/f1.mov', durationSeconds: 10 },
          { id: 'f2', path: '/f2.mov', durationSeconds: 10 },
        ],
        host: 'test-host--CPU',
        signal: controller.signal,
      });
      expect(result.exitCode).toBe(130);
      expect(result.report.runs).toHaveLength(1);
      expect(existsSync(result.reportPath)).toBe(true);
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
        locks: FAKE_LOCKS,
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
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-bench-node-'));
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
      const fakeBridgeRunner: AudioBridgeRunner = (options) => {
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
        return Promise.resolve({
          protocol: 1 as const,
          ok: true,
          outputs: { transcript: transcriptPath },
          findings: [],
          tool_version: 'fake-1',
        });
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
    const repoRoot = mkdtempSync(join(tmpdir(), 'cutwright-bench-nosync-'));
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-bench-nosync-run-'));
    try {
      const fixturePath = join(scratchDir, 'talk.wav');
      writeFileSync(fixturePath, 'fake audio bytes');
      let bridgeCalls = 0;
      const fakeBridgeRunner: AudioBridgeRunner = () => {
        bridgeCalls += 1;
        return Promise.resolve({
          protocol: 1 as const,
          ok: true,
          outputs: {},
          findings: [],
          tool_version: 'fake-1',
        });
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
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-bench-skip-'));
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
      const alignOutcome = await runner({
        ...baseRequest,
        spec: {
          node: 'align',
          name: 'wav2vec2-persian-ctc',
          licence: 'MIT',
          devices: ['cpu'],
          runtime: 'torch',
          quality: { metric: 'head_centre_error_px', threshold: 20, against: 'reference' },
        },
      });
      expect(alignOutcome.status).toBe('skipped');
      expect(alignOutcome.reason).toContain('env not synced');
      const cleanOutcome = await runner({
        ...baseRequest,
        spec: {
          node: 'voice-clean',
          name: 'deepfilternet',
          licence: 'MIT',
          devices: ['cpu'],
          runtime: 'torch',
          quality: { metric: 'noise_reduction_db', threshold: 6, against: 'reference' },
        },
      });
      expect(cleanOutcome.status).toBe('skipped');
      expect(cleanOutcome.reason).toContain('env not synced');
      // The enhance tool takes wav in, wav out: a .mov fixture slice
      // skips before any env check instead of failing inside the tool.
      const enhanceOutcome = await runner({
        ...baseRequest,
        spec: {
          node: 'voice-enhance',
          name: 'mossformer2',
          licence: 'MIT',
          devices: ['cpu'],
          runtime: 'torch',
          quality: { metric: 'noise_reduction_db', threshold: 6, against: 'reference' },
        },
      });
      expect(enhanceOutcome.status).toBe('skipped');
      expect(enhanceOutcome.reason).toContain('wav');
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  it('runs gemini, align, voice-clean and voice-enhance through their node kinds', async () => {
    const repoRoot = makeRepoRoot();
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-bench-kinds-'));
    try {
      for (const tool of ['align', 'voiceclean', 'voiceenhance']) {
        mkdirSync(join(repoRoot, 'py', 'tools', tool, '.venv'), { recursive: true });
      }
      const fixturePath = join(scratchDir, 'talk.wav');
      writeFileSync(fixturePath, 'audio bytes');
      const referencePath = join(scratchDir, 'reference.json');
      writeFileSync(
        referencePath,
        JSON.stringify({ words: [{ text: 'hello', start: 0, end: 0.5 }] }),
      );
      /** Output file name and response key per bridge operation. */
      const outputsByOperation: Record<string, { file: string; key: string }> = {
        align: { file: 'words.json', key: 'words' },
        clean: { file: 'cleaned.wav', key: 'cleaned' },
        enhance: { file: 'enhanced.wav', key: 'enhanced' },
        transcribe: { file: 'transcript.json', key: 'transcript' },
      };
      const fakeBridgeRunner: AudioBridgeRunner = (options) => {
        const output = outputsByOperation[options.operation];
        if (output === undefined) {
          return Promise.reject(new Error(`unexpected operation ${options.operation}`));
        }
        mkdirSync(options.outDir, { recursive: true });
        const outputPath = join(options.outDir, output.file);
        writeFileSync(
          outputPath,
          options.operation === 'align' || options.operation === 'transcribe'
            ? JSON.stringify({ words: [{ text: 'hello', start: 0, end: 0.5 }] })
            : 'audio bytes',
        );
        return Promise.resolve({
          protocol: 1 as const,
          ok: true,
          outputs: { [output.key]: outputPath },
          findings: [],
          tool_version: 'fake-1',
        });
      };
      const runner = createNodeBenchRunner({
        repoRoot,
        env: { OPENROUTER_API_KEY: 'test-key' },
        bridgeRunner: fakeBridgeRunner,
      });
      const baseRequest = {
        device: 'cpu' as const,
        fixture: {
          id: 'talking-head-10s',
          path: fixturePath,
          durationSeconds: 10,
          referenceTranscriptPath: referencePath,
        },
        outDir: join(scratchDir, 'run'),
        signal: new AbortController().signal,
      };
      const alignOutcome = await runner({
        ...baseRequest,
        spec: {
          node: 'align',
          name: 'wav2vec2-persian-ctc',
          licence: 'MIT',
          devices: ['cpu'],
          runtime: 'torch',
          quality: { metric: 'head_centre_error_px', threshold: 20, against: 'reference' },
        },
      });
      expect(alignOutcome.status).toBe('ok');
      expect(alignOutcome.qualityValue).toBe(1);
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
      expect(geminiOutcome.status).toBe('ok');
      expect(geminiOutcome.qualityValue).toBe(0);
      const cleanOutcome = await runner({
        ...baseRequest,
        spec: {
          node: 'voice-clean',
          name: 'deepfilternet',
          licence: 'MIT',
          devices: ['cpu'],
          runtime: 'torch',
          quality: { metric: 'noise_reduction_db', threshold: 6, against: 'reference' },
        },
      });
      expect(cleanOutcome.status).toBe('ok');
      const enhanceOutcome = await runner({
        ...baseRequest,
        spec: {
          node: 'voice-enhance',
          name: 'mossformer2',
          licence: 'MIT',
          devices: ['cpu'],
          runtime: 'torch',
          quality: { metric: 'noise_reduction_db', threshold: 6, against: 'reference' },
        },
      });
      expect(enhanceOutcome.status).toBe('ok');
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });
});

describe('createMeasuredBridgeRunner', () => {
  it('returns the tool own exit-1 findings sanitized, with time measurements', async () => {
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-bench-measured-'));
    try {
      const toolScript = join(scratchDir, 'fake-tool.cjs');
      writeFileSync(
        toolScript,
        [
          "let data = '';",
          "process.stdin.on('data', (chunk) => { data += chunk; });",
          "process.stdin.on('end', () => {",
          '  process.stdout.write(JSON.stringify({ protocol: 1, ok: false, outputs: {},',
          "    findings: [{ code: 'CR-E5301', severity: 'error',",
          "      message: 'tool refused: api_key=supersecretvalue', hint: 'fix the tool input.' }],",
          "    tool_version: 'fake-1' }));",
          '  process.exit(1);',
          '});',
          '',
        ].join('\n'),
      );
      const measurement: { cpuTimeSeconds?: number; peakRssMb?: number } = {};
      const runner = createMeasuredBridgeRunner({
        repoRoot: scratchDir,
        env: {},
        measurement,
        innerCommand: () => ({ executable: process.execPath, args: [toolScript] }),
      });
      const response = await runner({
        tool: 'transcribe',
        operation: 'transcribe',
        params: {},
        inputs: {},
        outDir: join(scratchDir, 'out'),
        tmpDir: join(scratchDir, 'tmp'),
      });
      expect(response.ok).toBe(false);
      expect(response.findings[0]?.code).toBe('CR-E5301');
      expect(response.findings[0]?.message).toContain('[redacted]');
      expect(response.findings[0]?.message).not.toContain('supersecretvalue');
      expect(measurement.cpuTimeSeconds).toBeGreaterThanOrEqual(0);
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  it('ends a hung fake tool at the delegated timeout instead of hanging', async () => {
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-bench-hung-'));
    try {
      const toolScript = join(scratchDir, 'hung-tool.cjs');
      writeFileSync(
        toolScript,
        "process.stdin.on('data', () => undefined);\nprocess.stdin.on('end', () => { setInterval(() => undefined, 1000); });\n",
      );
      const runner = createMeasuredBridgeRunner({
        repoRoot: scratchDir,
        env: {},
        measurement: {},
        innerCommand: () => ({ executable: process.execPath, args: [toolScript] }),
      });
      let thrownCode: string | undefined;
      try {
        await runner({
          tool: 'transcribe',
          operation: 'transcribe',
          params: {},
          inputs: {},
          outDir: join(scratchDir, 'out'),
          tmpDir: join(scratchDir, 'tmp'),
          timeoutMs: 300,
        });
      } catch (error) {
        thrownCode = (error as { finding?: { code?: string } }).finding?.code;
      }
      expect(thrownCode).toBe('CR-E2002');
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('parseTimeMeasurements', () => {
  it('reads CPU seconds and peak RSS from one /usr/bin/time -v file', () => {
    const timeText = [
      '\tUser time (seconds): 12.50',
      '\tSystem time (seconds): 1.25',
      '\tMaximum resident set size (kbytes): 204800',
    ].join('\n');
    expect(parseTimeMeasurements(timeText)).toEqual({ cpuTimeSeconds: 13.75, peakRssMb: 200 });
  });

  it('leaves unmeasured fields absent when the time file has no numbers', () => {
    expect(parseTimeMeasurements('Command exited with non-zero status 1')).toEqual({});
  });
});

describe('resolveBenchFixtures', () => {
  it('slices manifest fixtures, their reference transcript and the synthetic clip', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'cutwright-bench-fixtures-'));
    const fixturesRoot = mkdtempSync(join(tmpdir(), 'cutwright-bench-root-'));
    const cacheDir = mkdtempSync(join(tmpdir(), 'cutwright-bench-cache-'));
    try {
      // The cache already holds the sliced clips at their keyed
      // paths, so the resolver exercises its reuse path without
      // spawning ffmpeg or make.sh.
      writeFileSync(join(fixturesRoot, 'source.mov'), 'media bytes');
      const seededSlicePath = await benchMediaCachePath(
        cacheDir,
        'talking-head-10s',
        join(fixturesRoot, 'source.mov'),
        60,
        60,
      );
      writeFileSync(seededSlicePath, 'sliced bytes');
      const seededSyntheticDir = await syntheticBenchCacheDir(cacheDir, repoRoot);
      mkdirSync(seededSyntheticDir, { recursive: true });
      writeFileSync(join(seededSyntheticDir, 'talking-head.mp4'), 'clip bytes');
      writeFileSync(join(seededSyntheticDir, 'talking-head-matte.mp4'), 'matte bytes');
      // A real-shape aligned transcript: metadata, segments and a
      // flat word list, exactly what the align tool accepts.
      writeFileSync(
        join(fixturesRoot, 'reference.json'),
        JSON.stringify({
          source: 'R15.MOV',
          engine: 'taraneh',
          model: 'large-v3',
          duration: 120,
          segments: [
            {
              start: 59,
              end: 62,
              text: 'before straddle first',
              words: [
                { text: 'before', start: 59, end: 59.5 },
                { text: 'straddle', start: 59.5, end: 60.5 },
                { text: 'first', start: 61, end: 61.5 },
              ],
            },
            {
              start: 130,
              end: 131,
              text: 'outside',
              words: [{ text: 'outside', start: 130, end: 130.5 }],
            },
          ],
          words: [
            { text: 'before', start: 59, end: 59.5 },
            { text: 'straddle', start: 59.5, end: 60.5 },
            { text: 'first', start: 61, end: 61.5 },
            { text: 'outside', start: 130, end: 130.5 },
          ],
        }),
      );
      const fixturesFile: BenchFixturesFile = {
        version: 1,
        fixtures: [
          {
            id: 'talking-head-10s',
            kind: 'manifest',
            description: 'Ten seconds of talking head.',
            duration_s: 60,
            path: 'source.mov',
            start_s: 60,
            reference_transcript: 'reference.json',
            applicable_nodes: ['transcribe', 'align', 'voice-clean'],
          },
          {
            id: 'synthetic-talking-head',
            kind: 'synthetic',
            description: 'Synthetic ellipse clip.',
            duration_s: 2,
            reference_matte: 'talking-head-matte.mp4',
          },
        ],
      };
      const fixtures = await resolveBenchFixtures(repoRoot, fixturesFile, {
        env: {},
        fixturesRoot,
        cacheDir,
        signal: new AbortController().signal,
      });
      expect(fixtures[0]?.unavailableReason).toBeUndefined();
      expect(fixtures[0]?.path).toBe(seededSlicePath);
      expect(fixtures[0]?.applicableNodes).toEqual(['transcribe', 'align', 'voice-clean']);
      const referencePath = fixtures[0]?.referenceTranscriptPath;
      expect(referencePath).toBeDefined();
      const slicedReference = JSON.parse(readFileSync(referencePath ?? '', 'utf8')) as {
        source: string;
        engine: string;
        model: string;
        duration: number;
        segments: { start: number; end: number; text: string; words: unknown[] }[];
        words: unknown[];
      };
      // The full align-tool document: original metadata kept, slice
      // duration stamped, words clipped into segments whose flat
      // list matches exactly. The word straddling the slice start
      // keeps its in-window part (0 to 0.5); the word ending before
      // the window is gone.
      expect(Object.keys(slicedReference).sort()).toEqual([
        'duration',
        'engine',
        'model',
        'segments',
        'source',
        'words',
      ]);
      expect(slicedReference).toMatchObject({
        source: 'R15.MOV',
        engine: 'taraneh',
        model: 'large-v3',
        duration: 60,
        words: [
          { text: 'straddle', start: 0, end: 0.5 },
          { text: 'first', start: 1, end: 1.5 },
        ],
      });
      expect(slicedReference.segments).toHaveLength(1);
      expect(slicedReference.segments[0]).toMatchObject({
        start: 0,
        end: 2,
        text: 'straddle first',
      });
      expect(slicedReference.words).toEqual(slicedReference.segments[0]?.words);
      expect(fixtures[1]?.path).toBe(join(seededSyntheticDir, 'talking-head.mp4'));
      expect(fixtures[1]?.referenceMattePath).toBe(
        join(seededSyntheticDir, 'talking-head-matte.mp4'),
      );
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(fixturesRoot, { recursive: true, force: true });
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it('resolves manifest file names through fixtures.manifest.yaml without private paths', async () => {
    // Task P14.08 part c: the shipped bench/fixtures.yaml names its
    // manifest media by file name only, because the full paths under
    // the fixtures root are the maintainer's private layout. The
    // resolver must find them through the manifest entry instead.
    const repoRoot = mkdtempSync(join(tmpdir(), 'cutwright-bench-manifest-'));
    const fixturesRoot = mkdtempSync(join(tmpdir(), 'cutwright-bench-manifest-root-'));
    const cacheDir = mkdtempSync(join(tmpdir(), 'cutwright-bench-manifest-cache-'));
    try {
      const mediaPath = join(fixturesRoot, 'creators/demo/reels/example/footage/source.mov');
      const transcriptPath = join(
        fixturesRoot,
        'creators/demo/reels/example/transcripts/reference.json',
      );
      mkdirSync(join(fixturesRoot, 'creators/demo/reels/example/footage'), { recursive: true });
      mkdirSync(join(fixturesRoot, 'creators/demo/reels/example/transcripts'), {
        recursive: true,
      });
      writeFileSync(mediaPath, 'media bytes');
      writeFileSync(
        transcriptPath,
        JSON.stringify({
          source: 'source.mov',
          engine: 'taraneh',
          model: 'large-v3',
          duration: 120,
          segments: [
            {
              start: 61,
              end: 63,
              text: 'inside window',
              words: [{ text: 'inside', start: 61, end: 62 }],
            },
          ],
          words: [{ text: 'inside', start: 61, end: 62 }],
        }),
      );
      writeFileSync(
        join(repoRoot, 'fixtures.manifest.yaml'),
        [
          'version: 1',
          `fixtures_root_default: "${fixturesRoot}"`,
          'fixtures:',
          '  RW-9:',
          '    path: "creators/demo/reels/example"',
          '    present: true',
          '    footage:',
          '      - path: "creators/demo/reels/example/footage/source.mov"',
          '        sha256: "abc"',
          '        bytes: 3',
          '    transcripts:',
          '      - path: "creators/demo/reels/example/transcripts/reference.json"',
          '        sha256: "def"',
          '        bytes: 3',
          '',
        ].join('\n'),
      );
      const seededSlicePath = await benchMediaCachePath(
        cacheDir,
        'talking-head-10s',
        mediaPath,
        60,
        10,
      );
      writeFileSync(seededSlicePath, 'sliced bytes');
      const fixturesFile: BenchFixturesFile = {
        version: 1,
        fixtures: [
          {
            id: 'talking-head-10s',
            kind: 'manifest',
            description: 'Ten seconds of talking head with speech.',
            duration_s: 10,
            manifest_fixture: 'RW-9',
            manifest_file: 'source.mov',
            manifest_transcript_file: 'reference.json',
            start_s: 60,
          },
        ],
      };
      const fixtures = await resolveBenchFixtures(repoRoot, fixturesFile, {
        env: {},
        cacheDir,
        signal: new AbortController().signal,
      });
      expect(fixtures[0]?.unavailableReason).toBeUndefined();
      expect(fixtures[0]?.path).toBe(seededSlicePath);
      expect(fixtures[0]?.referenceTranscriptPath).toBeDefined();
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(fixturesRoot, { recursive: true, force: true });
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it('marks a fixture unavailable when its named transcript is missing (task P14.08)', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'cutwright-bench-transcript-miss-'));
    const fixturesRoot = mkdtempSync(join(tmpdir(), 'cutwright-bench-transcript-miss-root-'));
    const cacheDir = mkdtempSync(join(tmpdir(), 'cutwright-bench-transcript-miss-cache-'));
    try {
      const mediaPath = join(fixturesRoot, 'source.mov');
      writeFileSync(mediaPath, 'media bytes');
      writeFileSync(
        join(repoRoot, 'fixtures.manifest.yaml'),
        [
          'version: 1',
          `fixtures_root_default: "${fixturesRoot}"`,
          'fixtures:',
          '  RW-9:',
          '    present: true',
          '    footage:',
          '      - path: "source.mov"',
          '        sha256: "abc"',
          '        bytes: 3',
          '',
        ].join('\n'),
      );
      const seededSlicePath = await benchMediaCachePath(
        cacheDir,
        'talking-head-10s',
        mediaPath,
        60,
        10,
      );
      writeFileSync(seededSlicePath, 'sliced bytes');
      const fixturesFile: BenchFixturesFile = {
        version: 1,
        fixtures: [
          {
            id: 'talking-head-10s',
            kind: 'manifest',
            description: 'Names a transcript the manifest does not hold.',
            duration_s: 10,
            manifest_fixture: 'RW-9',
            manifest_file: 'source.mov',
            manifest_transcript_file: 'missing-reference.json',
            start_s: 60,
          },
        ],
      };
      const fixtures = await resolveBenchFixtures(repoRoot, fixturesFile, {
        env: {},
        cacheDir,
        signal: new AbortController().signal,
      });
      expect(fixtures[0]?.path).toBeUndefined();
      expect(fixtures[0]?.referenceTranscriptPath).toBeUndefined();
      expect(fixtures[0]?.unavailableReason).toContain('RW-9');
      expect(fixtures[0]?.unavailableReason).toContain('missing-reference.json');
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(fixturesRoot, { recursive: true, force: true });
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it('records why a manifest file name matches no manifest entry', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'cutwright-bench-manifest-miss-'));
    const fixturesRoot = mkdtempSync(join(tmpdir(), 'cutwright-bench-manifest-miss-root-'));
    const cacheDir = mkdtempSync(join(tmpdir(), 'cutwright-bench-manifest-miss-cache-'));
    try {
      writeFileSync(
        join(repoRoot, 'fixtures.manifest.yaml'),
        [
          'version: 1',
          `fixtures_root_default: "${fixturesRoot}"`,
          'fixtures:',
          '  RW-9:',
          '    present: true',
          '    footage:',
          '      - path: "creators/demo/reels/example/footage/other.mov"',
          '        sha256: "abc"',
          '        bytes: 3',
          '',
        ].join('\n'),
      );
      const fixturesFile: BenchFixturesFile = {
        version: 1,
        fixtures: [
          {
            id: 'talking-head-10s',
            kind: 'manifest',
            description: 'Names a file the manifest does not hold.',
            duration_s: 10,
            manifest_fixture: 'RW-9',
            manifest_file: 'source.mov',
          },
        ],
      };
      const fixtures = await resolveBenchFixtures(repoRoot, fixturesFile, {
        env: {},
        cacheDir,
        signal: new AbortController().signal,
      });
      expect(fixtures[0]?.path).toBeUndefined();
      expect(fixtures[0]?.unavailableReason).toContain('RW-9');
      expect(fixtures[0]?.unavailableReason).toContain('source.mov');
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(fixturesRoot, { recursive: true, force: true });
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it('slices an uncached fixture and builds the synthetic media with their tools', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'cutwright-bench-spawn-'));
    const fixturesRoot = mkdtempSync(join(tmpdir(), 'cutwright-bench-spawn-root-'));
    const cacheDir = mkdtempSync(join(tmpdir(), 'cutwright-bench-spawn-cache-'));
    const binDir = join(repoRoot, 'bin');
    try {
      writeFileSync(
        join(repoRoot, 'fixtures.manifest.yaml'),
        `fixtures_root_default: ${fixturesRoot}\n`,
      );
      mkdirSync(binDir, { recursive: true });
      writeFileSync(
        join(binDir, 'ffmpeg'),
        '#!/bin/sh\nfor arg in "$@"; do out="$arg"; done\ncase "$out" in *.mov) ;; *) exit 234;; esac\nprintf media > "$out"\n',
        {
          mode: 0o755,
        },
      );
      mkdirSync(join(repoRoot, 'tests', 'fixtures', 'media'), { recursive: true });
      writeFileSync(
        join(repoRoot, 'tests', 'fixtures', 'media', 'make.sh'),
        '#!/bin/sh\nmkdir -p "$1"\n: > "$1/talking-head.mp4"\n: > "$1/talking-head-matte.mp4"\n',
        { mode: 0o755 },
      );
      writeFileSync(join(fixturesRoot, 'source.mov'), 'media bytes');
      const fixturesFile: BenchFixturesFile = {
        version: 1,
        fixtures: [
          {
            id: 'talking-head-10s',
            kind: 'manifest',
            description: 'Uncached talking head slice.',
            duration_s: 10,
            path: 'source.mov',
            reference_transcript: 'missing-reference.json',
          },
          {
            id: 'synthetic-talking-head',
            kind: 'synthetic',
            description: 'Synthetic ellipse clip.',
            duration_s: 2,
            reference_matte: 'talking-head-matte.mp4',
          },
        ],
      };
      const fixtures = await resolveBenchFixtures(repoRoot, fixturesFile, {
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` },
        cacheDir,
      });
      expect(fixtures[0]?.unavailableReason).toBeUndefined();
      expect(basename(fixtures[0]?.path ?? '')).toMatch(/^talking-head-10s-[0-9a-f]{16}\.mov$/);
      expect(existsSync(fixtures[0]?.path ?? '')).toBe(true);
      // A missing reference transcript drops quality scoring, not the fixture.
      expect(fixtures[0]?.referenceTranscriptPath).toBeUndefined();
      const expectedSyntheticDir = await syntheticBenchCacheDir(cacheDir, repoRoot);
      expect(fixtures[1]?.path).toBe(join(expectedSyntheticDir, 'talking-head.mp4'));
      expect(fixtures[1]?.referenceMattePath).toBe(
        join(expectedSyntheticDir, 'talking-head-matte.mp4'),
      );
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(fixturesRoot, { recursive: true, force: true });
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it('keys the slice cache by window: reuse at the same window, re-slice at a new one', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'cutwright-bench-key-'));
    const fixturesRoot = mkdtempSync(join(tmpdir(), 'cutwright-bench-key-root-'));
    const cacheDir = mkdtempSync(join(tmpdir(), 'cutwright-bench-key-cache-'));
    const binDir = join(repoRoot, 'bin');
    const counterPath = join(repoRoot, 'ffmpeg-calls.txt');
    try {
      mkdirSync(binDir, { recursive: true });
      writeFileSync(
        join(binDir, 'ffmpeg'),
        `#!/bin/sh\nfor arg in "$@"; do out="$arg"; done\ncase "$out" in *.mov) ;; *) exit 234;; esac\necho call >> "${counterPath}"\nprintf media > "$out"\n`,
        { mode: 0o755 },
      );
      writeFileSync(join(fixturesRoot, 'source.mov'), 'media bytes');
      const fixtureAt = (startSeconds: number): BenchFixturesFile => ({
        version: 1,
        fixtures: [
          {
            id: 'talking-head-10s',
            kind: 'manifest',
            description: 'Windowed slice.',
            duration_s: 10,
            path: 'source.mov',
            start_s: startSeconds,
          },
        ],
      });
      const env = { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` };
      const first = await resolveBenchFixtures(repoRoot, fixtureAt(60), {
        env,
        fixturesRoot,
        cacheDir,
      });
      const second = await resolveBenchFixtures(repoRoot, fixtureAt(60), {
        env,
        fixturesRoot,
        cacheDir,
      });
      expect(second[0]?.path).toBe(first[0]?.path);
      expect(readFileSync(counterPath, 'utf8').trim().split('\n')).toHaveLength(1);
      const moved = await resolveBenchFixtures(repoRoot, fixtureAt(120), {
        env,
        fixturesRoot,
        cacheDir,
      });
      expect(moved[0]?.path).not.toBe(first[0]?.path);
      expect(existsSync(moved[0]?.path ?? '')).toBe(true);
      expect(readFileSync(counterPath, 'utf8').trim().split('\n')).toHaveLength(2);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(fixturesRoot, { recursive: true, force: true });
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it('records why a fixture cannot run instead of failing the bench', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'cutwright-bench-noroot-'));
    const fixturesRoot = mkdtempSync(join(tmpdir(), 'cutwright-bench-empty-root-'));
    const cacheDir = mkdtempSync(join(tmpdir(), 'cutwright-bench-empty-cache-'));
    try {
      const fixturesFile: BenchFixturesFile = {
        version: 1,
        fixtures: [
          {
            id: 'missing-10s',
            kind: 'manifest',
            description: 'Manifest fixture whose root is unknown.',
            duration_s: 10,
            path: 'source.mov',
          },
        ],
      };
      const unknownRoot = await resolveBenchFixtures(repoRoot, fixturesFile, {
        env: {},
        cacheDir,
      });
      expect(unknownRoot[0]?.unavailableReason).toContain('fixtures root is not known');
      const missingSource = await resolveBenchFixtures(repoRoot, fixturesFile, {
        env: {},
        fixturesRoot,
        cacheDir,
      });
      expect(missingSource[0]?.unavailableReason).toContain('source media missing');
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(fixturesRoot, { recursive: true, force: true });
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});

describe('runBenchCommand failure paths', () => {
  it('fails with the bench data code when bench/fixtures.yaml is missing', async () => {
    const repoRoot = makeRepoRoot();
    try {
      rmSync(join(repoRoot, 'bench', 'fixtures.yaml'));
      const result = await runBenchCommand({
        repoRoot,
        cwd: repoRoot,
        env: {},
        runner: PASSING_RUNNER,
        locks: FAKE_LOCKS,
        host: 'test-host--CPU',
      });
      expect(result.exitCode).toBe(1);
      expect(result.findings.map((item) => item.code)).toContain('CR-E9220');
      expect(result.report.entries).toEqual([]);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it('fails with the bench IO code when the report folder cannot be created', async () => {
    const repoRoot = makeRepoRoot();
    try {
      const blockedBenchDir = join(repoRoot, 'bench-not-a-folder');
      writeFileSync(blockedBenchDir, 'plain file');
      const result = await runBenchCommand({
        repoRoot,
        cwd: repoRoot,
        env: {},
        node: 'transcribe',
        engine: 'taraneh',
        runner: PASSING_RUNNER,
        locks: FAKE_LOCKS,
        fixtures: [{ id: 'talking-head-10s', path: '/fixtures/talk.mov', durationSeconds: 10 }],
        benchDir: blockedBenchDir,
        host: 'test-host--CPU',
      });
      expect(result.exitCode).toBe(1);
      expect(result.findings.map((item) => item.code)).toContain('CR-E9221');
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

describe('benchCommand', () => {
  it('adapts a completed bench run to the CLI outcome and writes the report', async () => {
    const repoRoot = makeRepoRoot();
    const fixturesRoot = mkdtempSync(join(tmpdir(), 'cutwright-bench-adapter-root-'));
    try {
      const outcome = await benchCommand(
        {},
        {
          cwd: repoRoot,
          repoRoot,
          env: { CUTWRIGHT_FIXTURES: fixturesRoot },
          locks: FAKE_LOCKS,
        },
      );
      expect(outcome.command).toBe('bench');
      expect(outcome.exitCode).toBe(0);
      expect(outcome.humanLines?.[0]).toBe('cutwright bench');
      const result = outcome.result as { reportPath: string; markdownPath: string };
      expect(existsSync(result.reportPath)).toBe(true);
      expect(existsSync(result.markdownPath)).toBe(true);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(fixturesRoot, { recursive: true, force: true });
    }
  });
});
