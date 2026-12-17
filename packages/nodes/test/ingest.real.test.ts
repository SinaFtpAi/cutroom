import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Finding, NodeContext } from '@cutwright/core';
import { describe, expect, it } from 'vitest';

import { IngestParamsSchema, SourcesFileSchema, ingestNode } from '../src/ingest.js';
import type { IngestParams } from '../src/ingest.js';

/**
 * Real-world ingest checks (task P2.12, `@real`): every RW-1 to RW-6
 * fixture source is ingested on this machine and checked field by field
 * against a direct `ffprobe` run made here. Reel 15's declared source is
 * `R15.MOV` (the two camera files joined); its joined frame count is
 * proven equal to the sum of the parts both against that stored join
 * and through a re-timed multipart ingest of trimmed re-encodes of real
 * reel 15 footage, which exercises the `setpts` concat path on those
 * trims. Outputs land under `~/.cache/cutwright/real/ingest/` and are
 * removed after each check (plan/testing.md section 5).
 */

/** Fixtures root: `$CUTWRIGHT_FIXTURES`, defaulting to the studio checkout. */
const fixturesRoot = process.env.CUTWRIGHT_FIXTURES ?? '/home/sina/projects/studio';
/** Reel 15 folder under the fixtures root. */
const reel15Dir = join(fixturesRoot, 'creators/sina/reels/15-twenty-times-faster/footage');
/** Cache folder for real-test clips and outputs. */
const realCacheDir = join(homedir(), '.cache/cutwright/real/ingest');

/**
 * One RW fixture's declared edit source, as the manifest records it.
 */
interface RwSource {
  /** Fixture id, such as `RW-1`. */
  id: string;
  /** Absolute path of the declared source file. */
  path: string;
}

/**
 * RW-1 to RW-6 declared sources (`fixtures.manifest.yaml`). RW-7 has no
 * footage on this machine and is excluded, matching the probe `@real`
 * test; its fallback is reel 15 footage, covered by RW-1.
 */
const rwSources: RwSource[] = [
  { id: 'RW-1', path: join(reel15Dir, 'R15.MOV') },
  {
    id: 'RW-2',
    path: join(fixturesRoot, 'creators/sina/reels/14-ram-307-to-8/footage/QHTH6928.MOV'),
  },
  {
    id: 'RW-3',
    path: join(fixturesRoot, 'creators/sina/reels/11-1110-engineer/footage/YEID8520.MOV'),
  },
  {
    id: 'RW-4',
    path: join(fixturesRoot, 'creators/sina/reels/06-sqlite-postgres/footage/VYXV6952.MOV'),
  },
  {
    id: 'RW-5',
    path: join(fixturesRoot, 'creators/sina/reels/10-tl-database/footage/EVQK9845.MOV'),
  },
  {
    id: 'RW-6',
    path: join(fixturesRoot, 'creators/sina/reels/13-52-minutes/footage/DPMJ9593.MOV'),
  },
];
/** Reel 15 camera part recorded first in the stored join. */
const reel15PartA = join(reel15Dir, 'KOTK8601.MOV');
/** Reel 15 camera part recorded second in the stored join. */
const reel15PartB = join(reel15Dir, 'DWMV9886.MOV');
/** Whether both reel 15 camera parts are on this machine. */
const reel15PartsPresent = existsSync(reel15PartA) && existsSync(reel15PartB);
/** Whether the stored reel 15 join is on this machine. */
const reel15JoinedPresent = existsSync(join(reel15Dir, 'R15.MOV'));
/** Trimmed first-90-frames clip of the first camera part, cached once. */
const trimmedPartAPath = join(realCacheDir, 'kotk-first-90f.mp4');
/** Trimmed first-90-frames clip of the second camera part, cached once. */
const trimmedPartBPath = join(realCacheDir, 'dwmv-first-90f.mp4');

/**
 * Narrows an unknown JSON value to a plain record for loose ffprobe reads.
 *
 * @param value - Value to narrow.
 * @param label - Name used in the failure message.
 * @returns The record.
 */
function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object, got: ${JSON.stringify(value)}`);
  }
  return value as Record<string, unknown>;
}

/**
 * Reads one string-or-number ffprobe field as a finite number.
 *
 * @param record - Stream or format record from ffprobe.
 * @param field - Field name to read.
 * @returns The numeric value, or null when absent or not finite.
 */
function numberField(record: Record<string, unknown>, field: string): number | null {
  const value: unknown = record[field];
  const parsed =
    typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Reads one ffprobe field as a string, mapping `unknown` to null.
 *
 * @param record - Stream record from ffprobe.
 * @param field - Field name to read.
 * @returns The string value, or null.
 */
function stringField(record: Record<string, unknown>, field: string): string | null {
  const value: unknown = record[field];
  return typeof value === 'string' && value !== 'unknown' && value !== '' ? value : null;
}

/**
 * Parses an ffprobe `num/den` frame rate into a reduced rational.
 *
 * @param raw - Rate text such as `30000/1001`, or a non-string field.
 * @returns The reduced rate, or null when unusable.
 */
function rateField(raw: unknown): { num: number; den: number } | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const slash = raw.indexOf('/');
  if (slash < 0) {
    return null;
  }
  const num = Number(raw.slice(0, slash));
  const den = Number(raw.slice(slash + 1));
  if (!Number.isInteger(num) || !Number.isInteger(den) || num <= 0 || den <= 0) {
    return null;
  }
  let a = Math.abs(num);
  let b = Math.abs(den);
  while (b !== 0) {
    const remainder = a % b;
    a = b;
    b = remainder;
  }
  const divisor = a === 0 ? 1 : a;
  return { num: num / divisor, den: den / divisor };
}

/**
 * Runs ffprobe directly and returns its first video stream, format and
 * the raw JSON text (for metadata-marker checks on ingest outputs).
 *
 * @param filePath - Media file to probe.
 * @returns The parsed ffprobe records plus raw text.
 */
function ffprobeDirect(filePath: string): {
  video: Record<string, unknown>;
  format: Record<string, unknown>;
  rawText: string;
} {
  const run = spawnSync(
    'ffprobe',
    ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', filePath],
    {
      encoding: 'utf8',
      timeout: 180_000,
    },
  );
  expect(run.status, `ffprobe failed for ${filePath}: ${run.stderr}`).toBe(0);
  const document: unknown = JSON.parse(run.stdout);
  const root = asRecord(document, 'ffprobe output');
  const streamsValue: unknown = root.streams;
  if (!Array.isArray(streamsValue)) {
    throw new Error(`ffprobe ${filePath}: streams must be an array`);
  }
  const streams = streamsValue.map((streamValue, streamIndex) =>
    asRecord(streamValue, `ffprobe stream ${String(streamIndex)}`),
  );
  const video = streams.find((stream) => stream.codec_type === 'video');
  if (video === undefined) {
    throw new Error(`ffprobe ${filePath}: no video stream`);
  }
  return { video, format: asRecord(root.format, 'ffprobe format'), rawText: run.stdout };
}

/**
 * Computes the probe frame count for one file the way `probeMedia`
 * does: duration times rate, unless the header count sits within
 * rounding distance of that value, in which case the header wins.
 * Replicated here so the ingest record is checked against an
 * independent reading, not against the implementation's own helper.
 *
 * @param video - Direct ffprobe video stream record.
 * @param format - Direct ffprobe format record.
 * @returns The frame count.
 */
function directFrameCount(video: Record<string, unknown>, format: Record<string, unknown>): number {
  const rate = rateField(video.avg_frame_rate) ?? rateField(video.r_frame_rate);
  const duration = numberField(video, 'duration') ?? numberField(format, 'duration');
  const reported = numberField(video, 'nb_frames');
  if (rate !== null && duration !== null) {
    const computed = Math.round((duration * rate.num) / rate.den);
    if (reported !== null && Math.abs(reported - computed) <= 2) {
      return reported;
    }
    return computed;
  }
  return reported ?? 0;
}

/**
 * Reads the rotation ffprobe reports for one stream, from side data.
 *
 * @param video - Video stream record.
 * @returns Rotation in degrees, 0 when ffprobe reports none.
 */
function directRotation(video: Record<string, unknown>): number {
  const sideData: unknown = video.side_data_list;
  if (Array.isArray(sideData)) {
    for (const entryValue of sideData) {
      const rotation = numberField(asRecord(entryValue, 'ffprobe side data'), 'rotation');
      if (rotation !== null) {
        return rotation;
      }
    }
  }
  return 0;
}

/**
 * Counts decoded video frames of a small file with ffprobe. Only used
 * on the trimmed clips and their ingest output, never on full 4K
 * fixtures (counting those would decode tens of thousands of frames).
 *
 * @param path - Media file to count.
 * @returns Number of video frames read.
 */
function countVideoFrames(path: string): number {
  const run = spawnSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-count_frames',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=nb_read_frames',
      '-of',
      'csv=p=0',
      path,
    ],
    { encoding: 'utf8', timeout: 600_000 },
  );
  expect(run.status, `ffprobe count failed for ${path}: ${run.stderr}`).toBe(0);
  return Number.parseInt(run.stdout.trim(), 10);
}

/**
 * Builds one node context rooted in a fresh real-cache run folder. The
 * source asset carries a placeholder hash: hashing multi-gigabyte
 * camera files here would only re-read bytes ffprobe already checked.
 *
 * @param params - Already-parsed ingest params.
 * @param sourcePath - File the source asset points at.
 * @returns The context plus its tmp folder and run folder to remove.
 */
function makeContext(
  params: IngestParams,
  sourcePath: string,
): { ctx: NodeContext<IngestParams>; runDir: string; tmpDir: string; findings: Finding[] } {
  mkdirSync(realCacheDir, { recursive: true });
  const runDir = mkdtempSync(join(realCacheDir, 'run-'));
  const tmpDir = join(runDir, 'tmp');
  const outDir = join(runDir, 'out');
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const findings: Finding[] = [];
  const silent = (): void => undefined;
  const lock = (): Promise<{ path: string; release: () => Promise<void> }> =>
    Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
  const asset: Asset = {
    key: 'real-source-key',
    type: 'video',
    path: sourcePath,
    sha256: 'a'.repeat(64),
    bytes: 1,
    producedBy: { node: 'external', kind: 'ingest', kindVersion: '0', inputs: [] },
  };
  const ctx: NodeContext<IngestParams> = {
    params,
    inputs: { source: asset },
    tmpDir,
    outDir,
    rate: { num: 30, den: 1 },
    log: { debug: silent, info: silent, warn: silent, error: silent },
    signal: new AbortController().signal,
    findings: {
      add: (finding: Finding): void => {
        findings.push(finding);
      },
    },
    locks: { acquireHeavy: lock, acquireGpu: lock, acquireRunLock: lock },
  };
  return { ctx, runDir, tmpDir, findings };
}

/**
 * Trims one camera file to its first 90 frames as an H.264 MP4, once,
 * so the multipart re-timed ingest can run on trimmed re-encodes of
 * real reel 15 footage in seconds instead of re-encoding the full 4K
 * take.
 *
 * @param sourcePath - Camera file to trim from.
 * @param trimPath - Trimmed clip path in the real cache.
 */
function ensureTrimmedPart(sourcePath: string, trimPath: string): void {
  mkdirSync(realCacheDir, { recursive: true });
  if (!existsSync(trimPath)) {
    const run = spawnSync(
      'ffmpeg',
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-i',
        sourcePath,
        '-frames:v',
        '90',
        '-map',
        '0:v:0',
        '-map',
        '0:a:0',
        '-vf',
        'setpts=N/(30*TB)',
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '12',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'pcm_s16le',
        '-map_metadata',
        '-1',
        trimPath,
      ],
      { encoding: 'utf8', timeout: 600_000 },
    );
    expect(run.status, `trimming ${sourcePath} failed: ${run.stderr.slice(-1000)}`).toBe(0);
  }
}

describe('ingest on real RW footage (@real)', () => {
  for (const source of rwSources) {
    const present = existsSync(source.path);

    it.skipIf(!present)(
      `ingests ${source.id} source frame-exactly with metadata stripped`,
      async () => {
        const direct = ffprobeDirect(source.path);
        const expectedFrames = directFrameCount(direct.video, direct.format);
        const params = IngestParamsSchema.parse({ sourceId: 'A', path: source.path });
        const { ctx, runDir, tmpDir } = makeContext(params, source.path);
        try {
          const assets = await ingestNode.execute(ctx);

          // The node contract: outputs under tmpDir for the executor to
          // publish; the extension copies the source's own extension.
          expect(assets.video.path).toBe(join(tmpDir, 'video.mov'));
          expect(assets.sources.path).toBe(join(tmpDir, 'sources.json'));

          const outputDirect = ffprobeDirect(assets.video.path);
          expect(directFrameCount(outputDirect.video, outputDirect.format)).toBe(expectedFrames);
          expect(directRotation(outputDirect.video)).toBe(directRotation(direct.video));

          // Camera tags that identify the take must not survive ingest.
          expect(outputDirect.rawText).not.toContain('com.apple.proapps.clipID');
          expect(outputDirect.rawText).not.toContain('full-frame-rate-playback-intent');
          expect(outputDirect.rawText).not.toContain('"location"');

          const document = SourcesFileSchema.parse(
            JSON.parse(readFileSync(assets.sources.path, 'utf8')) as unknown,
          );
          const record = document.sources[0];
          expect(record?.id).toBe('A');
          // Deterministic logical output name (C3): never a run- or
          // machine-specific absolute path.
          expect(record?.path).toBe('video.mov');
          expect(record?.path).not.toContain(runDir);
          expect(record?.frames).toBe(expectedFrames);
          expect(record?.rotation).toBe(directRotation(direct.video));
          expect(record?.color).toEqual({
            primaries: stringField(direct.video, 'color_primaries'),
            transfer: stringField(direct.video, 'color_transfer'),
            space: stringField(direct.video, 'color_space'),
            range: stringField(direct.video, 'color_range'),
          });
          const transfer = stringField(direct.video, 'color_transfer')?.toLowerCase();
          expect(record?.hdr).toBe(
            transfer === 'arib-std-b67' ? 'hlg' : transfer === 'smpte2084' ? 'pq' : 'none',
          );
          const rate =
            rateField(direct.video.avg_frame_rate) ?? rateField(direct.video.r_frame_rate);
          expect(record?.rate).toEqual(rate);
          expect(record?.width).toBe(numberField(direct.video, 'width'));
          expect(record?.height).toBe(numberField(direct.video, 'height'));
          expect(record?.parts).toHaveLength(1);
          expect(record?.parts[0]?.frames).toBe(expectedFrames);
          expect(record?.parts[0]?.path).toBe(source.path);

          if (source.id === 'RW-1' && reel15PartsPresent) {
            const partA = ffprobeDirect(reel15PartA);
            const partB = ffprobeDirect(reel15PartB);
            const sum =
              directFrameCount(partA.video, partA.format) +
              directFrameCount(partB.video, partB.format);
            expect(record?.frames).toBe(sum);
          }
        } finally {
          rmSync(runDir, { recursive: true, force: true });
        }
      },
      900_000,
    );
  }

  it.skipIf(!reel15JoinedPresent || !reel15PartsPresent)(
    'RW-1 joined frame count equals the sum of its camera parts',
    () => {
      const joined = ffprobeDirect(join(reel15Dir, 'R15.MOV'));
      const partA = ffprobeDirect(reel15PartA);
      const partB = ffprobeDirect(reel15PartB);
      const joinedFrames = directFrameCount(joined.video, joined.format);
      const sum =
        directFrameCount(partA.video, partA.format) + directFrameCount(partB.video, partB.format);
      expect(joinedFrames).toBe(30185);
      expect(sum).toBe(joinedFrames);
    },
    300_000,
  );

  it.skipIf(!reel15PartsPresent)(
    'joins trimmed real reel 15 parts with re-timed setpts, frames = sum of parts',
    async () => {
      ensureTrimmedPart(reel15PartA, trimmedPartAPath);
      ensureTrimmedPart(reel15PartB, trimmedPartBPath);
      const expectedFrames =
        countVideoFrames(trimmedPartAPath) + countVideoFrames(trimmedPartBPath);
      expect(expectedFrames).toBe(180);

      const params = IngestParamsSchema.parse({
        sourceId: 'A',
        parts: [trimmedPartAPath, trimmedPartBPath],
        rate: { num: 30, den: 1 },
      });
      const { ctx, runDir, tmpDir } = makeContext(params, trimmedPartAPath);
      try {
        const assets = await ingestNode.execute(ctx);
        expect(assets.video.path).toBe(join(tmpDir, 'video.mov'));
        expect(assets.sources.path).toBe(join(tmpDir, 'sources.json'));
        expect(countVideoFrames(assets.video.path)).toBe(expectedFrames);

        const document = SourcesFileSchema.parse(
          JSON.parse(readFileSync(assets.sources.path, 'utf8')) as unknown,
        );
        const record = document.sources[0];
        expect(record?.path).toBe('video.mov');
        expect(record?.path).not.toContain(runDir);
        expect(record?.frames).toBe(expectedFrames);
        expect(record?.parts.map((part) => part.frames)).toEqual([90, 90]);
        expect(record?.rotation).toBe(directRotation(ffprobeDirect(trimmedPartAPath).video));
      } finally {
        rmSync(runDir, { recursive: true, force: true });
      }
    },
    900_000,
  );

  it('finds the RW footage the manifest promises, when the fixtures root exists', () => {
    if (!existsSync(fixturesRoot)) {
      return;
    }
    const presentCount = rwSources.filter((source) => existsSync(source.path)).length;
    expect(presentCount, 'RW-1 to RW-6 footage present under the fixtures root').toBe(6);
  });
});
