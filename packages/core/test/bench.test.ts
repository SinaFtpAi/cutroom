import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type {
  BenchEngineRunner,
  EngineSpec,
  LockHandle,
  Locks,
  ResolvedBenchFixture,
} from '../src/index.js';
import {
  extractTranscriptWords,
  lintPresetEngines,
  loadBenchReportFromDir,
  mergeBenchReports,
  parseBenchReport,
  qualityPasses,
  renderBenchMarkdown,
  resolveEngineChoice,
  runBench,
  validateBenchReport,
  wordErrorRate,
  wordsWithinRatio,
  writeBenchMarkdownFile,
  writeBenchReportFile,
} from '../src/index.js';

/**
 * Tests for `cutwright bench` core logic (task P8.02): sequential runs
 * under the machine locks, timing and quality recording, aggregation
 * into the canonical report entries task P8.01 resolution reads, and
 * the pure quality scorers. A fake engine pair proves the fastest
 * passing engine is chosen and a failing one is never chosen.
 */

/**
 * Builds one fake engine spec with a word-error-rate quality gate.
 *
 * @param node - Node kind name.
 * @param name - Engine name.
 * @param runtime - Runtime the engine runs under.
 * @returns One engine spec.
 */
function fakeEngine(
  node: string,
  name: string,
  runtime: EngineSpec['runtime'] = 'torch',
): EngineSpec {
  return {
    node,
    name,
    licence: 'MIT',
    devices: ['cpu'],
    runtime,
    quality: { metric: 'word_error_rate', threshold: 0.15, against: 'reference transcript' },
  };
}

/** Fake registry: slow-ok is the default, fast-ok passes fast, fast-failed is fastest. */
const FAKE_REGISTRY: readonly EngineSpec[] = [
  fakeEngine('transcribe', 'slow-ok'),
  fakeEngine('transcribe', 'fast-ok'),
  fakeEngine('transcribe', 'fast-failed'),
  fakeEngine('matte', 'mattehq'),
];

/** One resolved fixture every fake run executes against. */
const ONE_FIXTURE: readonly ResolvedBenchFixture[] = [
  { id: 'talking-head-10s', path: '/fixtures/talk.mov', durationSeconds: 10 },
];

/**
 * Builds a fake bench runner: fast-ok passes in 3 s of fake wall time,
 * fast-failed is faster but its quality value misses the threshold,
 * slow-ok passes slowly. Wall time is reported by the runner outcome
 * timing fields only through the measured duration, so the fake
 * instead returns quality values and the test drives aggregation
 * through a second fake with explicit timings.
 *
 * @returns The fake runner function.
 */
function fakeQualityRunner(): BenchEngineRunner {
  return (request) => {
    if (request.spec.name === 'fast-failed') {
      return Promise.resolve({ status: 'ok', qualityValue: 0.9, outputBytes: 10 });
    }
    return Promise.resolve({ status: 'ok', qualityValue: 0.05, outputBytes: 10 });
  };
}

/** Locks that count acquisitions and live holders for concurrency assertions. */
class CountingLocks implements Locks {
  heavyAcquisitions = 0;
  gpuAcquisitions = 0;
  liveHolders = 0;
  maxLiveHolders = 0;

  /**
   * Takes a fake lock handle.
   *
   * @returns The held lock.
   */
  take(): LockHandle {
    this.liveHolders += 1;
    this.maxLiveHolders = Math.max(this.maxLiveHolders, this.liveHolders);
    return {
      path: 'fake.lock',
      release: (): Promise<void> => {
        this.liveHolders -= 1;
        return Promise.resolve();
      },
    };
  }

  /**
   * Takes the fake heavy lock.
   *
   * @returns The held lock.
   */
  acquireHeavy(): Promise<LockHandle> {
    this.heavyAcquisitions += 1;
    return Promise.resolve(this.take());
  }

  /**
   * Takes the fake GPU lock.
   *
   * @returns The held lock.
   */
  acquireGpu(): Promise<LockHandle> {
    this.gpuAcquisitions += 1;
    return Promise.resolve(this.take());
  }

  /**
   * Takes a fake run lock.
   *
   * @returns The held lock.
   */
  acquireRunLock(): Promise<LockHandle> {
    return Promise.resolve(this.take());
  }
}

describe('qualityPasses', () => {
  it('treats word error rate as lower-is-better against its threshold', () => {
    expect(qualityPasses({ metric: 'word_error_rate', threshold: 0.15, against: 'ref' }, 0.1)).toBe(
      true,
    );
    expect(qualityPasses({ metric: 'word_error_rate', threshold: 0.15, against: 'ref' }, 0.2)).toBe(
      false,
    );
  });

  it('treats overlap scores as higher-is-better and missing values as failures', () => {
    expect(qualityPasses({ metric: 'alpha_iou', threshold: 0.9, against: 'ref' }, 0.95)).toBe(true);
    expect(qualityPasses({ metric: 'alpha_iou', threshold: 0.9, against: 'ref' }, 0.8)).toBe(false);
    expect(qualityPasses({ metric: 'alpha_iou', threshold: 0.9, against: 'ref' }, undefined)).toBe(
      false,
    );
  });

  it('treats a pixel error budget as lower-is-better', () => {
    expect(
      qualityPasses({ metric: 'head_centre_error_px', threshold: 12, against: 'ref' }, 5),
    ).toBe(true);
    expect(
      qualityPasses({ metric: 'head_centre_error_px', threshold: 12, against: 'ref' }, 40),
    ).toBe(false);
  });
});

describe('word scorers', () => {
  it('computes word error rate over word sequences', () => {
    expect(wordErrorRate(['a', 'b', 'c'], ['a', 'b', 'c'])).toBe(0);
    expect(wordErrorRate(['a', 'b', 'c', 'd'], ['a', 'x', 'c'])).toBe(0.5);
    expect(wordErrorRate([], [])).toBe(0);
    expect(wordErrorRate([], ['a'])).toBe(1);
  });

  it('computes the share of words timed within tolerance of the reference', () => {
    const reference = [
      { text: 'a', start: 1 },
      { text: 'b', start: 2 },
      { text: 'c', start: 3 },
    ];
    const candidate = [
      { text: 'a', start: 1.01 },
      { text: 'b', start: 2.2 },
      { text: 'x', start: 3 },
    ];
    expect(wordsWithinRatio(reference, candidate, 0.02)).toBeCloseTo(1 / 3);
  });
});

describe('runBench with a fake engine pair', () => {
  it('records timed runs, aggregates entries and never chooses the failing engine', async () => {
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-bench-core-'));
    try {
      // Wide separations (250 ms / 50 ms / 5 ms) keep the ranking
      // stable when the machine is busy: the measured walls are
      // real timers, so the fake engines must not race by 20 ms.
      const delays: Record<string, number> = {
        'slow-ok': 0.25,
        'fast-ok': 0.05,
        'fast-failed': 0.005,
      };
      const timedRunner: BenchEngineRunner = async (request) => {
        const delayMs = Math.round((delays[request.spec.name] ?? 0.01) * 1000);
        await new Promise((resolveDelay) => {
          setTimeout(resolveDelay, delayMs);
        });
        const outcome = await fakeQualityRunner()(request);
        return {
          ...outcome,
          cpuTimeSeconds: 0.5,
          peakRssMb: 128,
        };
      };
      const locks = new CountingLocks();
      const result = await runBench({
        registry: FAKE_REGISTRY,
        fixtures: ONE_FIXTURE,
        runner: timedRunner,
        locks,
        signal: new AbortController().signal,
        host: 'test-host--CPU',
        outDir: scratchDir,
        node: 'transcribe',
      });
      expect(result.findings).toEqual([]);
      expect(result.report.host).toBe('test-host--CPU');
      expect(result.report.runs).toHaveLength(3);
      for (const run of result.report.runs) {
        expect(run.wallTimeSeconds).toBeGreaterThan(0);
        expect(run.cpuTimeSeconds).toBe(0.5);
        expect(run.peakRssMb).toBe(128);
        expect(run.outputBytes).toBe(10);
      }
      const failedEntry = result.report.entries.find((entry) => entry.engine === 'fast-failed');
      const fastEntry = result.report.entries.find((entry) => entry.engine === 'fast-ok');
      expect(failedEntry?.qualityPass).toBe(false);
      expect(fastEntry?.qualityPass).toBe(true);
      expect(validateBenchReport(result.report)).toBe(true);

      const choice = resolveEngineChoice({
        node: 'transcribe',
        registry: FAKE_REGISTRY,
        bench: parseBenchReport(result.report),
        host: 'test-host--CPU',
      });
      expect(choice?.engine).toBe('fast-ok');
      expect(choice?.source).toBe('bench');

      // Every torch engine is heavy, and runs never overlap holders.
      expect(locks.heavyAcquisitions).toBe(3);
      expect(locks.maxLiveHolders).toBe(1);

      const markdown = renderBenchMarkdown(result.report);
      expect(markdown).toContain('fast-failed');
      expect(markdown).toContain('word_error_rate');
      expect(markdown).toContain('| transcribe |');
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  it('records an unavailable fixture as skipped runs without calling the runner', async () => {
    let runnerCalls = 0;
    const runner: BenchEngineRunner = () => {
      runnerCalls += 1;
      return Promise.resolve({ status: 'ok', qualityValue: 0.05 });
    };
    const result = await runBench({
      registry: FAKE_REGISTRY,
      fixtures: [{ id: 'missing-10s', durationSeconds: 10, unavailableReason: 'source missing' }],
      runner,
      signal: new AbortController().signal,
      host: 'test-host',
      outDir: '/unused-bench-out',
      node: 'transcribe',
      engine: 'fast-ok',
    });
    expect(runnerCalls).toBe(0);
    expect(result.report.runs[0]?.status).toBe('skipped');
    expect(result.report.runs[0]?.reason).toContain('source missing');
    // Nothing measured quality, so no verdict is recorded: a skipped
    // bench must not read as a failed quality check in preset lint.
    expect(result.report.entries[0]?.qualityPass).toBeUndefined();
    expect(result.report.entries[0]).not.toHaveProperty('qualityPass');
  });

  it('omits qualityPass for ok-but-unscored runs and never fails lint on a skipped-only report', async () => {
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-bench-unscored-'));
    try {
      const unscored = await runBench({
        registry: FAKE_REGISTRY,
        fixtures: ONE_FIXTURE,
        runner: () => Promise.resolve({ status: 'ok' as const, outputBytes: 5 }),
        locks: new CountingLocks(),
        signal: new AbortController().signal,
        host: 'test-host',
        outDir: scratchDir,
        node: 'transcribe',
        engine: 'fast-ok',
      });
      expect(unscored.report.entries[0]?.qualityPass).toBeUndefined();

      const skippedOnly = await runBench({
        registry: FAKE_REGISTRY,
        fixtures: [{ id: 'missing-10s', durationSeconds: 10, unavailableReason: 'source missing' }],
        runner: fakeQualityRunner(),
        signal: new AbortController().signal,
        host: 'test-host',
        outDir: '/unused-bench-out',
        node: 'transcribe',
      });
      const bench = parseBenchReport(skippedOnly.report);
      const findings = lintPresetEngines(
        { transcribe: { engine: 'fast-ok' } },
        { registry: FAKE_REGISTRY, bench, host: 'test-host' },
      );
      expect(findings.map((item) => item.code)).not.toContain('CR-E1212');
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  it('reads false only for a measured failure: a failed run beside a measured pass fails the entry', async () => {
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-bench-failedrun-'));
    try {
      const fixtures: readonly ResolvedBenchFixture[] = [
        { id: 'f1', path: '/a.mov', durationSeconds: 10 },
        { id: 'f2', path: '/b.mov', durationSeconds: 10 },
      ];
      const runner: BenchEngineRunner = (request) => {
        if (request.fixture.id === 'f2') {
          return Promise.reject(new Error('tool exploded'));
        }
        return Promise.resolve({ status: 'ok' as const, qualityValue: 0.05 });
      };
      const result = await runBench({
        registry: FAKE_REGISTRY,
        fixtures,
        runner,
        locks: new CountingLocks(),
        signal: new AbortController().signal,
        host: 'test-host',
        outDir: scratchDir,
        node: 'transcribe',
        engine: 'fast-ok',
      });
      expect(result.report.entries[0]?.qualityPass).toBe(false);
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  it('skips fixtures a node does not apply to without overturning a passing manifest result', async () => {
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-bench-apply-'));
    try {
      const fixtures: readonly ResolvedBenchFixture[] = [
        {
          id: 'talking-head-10s',
          path: '/fixtures/talk.mov',
          durationSeconds: 10,
          applicableNodes: ['transcribe', 'align', 'voice-clean'],
        },
        {
          id: 'synthetic-talking-head',
          path: '/cache/synthetic/talking-head.mp4',
          durationSeconds: 2,
          applicableNodes: ['matte', 'head-track'],
        },
      ];
      const calledOn: string[] = [];
      const runner: BenchEngineRunner = (request) => {
        calledOn.push(request.fixture.id);
        // The synthetic clip has no audio stream; an audio engine run
        // there would fail, which is exactly what applicability prevents.
        return Promise.resolve(
          request.fixture.id === 'synthetic-talking-head'
            ? { status: 'failed' as const, reason: 'no audio stream' }
            : { status: 'ok' as const, qualityValue: 0.05 },
        );
      };
      const result = await runBench({
        registry: FAKE_REGISTRY,
        fixtures,
        runner,
        locks: new CountingLocks(),
        signal: new AbortController().signal,
        host: 'test-host',
        outDir: scratchDir,
        node: 'transcribe',
        engine: 'fast-ok',
      });
      expect(calledOn).toEqual(['talking-head-10s']);
      const syntheticRun = result.report.runs.find(
        (run) => run.fixture === 'synthetic-talking-head',
      );
      expect(syntheticRun?.status).toBe('skipped');
      expect(syntheticRun?.reason).toContain('does not apply');
      expect(result.report.entries[0]?.qualityPass).toBe(true);
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  it('measures fallback CPU seconds on the wall-time scale for a busy runner', async () => {
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-bench-cpu-'));
    try {
      const busyRunner: BenchEngineRunner = () => {
        const deadline = Date.now() + 250;
        let sink = 0;
        while (Date.now() < deadline) {
          sink += Math.sqrt(sink + 1);
        }
        // No cpuTimeSeconds override: the orchestrator fallback must
        // land near the 250 ms wall time, not near 250 seconds.
        return Promise.resolve({
          status: 'ok' as const,
          qualityValue: 0.05,
          outputBytes: sink >= 0 ? 1 : 0,
        });
      };
      const result = await runBench({
        registry: FAKE_REGISTRY,
        fixtures: ONE_FIXTURE,
        runner: busyRunner,
        locks: new CountingLocks(),
        signal: new AbortController().signal,
        host: 'test-host',
        outDir: scratchDir,
        node: 'transcribe',
        engine: 'fast-ok',
      });
      const run = result.report.runs[0];
      expect(run?.wallTimeSeconds).toBeGreaterThan(0.2);
      expect(run?.cpuTimeSeconds).toBeGreaterThan(0.05);
      expect(run?.cpuTimeSeconds).toBeLessThan(2);
      expect(run?.cpuTimeSeconds ?? 0).toBeLessThan((run?.wallTimeSeconds ?? 0) * 4 + 0.5);
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  it('records a throwing runner as a failed run and keeps the bench going', async () => {
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-bench-throw-'));
    try {
      const runner: BenchEngineRunner = (request) => {
        if (request.spec.name === 'fast-failed') {
          return Promise.reject(new Error('tool exploded'));
        }
        return Promise.resolve({ status: 'ok', qualityValue: 0.05 });
      };
      const result = await runBench({
        registry: FAKE_REGISTRY,
        fixtures: ONE_FIXTURE,
        runner,
        locks: new CountingLocks(),
        signal: new AbortController().signal,
        host: 'test-host',
        outDir: scratchDir,
        node: 'transcribe',
      });
      const failedRun = result.report.runs.find((run) => run.engine === 'fast-failed');
      expect(failedRun?.status).toBe('failed');
      expect(failedRun?.reason).toContain('tool exploded');
      expect(result.report.entries).toHaveLength(3);
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  it('reports unknown node, engine and fixture filters as findings', async () => {
    const baseOptions = {
      registry: FAKE_REGISTRY,
      fixtures: ONE_FIXTURE,
      runner: fakeQualityRunner(),
      signal: new AbortController().signal,
      host: 'test-host',
      outDir: '/unused-bench-out',
    };
    const unknownNode = await runBench({ ...baseOptions, node: 'no-such-node' });
    expect(unknownNode.findings.map((item) => item.code)).toContain('CR-E8001');
    expect(unknownNode.report.entries).toEqual([]);
    const unknownEngine = await runBench({ ...baseOptions, node: 'transcribe', engine: 'nope' });
    expect(unknownEngine.findings.map((item) => item.code)).toContain('CR-E8001');
    const unknownFixture = await runBench({ ...baseOptions, fixtureId: 'nope' });
    expect(unknownFixture.findings.map((item) => item.code)).toContain('CR-E8001');
  });

  it('aggregates the worst measured quality across fixtures', async () => {
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-bench-agg-'));
    try {
      const fixtures: readonly ResolvedBenchFixture[] = [
        { id: 'f1', path: '/a.mov', durationSeconds: 10 },
        { id: 'f2', path: '/b.mov', durationSeconds: 60 },
      ];
      const runner: BenchEngineRunner = (request) =>
        Promise.resolve({
          status: 'ok' as const,
          qualityValue: request.fixture.id === 'f1' ? 0.05 : 0.1,
          outputBytes: 7,
        });
      const result = await runBench({
        registry: FAKE_REGISTRY,
        fixtures,
        runner,
        locks: new CountingLocks(),
        signal: new AbortController().signal,
        host: 'test-host',
        outDir: scratchDir,
        node: 'transcribe',
        engine: 'fast-ok',
      });
      const entry = result.report.entries[0];
      expect(entry?.qualityValue).toBe(0.1);
      expect(entry?.outputBytes).toBe(14);
      expect(entry?.fixtureIds).toEqual(['f1', 'f2']);
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });
});

describe('extractTranscriptWords', () => {
  it('reads flat words and segment words, dropping unusable entries', () => {
    expect(
      extractTranscriptWords({
        words: [{ text: 'a', start: 1 }, { text: '' }, { start: 2 }, { text: 'b' }],
      }),
    ).toEqual([
      { text: 'a', start: 1 },
      { text: 'b', start: 0 },
    ]);
    expect(
      extractTranscriptWords({
        segments: [{ words: [{ text: 'c', start: 3 }] }, { words: 'nope' }, 'plain'],
      }),
    ).toEqual([{ text: 'c', start: 3 }]);
    expect(extractTranscriptWords(null)).toEqual([]);
    expect(extractTranscriptWords({ segments: [] })).toEqual([]);
  });
});

describe('runBench measurements and guards', () => {
  it('holds the GPU lock for a cuda-only engine and sums outputPaths sizes', async () => {
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-bench-gpu-'));
    try {
      const firstOutput = join(scratchDir, 'first.wav');
      const secondOutput = join(scratchDir, 'second.wav');
      writeFileSync(firstOutput, '12345');
      writeFileSync(secondOutput, '123');
      const cudaSpec: EngineSpec = {
        ...fakeEngine('transcribe', 'cuda-only'),
        devices: ['cuda'],
      };
      const locks = new CountingLocks();
      const result = await runBench({
        registry: [cudaSpec],
        fixtures: ONE_FIXTURE,
        runner: () =>
          Promise.resolve({
            status: 'ok',
            qualityValue: 0.05,
            outputPaths: [firstOutput, secondOutput, join(scratchDir, 'gone.wav')],
          }),
        locks,
        signal: new AbortController().signal,
        host: 'test-host',
        outDir: scratchDir,
      });
      expect(result.report.runs[0]?.device).toBe('cuda');
      expect(result.report.runs[0]?.outputBytes).toBe(8);
      expect(locks.gpuAcquisitions).toBe(1);
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });

  it('stops at an already aborted signal with the interruption finding', async () => {
    const controller = new AbortController();
    controller.abort('user interrupt');
    let runnerCalls = 0;
    const result = await runBench({
      registry: FAKE_REGISTRY,
      fixtures: ONE_FIXTURE,
      runner: () => {
        runnerCalls += 1;
        return Promise.resolve({ status: 'ok' });
      },
      signal: controller.signal,
      host: 'test-host',
      outDir: '/unused-bench-out',
      node: 'transcribe',
    });
    expect(runnerCalls).toBe(0);
    expect(result.report.runs).toEqual([]);
    expect(result.findings.map((item) => item.code)).toContain('CR-E4306');
  });
});

describe('writeBenchReportFile', () => {
  it('writes bench/<host>.json atomically and reads back through the P8.01 loader', async () => {
    const benchDir = mkdtempSync(join(tmpdir(), 'cutwright-bench-write-'));
    try {
      const report = {
        host: 'test-host--CPU 3000',
        generatedAt: '2026-12-14T00:00:00.000Z',
        entries: [
          {
            node: 'transcribe',
            engine: 'fast-ok',
            device: 'cpu' as const,
            qualityPass: true,
            qualityMetric: 'word_error_rate',
            qualityValue: 0.05,
            wallTimeSeconds: 3,
          },
        ],
        runs: [],
      };
      const writtenPath = await writeBenchReportFile(benchDir, report);
      expect(writtenPath.endsWith('.json')).toBe(true);
      const parsed: unknown = JSON.parse(readFileSync(writtenPath, 'utf8'));
      expect(validateBenchReport(parsed)).toBe(true);
      const loaded = loadBenchReportFromDir(benchDir, 'test-host--CPU 3000');
      expect(loaded?.entries[0]?.engine).toBe('fast-ok');
      expect(loaded?.entries[0]?.qualityPass).toBe(true);
      writeFileSync(join(benchDir, 'leftover.tmp'), 'x');
    } finally {
      rmSync(benchDir, { recursive: true, force: true });
    }
  });

  it('refuses a report that fails the bench schema with the registered code', async () => {
    const benchDir = mkdtempSync(join(tmpdir(), 'cutwright-bench-invalid-'));
    try {
      let thrownCode: string | undefined;
      try {
        await writeBenchReportFile(benchDir, {
          host: 'h',
          entries: [{ node: 'x', engine: 'y', wallTimeSeconds: -1 }],
          runs: [],
        });
      } catch (error) {
        thrownCode = (error as { finding?: { code?: string } }).finding?.code;
      }
      expect(thrownCode).toBe('CR-E9220');
    } finally {
      rmSync(benchDir, { recursive: true, force: true });
    }
  });
});

describe('mergeBenchReports', () => {
  it('replaces only the benched combos and keeps other nodes entries and runs', () => {
    const existing = {
      host: 'test-host',
      generatedAt: '2026-01-01T00:00:00.000Z',
      entries: [
        { node: 'matte', engine: 'mattehq', device: 'cpu' as const, qualityPass: true },
        { node: 'transcribe', engine: 'taraneh', device: 'cpu' as const, qualityPass: false },
      ],
      runs: [
        {
          node: 'matte',
          engine: 'mattehq',
          device: 'cpu' as const,
          fixture: 'synthetic-talking-head',
          status: 'ok' as const,
        },
        {
          node: 'transcribe',
          engine: 'taraneh',
          device: 'cpu' as const,
          fixture: 'talking-head-10s',
          status: 'failed' as const,
        },
      ],
    };
    const next = {
      host: 'test-host',
      generatedAt: '2026-12-14T00:00:00.000Z',
      entries: [
        { node: 'transcribe', engine: 'taraneh', device: 'cpu' as const, qualityPass: true },
      ],
      runs: [
        {
          node: 'transcribe',
          engine: 'taraneh',
          device: 'cpu' as const,
          fixture: 'talking-head-10s',
          status: 'ok' as const,
        },
      ],
    };
    const merged = mergeBenchReports(existing, next);
    expect(merged.generatedAt).toBe('2026-12-14T00:00:00.000Z');
    expect(merged.entries.map((entry) => `${entry.node}/${entry.engine}`)).toEqual([
      'matte/mattehq',
      'transcribe/taraneh',
    ]);
    expect(merged.entries.find((entry) => entry.node === 'transcribe')?.qualityPass).toBe(true);
    expect(merged.runs.map((run) => `${run.node}:${run.status}`)).toEqual([
      'matte:ok',
      'transcribe:ok',
    ]);
  });
});

describe('writeBenchMarkdownFile', () => {
  it('writes the table beside the JSON report and names unmeasured fields', async () => {
    const benchDir = mkdtempSync(join(tmpdir(), 'cutwright-bench-md-'));
    try {
      const writtenPath = await writeBenchMarkdownFile(benchDir, {
        host: 'test-host--CPU 3000',
        generatedAt: '2026-12-14T00:00:00.000Z',
        entries: [],
        runs: [
          {
            node: 'transcribe',
            engine: 'taraneh',
            device: 'cpu',
            fixture: 'talking-head-10s',
            status: 'ok',
            qualityMetric: 'word_error_rate',
            qualityValue: 0.05,
            qualityPass: true,
          },
          {
            node: 'matte',
            engine: 'mattehq',
            fixture: 'synthetic-talking-head',
            status: 'skipped',
            reason: 'env not synced',
          },
        ],
      });
      expect(writtenPath.endsWith('.md')).toBe(true);
      const markdown = readFileSync(writtenPath, 'utf8');
      expect(markdown).toContain('| transcribe | taraneh |');
      expect(markdown).toContain('word_error_rate=0.05');
      expect(markdown).toContain('skipped (env not synced)');
      expect(markdown).toContain('| matte | mattehq | - |');
    } finally {
      rmSync(benchDir, { recursive: true, force: true });
    }
  });

  it('throws the bench IO code when the Markdown folder cannot be created', async () => {
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutwright-bench-md-fail-'));
    try {
      const blockedPath = join(scratchDir, 'not-a-folder');
      writeFileSync(blockedPath, 'plain file');
      let thrownCode: string | undefined;
      try {
        await writeBenchMarkdownFile(blockedPath, {
          host: 'h',
          entries: [],
          runs: [],
        });
      } catch (error) {
        thrownCode = (error as { finding?: { code?: string } }).finding?.code;
      }
      expect(thrownCode).toBe('CR-E9221');
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });
});
