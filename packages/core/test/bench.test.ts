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
  loadBenchReportFromDir,
  parseBenchReport,
  qualityPasses,
  renderBenchMarkdown,
  resolveEngineChoice,
  runBench,
  validateBenchReport,
  wordErrorRate,
  wordsWithinRatio,
  writeBenchReportFile,
} from '../src/index.js';

/**
 * Tests for `cutroom bench` core logic (task P8.02): sequential runs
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
  return async (request) => {
    if (request.spec.name === 'fast-failed') {
      return { status: 'ok', qualityValue: 0.9, outputBytes: 10 };
    }
    return { status: 'ok', qualityValue: 0.05, outputBytes: 10 };
  };
}

/** Locks that count acquisitions and live holders for concurrency assertions. */
class CountingLocks implements Locks {
  heavyAcquisitions = 0;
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
      release: async (): Promise<void> => {
        this.liveHolders -= 1;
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
    expect(
      qualityPasses({ metric: 'word_error_rate', threshold: 0.15, against: 'ref' }, 0.2),
    ).toBe(false);
  });

  it('treats overlap scores as higher-is-better and missing values as failures', () => {
    expect(qualityPasses({ metric: 'alpha_iou', threshold: 0.9, against: 'ref' }, 0.95)).toBe(
      true,
    );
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
    const scratchDir = mkdtempSync(join(tmpdir(), 'cutroom-bench-core-'));
    try {
      const delays: Record<string, number> = {
        'slow-ok': 0.03,
        'fast-ok': 0.01,
        'fast-failed': 0.001,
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
    const runner: BenchEngineRunner = async () => {
      runnerCalls += 1;
      return { status: 'ok', qualityValue: 0.05 };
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
    expect(result.report.entries[0]?.qualityPass).toBe(false);
  });

  it('records a throwing runner as a failed run and keeps the bench going', async () => {
    const runner: BenchEngineRunner = async (request) => {
      if (request.spec.name === 'fast-failed') {
        throw new Error('tool exploded');
      }
      return { status: 'ok', qualityValue: 0.05 };
    };
    const result = await runBench({
      registry: FAKE_REGISTRY,
      fixtures: ONE_FIXTURE,
      runner,
      signal: new AbortController().signal,
      host: 'test-host',
      outDir: '/unused-bench-out',
      node: 'transcribe',
    });
    const failedRun = result.report.runs.find((run) => run.engine === 'fast-failed');
    expect(failedRun?.status).toBe('failed');
    expect(failedRun?.reason).toContain('tool exploded');
    expect(result.report.entries).toHaveLength(3);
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
    const fixtures: readonly ResolvedBenchFixture[] = [
      { id: 'f1', path: '/a.mov', durationSeconds: 10 },
      { id: 'f2', path: '/b.mov', durationSeconds: 60 },
    ];
    const runner: BenchEngineRunner = async (request) => ({
      status: 'ok',
      qualityValue: request.fixture.id === 'f1' ? 0.05 : 0.1,
      outputBytes: 7,
    });
    const result = await runBench({
      registry: FAKE_REGISTRY,
      fixtures,
      runner,
      signal: new AbortController().signal,
      host: 'test-host',
      outDir: '/unused-bench-out',
      node: 'transcribe',
      engine: 'fast-ok',
    });
    const entry = result.report.entries[0];
    expect(entry?.qualityValue).toBe(0.1);
    expect(entry?.outputBytes).toBe(14);
    expect(entry?.fixtureIds).toEqual(['f1', 'f2']);
  });
});

describe('writeBenchReportFile', () => {
  it('writes bench/<host>.json atomically and reads back through the P8.01 loader', async () => {
    const benchDir = mkdtempSync(join(tmpdir(), 'cutroom-bench-write-'));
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
    const benchDir = mkdtempSync(join(tmpdir(), 'cutroom-bench-invalid-'));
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
