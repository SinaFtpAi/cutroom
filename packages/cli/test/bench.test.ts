import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { BenchEngineRunner, LockHandle, Locks } from '@cutroom/core';
import type { AudioBridgeRunner } from '@cutroom/nodes';
import type { BenchFixturesFile } from '@cutroom/schema';

import {
  benchCommand,
  createNodeBenchRunner,
  parseTimeMeasurements,
  resolveBenchFixtures,
  runBenchCommand,
  signalWithTimeout,
} from '../src/commands/bench.js';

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
    const repoRoot = mkdtempSync(join(tmpdir(), 'cutroom-bench-nosync-'));
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutroom-bench-nosync-run-'));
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
      for (const spec of [
        {
          node: 'voice-clean',
          name: 'deepfilternet',
          licence: 'MIT',
          devices: ['cpu' as const],
          runtime: 'torch' as const,
          quality: { metric: 'noise_reduction_db', threshold: 6, against: 'reference' },
        },
        {
          node: 'voice-enhance',
          name: 'mossformer2',
          licence: 'MIT',
          devices: ['cpu' as const],
          runtime: 'torch' as const,
          quality: { metric: 'noise_reduction_db', threshold: 6, against: 'reference' },
        },
      ]) {
        const voiceOutcome = await runner({ ...baseRequest, spec });
        expect(voiceOutcome.status).toBe('skipped');
        expect(voiceOutcome.reason).toContain('env not synced');
      }
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  it('runs gemini, align, voice-clean and voice-enhance through their node kinds', async () => {
    const repoRoot = makeRepoRoot();
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutroom-bench-kinds-'));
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

describe('signalWithTimeout', () => {
  it('returns the caller signal unchanged when no timeout was given', () => {
    const controller = new AbortController();
    expect(signalWithTimeout(controller.signal, undefined)).toBe(controller.signal);
  });

  it('aborts at the timeout, or earlier when the caller aborts', async () => {
    const timed = signalWithTimeout(undefined, 5);
    await new Promise((resolveWait) => {
      setTimeout(resolveWait, 25);
    });
    expect(timed?.aborted).toBe(true);
    const caller = new AbortController();
    const forwarded = signalWithTimeout(caller.signal, 60_000);
    caller.abort('stop now');
    expect(forwarded?.aborted).toBe(true);
  });
});

describe('resolveBenchFixtures', () => {
  it('slices manifest fixtures, their reference transcript and the synthetic clip', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'cutroom-bench-fixtures-'));
    const fixturesRoot = mkdtempSync(join(tmpdir(), 'cutroom-bench-root-'));
    const cacheDir = mkdtempSync(join(tmpdir(), 'cutroom-bench-cache-'));
    try {
      // The cache already holds the sliced clips, so the resolver
      // exercises its reuse path without spawning ffmpeg or make.sh.
      writeFileSync(join(cacheDir, 'talking-head-10s.mov'), 'sliced bytes');
      mkdirSync(join(cacheDir, 'synthetic'), { recursive: true });
      writeFileSync(join(cacheDir, 'synthetic', 'talking-head.mp4'), 'clip bytes');
      writeFileSync(join(cacheDir, 'synthetic', 'talking-head-matte.mp4'), 'matte bytes');
      writeFileSync(join(fixturesRoot, 'source.mov'), 'media bytes');
      writeFileSync(
        join(fixturesRoot, 'reference.json'),
        JSON.stringify({
          words: [
            { text: 'before', start: 59, end: 59.5 },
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
      expect(fixtures[0]?.path).toBe(join(cacheDir, 'talking-head-10s.mov'));
      const referencePath = fixtures[0]?.referenceTranscriptPath;
      expect(referencePath).toBeDefined();
      const slicedReference: unknown = JSON.parse(readFileSync(referencePath ?? '', 'utf8'));
      expect(slicedReference).toMatchObject({ words: [{ text: 'first', start: 1 }] });
      expect(fixtures[1]?.path).toBe(join(cacheDir, 'synthetic', 'talking-head.mp4'));
      expect(fixtures[1]?.referenceMattePath).toBe(
        join(cacheDir, 'synthetic', 'talking-head-matte.mp4'),
      );
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(fixturesRoot, { recursive: true, force: true });
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it('slices an uncached fixture and builds the synthetic media with their tools', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'cutroom-bench-spawn-'));
    const fixturesRoot = mkdtempSync(join(tmpdir(), 'cutroom-bench-spawn-root-'));
    const cacheDir = mkdtempSync(join(tmpdir(), 'cutroom-bench-spawn-cache-'));
    const binDir = join(repoRoot, 'bin');
    try {
      writeFileSync(
        join(repoRoot, 'fixtures.manifest.yaml'),
        `fixtures_root_default: ${fixturesRoot}\n`,
      );
      mkdirSync(binDir, { recursive: true });
      writeFileSync(
        join(binDir, 'ffmpeg'),
        '#!/bin/sh\nfor arg in "$@"; do out="$arg"; done\n: > "$out"\n',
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
      expect(fixtures[0]?.path).toBe(join(cacheDir, 'talking-head-10s.mov'));
      // A missing reference transcript drops quality scoring, not the fixture.
      expect(fixtures[0]?.referenceTranscriptPath).toBeUndefined();
      expect(fixtures[1]?.path).toBe(join(cacheDir, 'synthetic', 'talking-head.mp4'));
      expect(fixtures[1]?.referenceMattePath).toBe(
        join(cacheDir, 'synthetic', 'talking-head-matte.mp4'),
      );
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(fixturesRoot, { recursive: true, force: true });
      rmSync(cacheDir, { recursive: true, force: true });
    }
  });

  it('records why a fixture cannot run instead of failing the bench', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'cutroom-bench-noroot-'));
    const fixturesRoot = mkdtempSync(join(tmpdir(), 'cutroom-bench-empty-root-'));
    const cacheDir = mkdtempSync(join(tmpdir(), 'cutroom-bench-empty-cache-'));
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
    const fixturesRoot = mkdtempSync(join(tmpdir(), 'cutroom-bench-adapter-root-'));
    try {
      const outcome = await benchCommand(
        {},
        {
          cwd: repoRoot,
          repoRoot,
          env: { CUTROOM_FIXTURES: fixturesRoot },
          locks: FAKE_LOCKS,
        },
      );
      expect(outcome.command).toBe('bench');
      expect(outcome.exitCode).toBe(0);
      expect(outcome.humanLines?.[0]).toBe('cutroom bench');
      const result = outcome.result as { reportPath: string; markdownPath: string };
      expect(existsSync(result.reportPath)).toBe(true);
      expect(existsSync(result.markdownPath)).toBe(true);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(fixturesRoot, { recursive: true, force: true });
    }
  });
});
