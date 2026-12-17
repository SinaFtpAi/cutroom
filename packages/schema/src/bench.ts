import { z } from 'zod';

import { IdSchema, PathSchema, SecondsSchema, VersionSchema } from './common.js';

/**
 * Bench schemas (task P8.02): the fixed fixture list of
 * `bench/fixtures.yaml` and the measured report of
 * `bench/<host>.json`. The report entry fields use the canonical
 * camelCase names task P8.01 already reads (`wallTimeSeconds` and
 * friends), so a report written by `cutwright bench` resolves engines
 * through the P8.01 parser without translation.
 */

/**
 * One fixed bench fixture of `bench/fixtures.yaml`: a media slice
 * every engine run measures against, so timings and quality values
 * stay comparable between hosts and between bench runs.
 */
export const BenchFixtureSchema = z
  .strictObject({
    id: IdSchema.describe(
      'Fixture id used by cutwright bench --fixture, such as talking-head-10s.',
    ),
    kind: z
      .enum(['manifest', 'synthetic'])
      .describe(
        'Fixture source: manifest slices a file from fixtures.manifest.yaml, synthetic uses generated media.',
      ),
    description: z
      .string()
      .trim()
      .min(1)
      .describe(
        'One sentence saying what this fixture shows and hears, for the bench table reader.',
      ),
    duration_s: z
      .number()
      .positive()
      .describe('Slice length in seconds the bench runs on this fixture.'),
    manifest_fixture: IdSchema.describe(
      'Real-world fixture id from fixtures.manifest.yaml this slice comes from, such as RW-1.',
    ).optional(),
    path: PathSchema.describe(
      'Media path under the fixtures root for a manifest fixture, resolved by cutwright bench.',
    ).optional(),
    manifest_file: z
      .string()
      .trim()
      .min(1)
      .regex(/^[^/\\]+$/, 'A manifest media file name, not a path.')
      .describe(
        'Media file name recorded in the manifest fixture named by manifest_fixture, such as ' +
          'source.mov. Task P14.08: the shipped bench list names files this way so the ' +
          'private fixture paths behind the manifest stay out of the public repo; the full ' +
          'path is looked up in fixtures.manifest.yaml. Use instead of path.',
      )
      .optional(),
    manifest_transcript_file: z
      .string()
      .trim()
      .min(1)
      .regex(/^[^/\\]+$/, 'A manifest transcript file name, not a path.')
      .describe(
        'Reference transcript file name recorded under transcripts in the manifest fixture, ' +
          'matched by file name like manifest_file.',
      )
      .optional(),
    start_s: SecondsSchema.describe(
      'Seconds into the source file where this fixture slice starts; zero when omitted.',
    ).optional(),
    reference_transcript: PathSchema.describe(
      'Reference transcript path under the fixtures root, sliced to this fixture window for quality scoring.',
    ).optional(),
    reference_matte: PathSchema.describe(
      'Reference matte file name beside a synthetic segment, used as its quality reference.',
    ).optional(),
    applicable_nodes: z
      .array(IdSchema.describe('One node kind this fixture can bench, such as transcribe.'))
      .min(1)
      .describe(
        'Node kinds this fixture applies to; combos outside the list are skipped, not run. ' +
          'Omitted means every node kind applies.',
      )
      .optional(),
  })
  .describe('One fixed bench fixture: a media slice every engine run measures against.')
  .superRefine((fixture, context) => {
    if (
      fixture.kind === 'manifest' &&
      fixture.path === undefined &&
      fixture.manifest_file === undefined
    ) {
      context.addIssue({
        code: 'custom',
        path: ['path'],
        message: 'A manifest fixture needs path or manifest_file.',
      });
    }
    if (fixture.manifest_file !== undefined && fixture.manifest_fixture === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['manifest_fixture'],
        message: 'manifest_file needs manifest_fixture to look the file up.',
      });
    }
    if (fixture.manifest_transcript_file !== undefined && fixture.manifest_fixture === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['manifest_fixture'],
        message: 'manifest_transcript_file needs manifest_fixture to look the file up.',
      });
    }
    if (fixture.applicable_nodes !== undefined) {
      const seenNodes = new Set<string>();
      for (const [index, nodeKind] of fixture.applicable_nodes.entries()) {
        if (seenNodes.has(nodeKind)) {
          context.addIssue({
            code: 'custom',
            path: ['applicable_nodes', index],
            message: `Duplicate applicable node kind: ${nodeKind}.`,
          });
        }
        seenNodes.add(nodeKind);
      }
    }
  });

/**
 * Inferred bench fixture type.
 */
export type BenchFixture = z.infer<typeof BenchFixtureSchema>;

/**
 * The `bench/fixtures.yaml` file: the versioned list of fixed slices
 * `cutwright bench` runs every selected engine against.
 */
export const BenchFixturesFileSchema = z
  .strictObject({
    version: VersionSchema.describe(
      'Schema version of this bench fixtures file; only version 1 exists.',
    ),
    fixtures: z
      .array(BenchFixtureSchema)
      .min(1)
      .describe('Fixed bench fixtures; ids are unique within the list.'),
  })
  .describe('Fixed bench fixtures cutwright bench runs every selected engine against.')
  .superRefine((file, context) => {
    const seenIds = new Set<string>();
    for (const [index, fixture] of file.fixtures.entries()) {
      if (seenIds.has(fixture.id)) {
        context.addIssue({
          code: 'custom',
          path: ['fixtures', index, 'id'],
          message: `Duplicate bench fixture id: ${fixture.id}.`,
        });
      }
      seenIds.add(fixture.id);
    }
  });

/**
 * Inferred bench fixtures file type.
 */
export type BenchFixturesFile = z.infer<typeof BenchFixturesFileSchema>;

/**
 * Non-negative measured seconds of one bench run.
 */
const MeasuredSecondsSchema = z
  .number()
  .nonnegative()
  .describe('Measured seconds for this bench run.');

/**
 * One aggregated bench entry: every fixture run of one node, engine
 * and device folded into the canonical fields P8.01 resolution reads
 * (fastest passing engine wins, a failed quality check never does).
 */
export const BenchReportEntrySchema = z
  .strictObject({
    node: IdSchema.describe('Node kind this entry benched, such as transcribe.'),
    engine: IdSchema.describe('Engine name that was benched, such as taraneh.'),
    device: z
      .enum(['cpu', 'cuda', 'openvino'])
      .describe('Compute device the entry benched on.')
      .optional(),
    qualityPass: z
      .boolean()
      .describe(
        'Present only when at least one run measured quality: true when every measured run passed ' +
          'and no run failed, false when a measured run missed its threshold (a failed run beside ' +
          'measured runs also reads false). Absent when no run measured quality (all skipped or ' +
          'unscored), which is not a failure and must not fail preset lint.',
      )
      .optional(),
    qualityMetric: z
      .string()
      .trim()
      .min(1)
      .describe('Quality metric name from the engine registry quality spec.')
      .optional(),
    qualityValue: z
      .number()
      .describe('Worst measured quality value across the entry runs.')
      .optional(),
    wallTimeSeconds: MeasuredSecondsSchema.describe(
      'Total wall time in seconds across the entry measured runs.',
    ).optional(),
    cpuTimeSeconds: MeasuredSecondsSchema.describe(
      'Total CPU time in seconds across the entry measured runs.',
    ).optional(),
    peakRssMb: MeasuredSecondsSchema.describe(
      'Highest peak resident memory in megabytes across the entry runs.',
    ).optional(),
    outputBytes: z
      .number()
      .int()
      .nonnegative()
      .describe('Total output size in bytes across the entry measured runs.')
      .optional(),
    fixtureIds: z
      .array(IdSchema.describe('One fixture id this entry ran on.'))
      .describe('Fixture ids this entry ran on, in fixture file order.')
      .optional(),
  })
  .describe('One aggregated bench result per node, engine and device.');

/**
 * Inferred aggregated bench entry type.
 */
export type BenchReportEntry = z.infer<typeof BenchReportEntrySchema>;

/**
 * Outcome status of one per-fixture bench run.
 */
export const BenchRunStatusSchema = z
  .enum(['ok', 'skipped', 'failed'])
  .describe('Outcome of one bench run: ok ran, skipped never started, failed started and errored.');

/**
 * Inferred bench run status type.
 */
export type BenchRunStatus = z.infer<typeof BenchRunStatusSchema>;

/**
 * One per-fixture bench run: the evidence behind its aggregated
 * entry, mirroring the bench table rows (one row per tool run,
 * skipped with a reason when it cannot run).
 */
export const BenchRunSchema = z
  .strictObject({
    node: IdSchema.describe('Node kind this run benched.'),
    engine: IdSchema.describe('Engine name that ran.'),
    device: z
      .enum(['cpu', 'cuda', 'openvino'])
      .describe('Compute device this run benched on.')
      .optional(),
    fixture: IdSchema.describe('Fixture id this run executed on.'),
    status: BenchRunStatusSchema,
    reason: z
      .string()
      .trim()
      .min(1)
      .describe('Why the run was skipped or failed, in one sentence.')
      .optional(),
    wallTimeSeconds: MeasuredSecondsSchema.describe(
      'Wall time in seconds measured around this run.',
    ).optional(),
    cpuTimeSeconds: MeasuredSecondsSchema.describe(
      'CPU time in seconds measured for this run, when the runner measured it.',
    ).optional(),
    peakRssMb: MeasuredSecondsSchema.describe(
      'Peak resident memory in megabytes for this run, when measured.',
    ).optional(),
    outputBytes: z
      .number()
      .int()
      .nonnegative()
      .describe('Output size in bytes this run produced.')
      .optional(),
    qualityMetric: z
      .string()
      .trim()
      .min(1)
      .describe('Quality metric measured for this run.')
      .optional(),
    qualityValue: z.number().describe('Measured quality metric value for this run.').optional(),
    qualityPass: z.boolean().describe('Whether this run met its quality threshold.').optional(),
  })
  .describe('One per-fixture bench run behind its aggregated entry.');

/**
 * Inferred per-fixture bench run type.
 */
export type BenchRun = z.infer<typeof BenchRunSchema>;

/**
 * The `bench/<host>.json` report file: the host it was measured on,
 * when, the aggregated entries engine resolution reads, and the
 * per-fixture runs behind them.
 */
export const BenchReportSchema = z
  .strictObject({
    host: z
      .string()
      .trim()
      .min(1)
      .describe('Bench host key: hostname plus CPU model, as built by benchHostKey.'),
    generatedAt: z
      .string()
      .trim()
      .min(1)
      .describe('ISO timestamp of the bench run that wrote this report.')
      .optional(),
    entries: z
      .array(BenchReportEntrySchema)
      .describe('One aggregated result per node, engine and device benched.'),
    runs: z
      .array(BenchRunSchema)
      .describe('One evidence row per fixture run, in execution order.')
      .optional(),
  })
  .describe('Measured bench report for one host (`bench/<host>.json`).')
  .superRefine((report, context) => {
    const seenEntries = new Set<string>();
    for (const [index, entry] of report.entries.entries()) {
      const key = `${entry.node}/${entry.engine}/${entry.device ?? ''}`;
      if (seenEntries.has(key)) {
        context.addIssue({
          code: 'custom',
          path: ['entries', index],
          message: `Duplicate bench entry for ${key}.`,
        });
      }
      seenEntries.add(key);
    }
  });

/**
 * Inferred bench report file type.
 */
export type BenchReportFile = z.infer<typeof BenchReportSchema>;
