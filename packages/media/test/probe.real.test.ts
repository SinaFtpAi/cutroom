import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { probeMedia } from '../src/probe.js';

/**
 * Real-world probe checks for task P2.01 (`@real`, `plan/testing.md`
 * section 5): every RW fixture footage file listed in
 * `fixtures.manifest.yaml` is probed through `@cutwright/media` and checked
 * field by field against a direct `ffprobe` run made here, so the parser
 * is verified against the tool it wraps rather than against numbers
 * copied into this file. Files that are not on this machine skip
 * individually (`it.skipIf`); with the studio checkout present every
 * case runs.
 */

const fixturesRoot = process.env.CUTWRIGHT_FIXTURES ?? '/home/sina/projects/studio';

/**
 * RW-1 to RW-6 footage paths, relative to the fixtures root, as recorded
 * in `fixtures.manifest.yaml` (RW-7 has no footage on this machine; its
 * manifest entry lists it under `missing` with the reel-15 fallback).
 */
const rwFootagePaths = [
  'creators/sina/reels/15-twenty-times-faster/footage/DWMV9886.MOV',
  'creators/sina/reels/15-twenty-times-faster/footage/KOTK8601.MOV',
  'creators/sina/reels/15-twenty-times-faster/footage/R15.MOV',
  'creators/sina/reels/14-ram-307-to-8/footage/QHTH6928.MOV',
  'creators/sina/reels/11-1110-engineer/footage/YEID8520.MOV',
  'creators/sina/reels/06-sqlite-postgres/footage/VYXV6952.MOV',
  'creators/sina/reels/10-tl-database/footage/EVQK9845.MOV',
  'creators/sina/reels/13-52-minutes/footage/DPMJ9593.MOV',
] as const;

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
 * Reads one ffprobe field as a string.
 *
 * @param record - Stream or format record from ffprobe.
 * @param field - Field name to read.
 * @returns The string value, or null when absent or not a string.
 */
function stringField(record: Record<string, unknown>, field: string): string | null {
  const value: unknown = record[field];
  return typeof value === 'string' && value !== 'unknown' ? value : null;
}

/**
 * Greatest common divisor for reducing a frame-rate fraction the same
 * way the implementation does, so rates compare exactly.
 *
 * @param first - First integer.
 * @param second - Second integer.
 * @returns Their greatest common divisor.
 */
function gcd(first: number, second: number): number {
  let a = Math.abs(first);
  let b = Math.abs(second);
  while (b !== 0) {
    const remainder = a % b;
    a = b;
    b = remainder;
  }
  return a === 0 ? 1 : a;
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
  const divisor = gcd(num, den);
  return { num: num / divisor, den: den / divisor };
}

/**
 * Runs ffprobe directly and returns its first video and audio streams.
 *
 * @param filePath - Media file to probe.
 * @returns The parsed ffprobe document records.
 */
function ffprobeDirect(filePath: string): {
  video: Record<string, unknown>;
  audio: Record<string, unknown> | null;
  format: Record<string, unknown>;
} {
  const run = spawnSync(
    'ffprobe',
    ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', filePath],
    { encoding: 'utf8', timeout: 120_000 },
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
  const audio = streams.find((stream) => stream.codec_type === 'audio') ?? null;
  const format = asRecord(root.format, 'ffprobe format');
  return { video, audio, format };
}

/**
 * Reads the rotation ffprobe reports for one stream, from side data.
 *
 * @param video - Video stream record.
 * @returns Rotation in degrees, 0 when ffprobe reports none.
 */
function rotationOf(video: Record<string, unknown>): number {
  const sideData: unknown = video.side_data_list;
  if (Array.isArray(sideData)) {
    for (const entryValue of sideData) {
      const entry = asRecord(entryValue, 'ffprobe side data');
      const rotation = numberField(entry, 'rotation');
      if (rotation !== null) {
        return rotation;
      }
    }
  }
  return 0;
}

describe('probeMedia against real RW footage (@real)', () => {
  for (const relativePath of rwFootagePaths) {
    const filePath = join(fixturesRoot, relativePath);
    const present = existsSync(filePath);

    it.skipIf(!present)(
      `matches ffprobe for ${relativePath}`,
      async () => {
        const direct = ffprobeDirect(filePath);
        const probe = await probeMedia(filePath);

        expect(probe.path).toBe(filePath);
        expect(probe.formatName).toBe(stringField(direct.format, 'format_name'));
        expect(probe.width).toBe(numberField(direct.video, 'width'));
        expect(probe.height).toBe(numberField(direct.video, 'height'));
        expect(probe.rotation).toBe(rotationOf(direct.video));
        expect(probe.color).toEqual({
          primaries: stringField(direct.video, 'color_primaries'),
          transfer: stringField(direct.video, 'color_transfer'),
          space: stringField(direct.video, 'color_space'),
          range: stringField(direct.video, 'color_range'),
        });
        expect(probe.frameRate).toEqual(
          rateField(direct.video.avg_frame_rate) ?? rateField(direct.video.r_frame_rate),
        );

        const streamDuration = numberField(direct.video, 'duration');
        const formatDuration = numberField(direct.format, 'duration');
        const expectedDuration = streamDuration ?? formatDuration;
        expect(probe.durationSeconds).toBe(expectedDuration);

        const reportedCount = numberField(direct.video, 'nb_frames');
        expect(probe.video?.reportedFrameCount).toBe(reportedCount);

        // The frame count must agree with duration times rate, or with a
        // sane header count within rounding distance of it (the RW-1
        // KOTK8601 header count is 271 for 17284 packets, so the header
        // value alone is never trusted blindly).
        const rate = rateField(direct.video.avg_frame_rate) ?? rateField(direct.video.r_frame_rate);
        if (rate !== null && expectedDuration !== null && expectedDuration >= 0) {
          const computedFrames = Math.round((expectedDuration * rate.num) / rate.den);
          const headerIsSane =
            reportedCount !== null && Math.abs(reportedCount - computedFrames) <= 2;
          expect(Number(probe.durationFrames)).toBe(headerIsSane ? reportedCount : computedFrames);
        }
        expect(Number(probe.durationFrames)).toBeGreaterThan(0);

        if (direct.audio !== null) {
          expect(probe.audio?.channels).toBe(numberField(direct.audio, 'channels'));
          expect(probe.audio?.sampleRate).toBe(numberField(direct.audio, 'sample_rate'));
        } else {
          expect(probe.audio).toBeNull();
        }
      },
      180_000,
    );
  }

  it('finds the RW footage the manifest promises, when the fixtures root exists', () => {
    if (!existsSync(fixturesRoot)) {
      return;
    }
    const presentCount = rwFootagePaths.filter((relativePath) =>
      existsSync(join(fixturesRoot, relativePath)),
    ).length;
    expect(presentCount, 'RW-1 to RW-6 footage present under the fixtures root').toBeGreaterThan(0);
  });
});
