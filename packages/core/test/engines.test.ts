import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, hostname, tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { BenchReport, EngineSpec } from '../src/index.js';
import {
  ENGINE_REGISTRY,
  benchHostKey,
  defaultDeviceForEngine,
  defaultEngineForNode,
  enginesForNode,
  findEngine,
  listEngineChoices,
  loadBenchReportFromDir,
  parseBenchReport,
  plannedNodeKinds,
  resolveEngineChoice,
} from '../src/index.js';

/**
 * Tests for the engine registry (task P8.01, architecture section 15):
 * every section 5 node kind has an entry, the first entry per node is
 * the registry default, `device: auto` reads a bench report for this
 * host when one is present and falls back to the registry default
 * otherwise, and a bench-failed engine is never chosen from bench.
 */

/**
 * Builds one fake registry entry for resolution tests, so bench and
 * device rules are pinned without depending on registry contents.
 *
 * @param node - Node kind name.
 * @param name - Engine name.
 * @param devices - Devices the engine supports.
 * @returns One engine spec.
 */
function fakeEngine(node: string, name: string, devices: EngineSpec['devices']): EngineSpec {
  return {
    node,
    name,
    licence: 'MIT',
    devices,
    runtime: 'torch',
    quality: { metric: 'test_score', threshold: 1, against: 'test fixture' },
  };
}

/** Fake two-engine registry: the first engine per node is the default. */
const FAKE_REGISTRY: readonly EngineSpec[] = [
  fakeEngine('transcribe', 'slow-ok', ['cuda', 'cpu']),
  fakeEngine('transcribe', 'fast-ok', ['cpu']),
  fakeEngine('transcribe', 'fast-failed', ['cpu']),
  fakeEngine('matte', 'mattehq', ['cpu', 'cuda']),
];

/**
 * Builds one bench report for the fake registry on one host key.
 *
 * @returns The bench report: fast-ok is fastest passing, fast-failed
 *   is faster but failed its quality check.
 */
function fakeBench(): BenchReport {
  return {
    host: 'test-host',
    entries: [
      {
        node: 'transcribe',
        engine: 'slow-ok',
        device: 'cuda',
        qualityPass: true,
        wallTimeSeconds: 10,
      },
      {
        node: 'transcribe',
        engine: 'fast-ok',
        device: 'cpu',
        qualityPass: true,
        wallTimeSeconds: 3,
      },
      {
        node: 'transcribe',
        engine: 'fast-failed',
        device: 'cpu',
        qualityPass: false,
        wallTimeSeconds: 1,
      },
    ],
  };
}

describe('ENGINE_REGISTRY coverage', () => {
  it('has an entry for every architecture section 5 node kind', () => {
    const registryNodes = new Set(ENGINE_REGISTRY.map((spec) => spec.node));
    for (const kind of plannedNodeKinds) {
      expect(registryNodes.has(kind.kind), kind.kind).toBe(true);
    }
  });

  it('has entries for the segment and depth tools', () => {
    expect(findEngine('segment', 'sam2.1-large')?.licence).toBe('Apache-2.0');
    expect(findEngine('depth', 'video-depth-anything-small')?.licence).toBe('Apache-2.0');
    expect(findEngine('matte', 'mattehq')?.licence).toBe('MIT');
    expect(findEngine('transcribe', 'taraneh')).toBeDefined();
    expect(findEngine('align', 'wav2vec2-persian-ctc')?.licence).toBe('Apache-2.0');
    expect(findEngine('voice-clean', 'deepfilternet')?.runtime).toBe('torch');
    expect(findEngine('voice-enhance', 'mossformer2')?.licence).toBe('Apache-2.0');
  });

  it('registers taraneh-ct2-int8 as the MIT cpu-only ctranslate2 transcribe engine', () => {
    // Task P8.04: deleting or relicensing this entry must fail here,
    // not pass silently through the generic registry shape checks.
    const spec = findEngine('transcribe', 'taraneh-ct2-int8');
    expect(spec).toBeDefined();
    expect(spec?.licence).toBe('MIT');
    expect(spec?.devices).toEqual(['cpu']);
    expect(spec?.runtime).toBe('ctranslate2');
  });

  it('never registers a banned engine', () => {
    const names = ENGINE_REGISTRY.map((spec) => `${spec.node}:${spec.name}`);
    expect(names.some((entry) => entry.includes('rvm'))).toBe(false);
    expect(names.some((entry) => entry.includes('modnet'))).toBe(false);
    expect(names.some((entry) => entry.includes('mmaudio'))).toBe(false);
  });

  it('gives every entry the frozen section 15 shape with a usable quality spec', () => {
    for (const spec of ENGINE_REGISTRY) {
      expect(Object.keys(spec).sort()).toEqual([
        'devices',
        'licence',
        'name',
        'node',
        'quality',
        'runtime',
      ]);
      expect(spec.node.trim()).not.toBe('');
      expect(spec.name.trim()).not.toBe('');
      expect(spec.licence.trim()).not.toBe('');
      expect(spec.devices.length).toBeGreaterThan(0);
      expect(spec.quality.metric.trim()).not.toBe('');
      expect(Number.isFinite(spec.quality.threshold)).toBe(true);
      expect(spec.quality.against.trim()).not.toBe('');
    }
  });

  it('does not register the same node and engine twice', () => {
    const seen = new Set<string>();
    for (const spec of ENGINE_REGISTRY) {
      const key = `${spec.node}:${spec.name}`;
      expect(seen.has(key), key).toBe(false);
      seen.add(key);
    }
  });

  it('keeps current engines first so the first entry per node is the default', () => {
    expect(defaultEngineForNode('transcribe')?.name).toBe('taraneh');
    expect(defaultEngineForNode('matte')?.name).toBe('mattehq');
    expect(defaultEngineForNode('voice-clean')?.name).toBe('deepfilternet');
    // Task P8.11: bench records both voice tools, so each keeps a
    // registry default with the shared voice quality gate the bench
    // scores against (snr_improvement_db at least 5 dB).
    expect(defaultEngineForNode('voice-enhance')?.name).toBe('mossformer2');
    expect(findEngine('voice-enhance', 'mossformer2')?.quality).toEqual({
      metric: 'snr_improvement_db',
      threshold: 5,
      against: 'noisy speech fixture',
    });
    expect(enginesForNode('transcribe')[0]?.name).toBe('taraneh');
    expect(defaultEngineForNode('no-such-node')).toBeUndefined();
  });

  it('prefers the cpu device as the registry default device', () => {
    expect(defaultDeviceForEngine(fakeEngine('x', 'y', ['cuda', 'cpu']))).toBe('cpu');
    expect(defaultDeviceForEngine(fakeEngine('x', 'y', ['cuda']))).toBe('cuda');
  });
});

describe('resolveEngineChoice', () => {
  it('uses the preset engine and device when both are set', () => {
    const choice = resolveEngineChoice({
      node: 'matte',
      engine: 'mattehq',
      device: 'cuda',
      registry: FAKE_REGISTRY,
    });
    expect(choice?.engine).toBe('mattehq');
    expect(choice?.device).toBe('cuda');
    expect(choice?.runtime).toBe('torch');
    expect(choice?.source).toBe('preset');
    expect(choice?.reason).toContain('preset');
  });

  it('reads the device from a passing bench entry for device auto', () => {
    const choice = resolveEngineChoice({
      node: 'transcribe',
      engine: 'slow-ok',
      device: 'auto',
      registry: FAKE_REGISTRY,
      bench: fakeBench(),
      host: 'test-host',
    });
    expect(choice?.engine).toBe('slow-ok');
    expect(choice?.device).toBe('cuda');
    expect(choice?.source).toBe('bench');
    expect(choice?.reason).toContain('bench');
  });

  it('falls back to the registry default device for device auto without bench', () => {
    const choice = resolveEngineChoice({
      node: 'transcribe',
      engine: 'slow-ok',
      device: 'auto',
      registry: FAKE_REGISTRY,
    });
    expect(choice?.device).toBe('cpu');
    expect(choice?.reason).toContain('registry default device');
  });

  it('ignores a bench report from another host', () => {
    const choice = resolveEngineChoice({
      node: 'transcribe',
      engine: 'slow-ok',
      device: 'auto',
      registry: FAKE_REGISTRY,
      bench: fakeBench(),
      host: 'another-host',
    });
    expect(choice?.device).toBe('cpu');
    expect(choice?.source).toBe('preset');
  });

  it('chooses the fastest passing bench engine when no engine is preset', () => {
    const choice = resolveEngineChoice({
      node: 'transcribe',
      registry: FAKE_REGISTRY,
      bench: fakeBench(),
      host: 'test-host',
    });
    expect(choice?.engine).toBe('fast-ok');
    expect(choice?.device).toBe('cpu');
    expect(choice?.source).toBe('bench');
  });

  it('never chooses a bench-failed engine and falls back to the registry default', () => {
    const bench: BenchReport = {
      host: 'test-host',
      entries: [
        { node: 'transcribe', engine: 'fast-failed', qualityPass: false, wallTimeSeconds: 1 },
      ],
    };
    const choice = resolveEngineChoice({
      node: 'transcribe',
      registry: FAKE_REGISTRY,
      bench,
      host: 'test-host',
    });
    expect(choice?.engine).toBe('slow-ok');
    expect(choice?.source).toBe('registry-default');
  });

  it('uses the registry default engine and device with no preset and no bench', () => {
    const choice = resolveEngineChoice({ node: 'matte', registry: FAKE_REGISTRY });
    expect(choice?.engine).toBe('mattehq');
    expect(choice?.device).toBe('cpu');
    expect(choice?.source).toBe('registry-default');
    expect(choice?.reason).toContain('registry default');
  });

  it('falls back to the default device when the preset device is unsupported', () => {
    const choice = resolveEngineChoice({
      node: 'transcribe',
      engine: 'fast-ok',
      device: 'cuda',
      registry: FAKE_REGISTRY,
    });
    // fast-ok is cpu-only in the fake registry, so cuda cannot be honoured.
    expect(choice?.device).toBe('cpu');
    expect(choice?.reason).toContain('not supported');
  });

  it('returns undefined for an unknown engine or node', () => {
    expect(
      resolveEngineChoice({ node: 'transcribe', engine: 'nope', registry: FAKE_REGISTRY }),
    ).toBeUndefined();
    expect(resolveEngineChoice({ node: 'nope', registry: FAKE_REGISTRY })).toBeUndefined();
  });

  it('lists one choice per registry node for doctor', () => {
    const choices = listEngineChoices({ registry: FAKE_REGISTRY });
    expect(choices.map((choice) => choice.node)).toEqual(['matte', 'transcribe']);
    for (const choice of choices) {
      expect(choice.engine.trim()).not.toBe('');
      expect(['cpu', 'cuda', 'openvino']).toContain(choice.device);
      expect(choice.reason.trim()).not.toBe('');
    }
  });
});

describe('parseBenchReport', () => {
  it('parses the canonical host report shape', () => {
    const parsed = parseBenchReport({
      host: 'test-host',
      generatedAt: '2026-12-14T00:00:00Z',
      entries: [
        {
          node: 'transcribe',
          engine: 'fast-ok',
          device: 'cpu',
          qualityPass: true,
          wallTimeSeconds: 3,
        },
      ],
    });
    expect(parsed?.host).toBe('test-host');
    expect(parsed?.entries).toHaveLength(1);
    expect(parsed?.entries[0]?.qualityPass).toBe(true);
  });

  it('reads the input frame count a per-frame cost estimate divides by', () => {
    const parsed = parseBenchReport({
      host: 'test-host',
      entries: [
        {
          node: 'depth',
          engine: 'vda-small',
          device: 'cpu',
          qualityPass: true,
          inputFrames: 300,
          wallTimeSeconds: 60,
        },
      ],
    });
    expect(parsed?.entries[0]?.inputFrames).toBe(300);
  });

  it('accepts the passed alias and normalizes it to qualityPass', () => {
    const parsed = parseBenchReport({
      host: 'test-host',
      results: [{ node: 'transcribe', engine: 'fast-ok', passed: false }],
    });
    expect(parsed?.entries[0]?.qualityPass).toBe(false);
  });

  it('rejects shapes that carry no usable entries', () => {
    expect(parseBenchReport(null)).toBeUndefined();
    expect(parseBenchReport('bench')).toBeUndefined();
    expect(parseBenchReport({ host: 'x' })).toBeUndefined();
    expect(parseBenchReport({ entries: [{ node: 'transcribe' }] })).toBeUndefined();
  });
});

describe('benchHostKey', () => {
  it('joins the trimmed hostname and CPU model with a double dash', () => {
    expect(benchHostKey('  my-host ', '  My CPU 3000 ')).toBe('my-host--My CPU 3000');
  });

  it('drops an empty part and never returns an empty key', () => {
    expect(benchHostKey('my-host', '')).toBe('my-host');
    expect(benchHostKey('', 'My CPU')).toBe('My CPU');
    expect(benchHostKey('', '')).toBe('unknown-host');
  });

  it('reads this machine hostname and CPU model by default', () => {
    expect(benchHostKey()).toBe(benchHostKey(hostname(), cpus()[0]?.model ?? ''));
    expect(benchHostKey()).toContain(hostname());
  });
});

describe('loadBenchReportFromDir', () => {
  it('reads the first usable bench report in the folder and skips corrupt files', () => {
    const benchDir = mkdtempSync(join(tmpdir(), 'cutwright-bench-'));
    try {
      writeFileSync(join(benchDir, 'a-corrupt.json'), 'not json\n');
      writeFileSync(
        join(benchDir, 'b-host.json'),
        JSON.stringify({
          host: 'test-host',
          entries: [{ node: 'transcribe', engine: 'whisper', qualityPass: true }],
        }),
      );
      const report = loadBenchReportFromDir(benchDir);
      expect(report?.host).toBe('test-host');
      expect(report?.entries[0]?.engine).toBe('whisper');
    } finally {
      rmSync(benchDir, { recursive: true, force: true });
    }
  });

  it('skips a bench file for another host when a host is named', () => {
    const benchDir = mkdtempSync(join(tmpdir(), 'cutwright-bench-host-'));
    try {
      // Sorted first, so the old first-file pick would take this one.
      writeFileSync(
        join(benchDir, 'a-other-host.json'),
        JSON.stringify({
          host: 'other-host',
          entries: [{ node: 'transcribe', engine: 'whisper', qualityPass: true }],
        }),
      );
      writeFileSync(
        join(benchDir, 'b-this-host.json'),
        JSON.stringify({
          host: 'this-host',
          entries: [{ node: 'transcribe', engine: 'taraneh', qualityPass: true }],
        }),
      );
      const report = loadBenchReportFromDir(benchDir, 'this-host');
      expect(report?.host).toBe('this-host');
      expect(report?.entries[0]?.engine).toBe('taraneh');
      expect(loadBenchReportFromDir(benchDir, 'missing-host')).toBeUndefined();
    } finally {
      rmSync(benchDir, { recursive: true, force: true });
    }
  });

  it('reads undefined when the bench folder is missing or holds no usable report', () => {
    expect(loadBenchReportFromDir('/nonexistent-cutwright-bench-dir')).toBeUndefined();
    const benchDir = mkdtempSync(join(tmpdir(), 'cutwright-bench-empty-'));
    try {
      writeFileSync(join(benchDir, 'empty.json'), '{}\n');
      expect(loadBenchReportFromDir(benchDir)).toBeUndefined();
    } finally {
      rmSync(benchDir, { recursive: true, force: true });
    }
  });
});
