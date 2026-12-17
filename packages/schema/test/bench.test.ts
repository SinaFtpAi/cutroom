import { describe, expect, it } from 'vitest';

import { BenchFixtureSchema, BenchFixturesFileSchema, BenchReportSchema } from '../src/bench.js';

/**
 * Tests for the bench schemas (task P8.02): the fixed fixture list in
 * `bench/fixtures.yaml` and the measured report in
 * `bench/<host>.json` that engine resolution reads (task P8.01). The
 * report entry fields are the canonical camelCase names the P8.01
 * bench parser already reads, so a report written here resolves there.
 */

describe('BenchFixtureSchema', () => {
  it('accepts a manifest fixture with a slice window and a reference transcript', () => {
    const parsed = BenchFixtureSchema.safeParse({
      id: 'talking-head-10s',
      kind: 'manifest',
      description: 'Ten seconds of talking head from reel 15.',
      duration_s: 10,
      manifest_fixture: 'RW-1',
      path: 'creators/demo/reels/15/footage/R15.MOV',
      start_s: 60,
      reference_transcript: 'creators/demo/reels/15/transcripts/R15.json',
    });
    expect(parsed.success).toBe(true);
  });

  it('accepts a manifest fixture named by manifest file names instead of private paths', () => {
    // Task P14.08 part c: the shipped bench list must not carry the
    // maintainer's private fixture paths, so a manifest fixture can
    // name its media and transcript by file name only; the bench
    // resolver finds the full paths in fixtures.manifest.yaml.
    const parsed = BenchFixtureSchema.safeParse({
      id: 'talking-head-10s',
      kind: 'manifest',
      description: 'Ten seconds of talking head with speech.',
      duration_s: 10,
      manifest_fixture: 'RW-1',
      manifest_file: 'source.mov',
      manifest_transcript_file: 'reference.json',
      start_s: 60,
    });
    expect(parsed.success).toBe(true);
  });

  it('refuses manifest file names without the manifest fixture id they look up', () => {
    expect(
      BenchFixtureSchema.safeParse({
        id: 'broken',
        kind: 'manifest',
        description: 'Names a file but no manifest fixture.',
        duration_s: 10,
        manifest_file: 'source.mov',
      }).success,
    ).toBe(false);
    expect(
      BenchFixtureSchema.safeParse({
        id: 'broken',
        kind: 'manifest',
        description: 'Names a transcript but no manifest fixture.',
        duration_s: 10,
        path: 'a/b.mov',
        manifest_transcript_file: 'reference.json',
      }).success,
    ).toBe(false);
  });

  it('accepts a synthetic fixture without a manifest path', () => {
    const parsed = BenchFixtureSchema.safeParse({
      id: 'synthetic-talking-head',
      kind: 'synthetic',
      description: 'Synthetic ellipse clip with a matching matte.',
      duration_s: 2,
      reference_matte: 'talking-head-matte.mp4',
    });
    expect(parsed.success).toBe(true);
  });

  it('refuses a manifest fixture without a path and negative durations', () => {
    expect(
      BenchFixtureSchema.safeParse({
        id: 'broken',
        kind: 'manifest',
        description: 'Missing its path.',
        duration_s: 10,
      }).success,
    ).toBe(false);
    expect(
      BenchFixtureSchema.safeParse({
        id: 'broken',
        kind: 'synthetic',
        description: 'Negative slice.',
        duration_s: -1,
      }).success,
    ).toBe(false);
  });

  it('accepts applicable_nodes and refuses duplicates and empty lists', () => {
    expect(
      BenchFixtureSchema.safeParse({
        id: 'talking-head-10s',
        kind: 'synthetic',
        description: 'Video only.',
        duration_s: 2,
        applicable_nodes: ['matte', 'head-track'],
      }).success,
    ).toBe(true);
    expect(
      BenchFixtureSchema.safeParse({
        id: 'x',
        kind: 'synthetic',
        description: 'Duplicate node.',
        duration_s: 2,
        applicable_nodes: ['matte', 'matte'],
      }).success,
    ).toBe(false);
    expect(
      BenchFixtureSchema.safeParse({
        id: 'x',
        kind: 'synthetic',
        description: 'Empty node list.',
        duration_s: 2,
        applicable_nodes: [],
      }).success,
    ).toBe(false);
  });

  it('refuses unknown keys so a typo in fixtures.yaml fails loudly', () => {
    const parsed = BenchFixtureSchema.safeParse({
      id: 'x',
      kind: 'synthetic',
      description: 'Typo key.',
      duration_s: 2,
      duraton_s: 2,
    });
    expect(parsed.success).toBe(false);
  });
});

describe('BenchFixturesFileSchema', () => {
  it('accepts the shipped fixture list shape and refuses duplicate ids', () => {
    const fixture = {
      id: 'talking-head-10s',
      kind: 'manifest',
      description: 'Ten seconds.',
      duration_s: 10,
      path: 'a/b.mov',
    };
    expect(BenchFixturesFileSchema.safeParse({ version: 1, fixtures: [fixture] }).success).toBe(
      true,
    );
    expect(
      BenchFixturesFileSchema.safeParse({ version: 1, fixtures: [fixture, fixture] }).success,
    ).toBe(false);
    expect(BenchFixturesFileSchema.safeParse({ version: 1, fixtures: [] }).success).toBe(false);
  });
});

describe('BenchReportSchema', () => {
  it('accepts a canonical report with aggregated entries and per-fixture runs', () => {
    const parsed = BenchReportSchema.safeParse({
      host: 'my-host--My CPU 3000',
      generatedAt: '2026-12-14T00:00:00.000Z',
      entries: [
        {
          node: 'transcribe',
          engine: 'taraneh',
          device: 'cpu',
          qualityPass: true,
          qualityMetric: 'word_error_rate',
          qualityValue: 0.05,
          wallTimeSeconds: 12.5,
          cpuTimeSeconds: 40,
          peakRssMb: 2400,
          outputBytes: 12345,
          fixtureIds: ['talking-head-10s'],
        },
      ],
      runs: [
        {
          node: 'transcribe',
          engine: 'taraneh',
          device: 'cpu',
          fixture: 'talking-head-10s',
          status: 'ok',
          wallTimeSeconds: 12.5,
          cpuTimeSeconds: 40,
          peakRssMb: 2400,
          outputBytes: 12345,
          qualityMetric: 'word_error_rate',
          qualityValue: 0.05,
          qualityPass: true,
        },
      ],
    });
    expect(parsed.success).toBe(true);
  });

  it('accepts a entries-only report shaped like the P8.01 parser reads', () => {
    const parsed = BenchReportSchema.safeParse({
      host: 'h',
      entries: [{ node: 'matte', engine: 'mattehq', qualityPass: false, wallTimeSeconds: 3 }],
    });
    expect(parsed.success).toBe(true);
  });

  it('refuses negative timings, bad statuses and unknown keys', () => {
    expect(
      BenchReportSchema.safeParse({
        host: 'h',
        entries: [{ node: 'matte', engine: 'mattehq', wallTimeSeconds: -1 }],
      }).success,
    ).toBe(false);
    expect(
      BenchReportSchema.safeParse({
        host: 'h',
        entries: [],
        runs: [
          {
            node: 'matte',
            engine: 'mattehq',
            fixture: 'f1',
            status: 'exploded',
            wallTimeSeconds: 1,
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      BenchReportSchema.safeParse({
        host: 'h',
        entries: [{ node: 'matte', engine: 'mattehq', bogus: 1 }],
      }).success,
    ).toBe(false);
  });

  it('refuses duplicate aggregated entries for one node, engine and device', () => {
    const entry = { node: 'matte', engine: 'mattehq', device: 'cpu' as const };
    expect(BenchReportSchema.safeParse({ host: 'h', entries: [entry, entry] }).success).toBe(false);
  });
});
