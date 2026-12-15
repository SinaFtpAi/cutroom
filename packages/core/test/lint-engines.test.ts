import { describe, expect, it } from 'vitest';

import type { BenchReport, EngineSpec } from '../src/index.js';
import { lintPresetEngines } from '../src/index.js';

/**
 * Tests for the preset engine lint (task P8.01): unknown engine with a
 * did-you-mean suggestion, an engine whose licence is outside the
 * allow list, an engine whose last bench quality check failed on this
 * host, plus the unknown-node and unsupported-device guards that keep
 * a typo in `nodes.<kind>` from being silently ignored.
 */

/**
 * Builds one fake registry entry for lint tests.
 *
 * @param node - Node kind name.
 * @param name - Engine name.
 * @param licence - Licence string the lint must judge.
 * @param devices - Devices the engine supports.
 * @returns One engine spec.
 */
function fakeEngine(
  node: string,
  name: string,
  licence: string,
  devices: EngineSpec['devices'] = ['cpu'],
): EngineSpec {
  return {
    node,
    name,
    licence,
    devices,
    runtime: 'torch',
    quality: { metric: 'test_score', threshold: 1, against: 'test fixture' },
  };
}

/** Fake registry: one allowed engine, one banned-licence engine. */
const FAKE_REGISTRY: readonly EngineSpec[] = [
  fakeEngine('transcribe', 'taraneh', 'MIT', ['cpu', 'cuda']),
  fakeEngine('matte', 'mattehq', 'MIT', ['cpu', 'cuda']),
  fakeEngine('matte', 'rvm-lookalike', 'GPL-3.0', ['cpu']),
];

/** Fixture file name stamped on every lint finding location. */
const FIXTURE_FILE = 'presets/demo/reel.yaml';

describe('lintPresetEngines', () => {
  it('passes a clean selection with no findings', () => {
    const findings = lintPresetEngines(
      {
        transcribe: { engine: 'taraneh', device: 'auto' },
        matte: { engine: 'mattehq', device: 'cpu', keyframe_every: 3 },
      },
      { registry: FAKE_REGISTRY, allowedLicences: ['MIT'], file: FIXTURE_FILE },
    );
    expect(findings).toEqual([]);
  });

  it('passes when no nodes key is set', () => {
    expect(lintPresetEngines(undefined, { registry: FAKE_REGISTRY })).toEqual([]);
    expect(lintPresetEngines({}, { registry: FAKE_REGISTRY })).toEqual([]);
  });

  it('reports an unknown engine with a did-you-mean suggestion', () => {
    const findings = lintPresetEngines(
      { transcribe: { engine: 'tarane' } },
      { registry: FAKE_REGISTRY, allowedLicences: ['MIT'], file: FIXTURE_FILE },
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe('CR-E1210');
    expect(findings[0]?.severity).toBe('error');
    expect(findings[0]?.hint).toContain('taraneh');
    expect(findings[0]?.location?.keyPath).toBe('nodes.transcribe.engine');
    expect(findings[0]?.location?.file).toBe(FIXTURE_FILE);
    expect(findings[0]?.data?.suggestions).toContain('taraneh');
  });

  it('reports an engine whose licence is not in the allow list', () => {
    const findings = lintPresetEngines(
      { matte: { engine: 'rvm-lookalike' } },
      { registry: FAKE_REGISTRY, allowedLicences: ['MIT', 'Apache-2.0'], file: FIXTURE_FILE },
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe('CR-E1211');
    expect(findings[0]?.hint).toContain('GPL-3.0');
    expect(findings[0]?.data?.licence).toBe('GPL-3.0');
  });

  it('skips the licence check for internal engines', () => {
    const registry: readonly EngineSpec[] = [
      { ...fakeEngine('punch', 'ffmpeg', 'internal'), runtime: 'ffmpeg' },
    ];
    const findings = lintPresetEngines(
      { punch: { engine: 'ffmpeg' } },
      { registry, allowedLicences: ['MIT'], file: FIXTURE_FILE },
    );
    expect(findings).toEqual([]);
  });

  it('errors when the last bench quality check failed on this host', () => {
    const bench: BenchReport = {
      host: 'test-host',
      entries: [{ node: 'transcribe', engine: 'taraneh', qualityPass: false }],
    };
    const findings = lintPresetEngines(
      { transcribe: { engine: 'taraneh' } },
      {
        registry: FAKE_REGISTRY,
        allowedLicences: ['MIT'],
        bench,
        host: 'test-host',
        file: FIXTURE_FILE,
      },
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe('CR-E1212');
    expect(findings[0]?.severity).toBe('error');
    expect(findings[0]?.data?.host).toBe('test-host');
  });

  it('does not error about a skipped-only bench entry with no quality verdict', () => {
    const bench: BenchReport = {
      host: 'test-host',
      entries: [{ node: 'transcribe', engine: 'taraneh' }],
    };
    const findings = lintPresetEngines(
      { transcribe: { engine: 'taraneh' } },
      {
        registry: FAKE_REGISTRY,
        allowedLicences: ['MIT'],
        bench,
        host: 'test-host',
        file: FIXTURE_FILE,
      },
    );
    expect(findings).toEqual([]);
  });

  it('does not error about a bench failure recorded for another host', () => {
    const bench: BenchReport = {
      host: 'other-host',
      entries: [{ node: 'transcribe', engine: 'taraneh', qualityPass: false }],
    };
    const findings = lintPresetEngines(
      { transcribe: { engine: 'taraneh' } },
      {
        registry: FAKE_REGISTRY,
        allowedLicences: ['MIT'],
        bench,
        host: 'test-host',
        file: FIXTURE_FILE,
      },
    );
    expect(findings).toEqual([]);
  });

  it('reports an unknown node kind with a did-you-mean suggestion', () => {
    const findings = lintPresetEngines(
      { transcrib: { engine: 'taraneh' } },
      { registry: FAKE_REGISTRY, allowedLicences: ['MIT'], file: FIXTURE_FILE },
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe('CR-E1213');
    expect(findings[0]?.hint).toContain('transcribe');
    expect(findings[0]?.location?.keyPath).toBe('nodes.transcrib');
  });

  it('reports a device the chosen engine does not support', () => {
    const registry: readonly EngineSpec[] = [fakeEngine('matte', 'mattehq', 'MIT', ['cpu'])];
    const findings = lintPresetEngines(
      { matte: { engine: 'mattehq', device: 'cuda' } },
      { registry, allowedLicences: ['MIT'], file: FIXTURE_FILE },
    );
    expect(findings).toHaveLength(1);
    expect(findings[0]?.code).toBe('CR-E1214');
    expect(findings[0]?.location?.keyPath).toBe('nodes.matte.device');
    expect(findings[0]?.data?.supportedDevices).toEqual(['cpu']);
  });

  it('stamps the YAML line and column of the engine key when known', () => {
    const findings = lintPresetEngines(
      { transcribe: { engine: 'tarane' } },
      {
        registry: FAKE_REGISTRY,
        allowedLicences: ['MIT'],
        file: FIXTURE_FILE,
        locations: { 'nodes.transcribe.engine': { line: 42, column: 5 } },
      },
    );
    expect(findings[0]?.location?.line).toBe(42);
    expect(findings[0]?.location?.column).toBe(5);
  });

  it('collects every finding at once instead of stopping at the first', () => {
    const findings = lintPresetEngines(
      {
        transcribe: { engine: 'tarane' },
        matte: { engine: 'rvm-lookalike', device: 'cuda' },
      },
      { registry: FAKE_REGISTRY, allowedLicences: ['MIT'], file: FIXTURE_FILE },
    );
    expect(findings.map((finding) => finding.code)).toEqual(
      expect.arrayContaining(['CR-E1210', 'CR-E1211', 'CR-E1214']),
    );
  });
});
