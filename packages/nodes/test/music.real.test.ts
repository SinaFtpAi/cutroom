import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Finding, NodeContext } from '@cutroom/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { MusicParamsSchema, musicNode } from '../src/music.js';
import type { MusicParams } from '../src/music.js';

/**
 * Real-world music checks (task P6.02, `@real`; RW-4 beat grid): the
 * reel 06 track ("Trap", Arulo, Mixkit 305) section the kit looped
 * (12.657 s to 38.071 s, eight half-time bars of eight beats) fits
 * through the bridge node, and the fitted period and kick frames match
 * the fit recorded in the kit source (`edit/music.py`: period 0.39474 s,
 * beat 0 at 0.815 s, downbeats on beats 30 + 8n, so the picked section
 * starts exactly on a downbeat). The plan text names a 0.48004 s family;
 * the measured track is 0.39474 s, so this test pins the measured fit
 * and records the discrepancy for the P6 gate. One case leaves the
 * duration unset (one unstretched pass, because the recorded period
 * is the source period); a second case stretches to the kit's 93.8 s
 * reel length and pins the stretched period at recorded/speed. The
 * track bytes are hash-pinned below: it is not yet listed in
 * `fixtures.manifest.yaml` RW-4, so a substituted file must fail
 * here instead of silently changing the acceptance evidence.
 * Outputs land under `~/.cache/cutroom/real/music/`; fixtures are never
 * copied into the repo.
 */

/** Fixtures root: `$CUTROOM_FIXTURES`, defaulting to the studio checkout. */
const fixturesRoot = process.env.CUTROOM_FIXTURES ?? '/home/sina/projects/studio';
/** Reel 06 folder under the fixtures root (RW-4). */
const reel06Dir = join(fixturesRoot, 'creators/sina/reels/06-sqlite-postgres');
/** The track the kit bed was looped from. */
const sourcePath = join(reel06Dir, 'audio/music/cand/mixkit-305-trap.mp3');
/** Whether the reel 06 track is on this machine. */
const sourcePresent = existsSync(sourcePath);
/** SHA-256 of the reel 06 track bytes this evidence was measured on. */
const EXPECTED_SOURCE_SHA256 = 'b6ac5df39e88dcff48b5ce430ea72d8005ea20fc3866e36665de1d7a3066af07';
/** Byte length of the reel 06 track pinned above. */
const EXPECTED_SOURCE_BYTES = 3439012;
/** Kit reel length in seconds the stretched case targets (`edit/music.py` total). */
const STRETCHED_DURATION_SECONDS = 93.8;
/** Cache folder for real-test outputs. */
const realCacheDir = join(homedir(), '.cache/cutroom/real/music');
/** Recorded kit beat period in seconds (`edit/music.py` PERIOD). */
const RECORDED_PERIOD_SECONDS = 0.39474;
/** Recorded kit time of beat 0 in seconds (`edit/music.py` T0). */
const RECORDED_BEAT_ZERO_SECONDS = 0.815;
/** Beats per bar of the picked section (half-time trap bars). */
const BEATS_PER_BAR = 8;

/**
 * The `music-hits.json` shape the bridge tool writes, parsed at this
 * boundary before any field is trusted. A kick is a `[frame, strength]`
 * pair.
 */
const MusicHitsSchema = z.strictObject({
  kicks: z.array(z.tuple([z.number(), z.number()])),
  beat_s: z.number(),
  period_s: z.number(),
  bpm: z.number(),
  beats_per_bar: z.number(),
  fps: z.number(),
  section_start_s: z.number(),
  section_end_s: z.number(),
  speed: z.number(),
  bars: z.number(),
  loops: z.number(),
});

/**
 * Builds one node context rooted in a fresh real-cache run folder.
 *
 * @param params - Already-parsed node params.
 * @returns The context plus its run folder to clean up afterwards.
 */
function makeContext(params: MusicParams): {
  ctx: NodeContext<MusicParams>;
  runDir: string;
  findings: Finding[];
} {
  const runDir = mkdtempSync(join(realCacheDir, 'run-'));
  const tmpDir = join(runDir, 'tmp');
  const outDir = join(runDir, 'out');
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  const findings: Finding[] = [];
  const silent = (): void => undefined;
  const lock = (): Promise<{ path: string; release: () => Promise<void> }> =>
    Promise.resolve({ path: 'lock', release: () => Promise.resolve() });
  const sourceBytes = readFileSync(sourcePath);
  const asset: Asset = {
    key: createHash('sha256').update(sourceBytes).digest('hex'),
    type: 'audio',
    path: sourcePath,
    sha256: createHash('sha256').update(sourceBytes).digest('hex'),
    bytes: sourceBytes.byteLength,
    producedBy: { node: 'ingest', kind: 'ingest', kindVersion: '1', inputs: [] },
  };
  const ctx: NodeContext<MusicParams> = {
    params,
    inputs: { audio: asset },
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
  return { ctx, runDir, findings };
}

/**
 * Asserts the reel 06 track on disk is the pinned fixture, byte for byte.
 */
function verifyPinnedSource(): void {
  const sourceBytes = readFileSync(sourcePath);
  expect(sourceBytes.byteLength).toBe(EXPECTED_SOURCE_BYTES);
  expect(createHash('sha256').update(sourceBytes).digest('hex')).toBe(EXPECTED_SOURCE_SHA256);
}

/**
 * Builds the bed for one set of params and returns its parsed hits.
 *
 * @param params - Already-parsed node params.
 * @returns The parsed `music-hits.json` document.
 */
async function buildHits(params: MusicParams): Promise<z.infer<typeof MusicHitsSchema>> {
  mkdirSync(realCacheDir, { recursive: true });
  const { ctx, runDir } = makeContext(params);
  try {
    const assets = await musicNode.execute(ctx);
    return MusicHitsSchema.parse(JSON.parse(readFileSync(assets.hits.path, 'utf8')) as unknown);
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
}

describe('music node on the reel 06 track (@real)', () => {
  it.skipIf(!sourcePresent)(
    'fits the recorded beat period and drops kicks on the recorded downbeats',
    async () => {
      verifyPinnedSource();
      const params = MusicParamsSchema.parse({
        sectionStartSeconds: 12.657,
        sectionEndSeconds: 38.071,
        beatsPerBar: BEATS_PER_BAR,
      });
      const hits = await buildHits(params);

      // The Done-when bound: beat period within 1 ms of the recorded fit.
      expect(Math.abs(hits.beat_s - RECORDED_PERIOD_SECONDS)).toBeLessThanOrEqual(0.001);
      expect(Math.abs(hits.period_s - RECORDED_PERIOD_SECONDS)).toBeLessThanOrEqual(0.001);
      expect(hits.beats_per_bar).toBe(BEATS_PER_BAR);
      expect(hits.bars).toBeGreaterThanOrEqual(4);

      // The bed starts on a recorded downbeat (beats 30 + 8n from beat 0):
      // the snapped start must sit within 50 ms of one, which also bounds
      // how far the fitted phase may drift from the measured grid.
      const downbeatOffsetBeats = Math.round(
        (hits.section_start_s - RECORDED_BEAT_ZERO_SECONDS) / RECORDED_PERIOD_SECONDS - 30,
      );
      const nearestDownbeatSeconds =
        RECORDED_BEAT_ZERO_SECONDS + (30 + downbeatOffsetBeats) * RECORDED_PERIOD_SECONDS;
      expect(downbeatOffsetBeats % BEATS_PER_BAR).toBe(0);
      expect(Math.abs(hits.section_start_s - nearestDownbeatSeconds)).toBeLessThanOrEqual(0.05);

      // Drops within 1 frame of the measured kicks: every reported kick
      // frame sits within 1 frame of a grid beat frame at the recorded
      // period, and the downbeats are among the kicks (bar one is right).
      const kickFrames = hits.kicks.map(([frame]) => frame);
      expect(kickFrames.length).toBeGreaterThan(0);
      const totalBeats = hits.bars * BEATS_PER_BAR;
      for (const frame of kickFrames) {
        let nearestBeatFrameDistance = Number.POSITIVE_INFINITY;
        for (let beat = 0; beat < totalBeats; beat += 1) {
          const beatFrame = Math.round(beat * RECORDED_PERIOD_SECONDS * 30);
          nearestBeatFrameDistance = Math.min(
            nearestBeatFrameDistance,
            Math.abs(frame - beatFrame),
          );
        }
        expect(nearestBeatFrameDistance).toBeLessThanOrEqual(1);
      }
      for (let bar = 0; bar < 4; bar += 1) {
        const downbeatFrame = Math.round(bar * BEATS_PER_BAR * RECORDED_PERIOD_SECONDS * 30);
        expect(
          kickFrames.some((frame) => Math.abs(frame - downbeatFrame) <= 1),
          `downbeat kick near frame ${String(downbeatFrame)}`,
        ).toBe(true);
      }
      expect(kickFrames).toContain(0);
    },
    600_000,
  );

  it.skipIf(!sourcePresent)(
    'stretches to the kit reel length at recorded period divided by speed',
    async () => {
      verifyPinnedSource();
      const params = MusicParamsSchema.parse({
        sectionStartSeconds: 12.657,
        sectionEndSeconds: 38.071,
        durationSeconds: STRETCHED_DURATION_SECONDS,
        beatsPerBar: BEATS_PER_BAR,
      });
      const hits = await buildHits(params);

      // Whole bars stretched to the kit reel length: the speed is
      // the recorded whole-bar total over the target, and the bed
      // period is the recorded period divided by that speed, both
      // within the 1 ms Done-when bound.
      const expectedSpeed =
        (hits.bars * BEATS_PER_BAR * RECORDED_PERIOD_SECONDS) / STRETCHED_DURATION_SECONDS;
      expect(Math.abs(hits.speed - expectedSpeed)).toBeLessThanOrEqual(0.005);
      const stretchedPeriod = RECORDED_PERIOD_SECONDS / hits.speed;
      expect(Math.abs(hits.beat_s - stretchedPeriod)).toBeLessThanOrEqual(0.001);
      expect(Math.abs(hits.period_s - stretchedPeriod)).toBeLessThanOrEqual(0.001);
      // The stretch is real: at this speed the bed period differs
      // from the source period by more than the 1 ms bound.
      expect(Math.abs(hits.beat_s - RECORDED_PERIOD_SECONDS)).toBeGreaterThan(0.001);
      expect(hits.bars).toBe(30);

      // Downbeat kicks land on the stretched grid, bar one included.
      const kickFrames = hits.kicks.map(([frame]) => frame);
      expect(kickFrames).toContain(0);
      for (let bar = 0; bar < 4; bar += 1) {
        const downbeatFrame = Math.round(bar * BEATS_PER_BAR * hits.beat_s * 30);
        expect(
          kickFrames.some((frame) => Math.abs(frame - downbeatFrame) <= 1),
          `downbeat kick near frame ${String(downbeatFrame)}`,
        ).toBe(true);
      }
    },
    600_000,
  );
});
