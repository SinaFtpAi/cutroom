import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { FileLocks } from '@cutwright/core';
import type { Asset, Finding, NodeContext } from '@cutwright/core';
import { run } from '@cutwright/media';
import { planRenderChunks, seamFramesForChunks } from '@cutwright/render';
import { expect, it } from 'vitest';

import {
  ENCODE_FINAL_MEMORY_MB,
  EncodeFinalParamsSchema,
  encodeFinalNode,
} from '../src/encode-final.js';
import { ExportQaParamsSchema, exportQaNode } from '../src/export-qa.js';
import { hashFileSha256 } from '../src/internal/media-helpers.js';

const fixturesRoot = process.env.CUTWRIGHT_FIXTURES ?? '/home/sina/projects/studio';
const reel15Path = join(
  fixturesRoot,
  'creators/sina/reels/15-twenty-times-faster/renders/reel-15-twenty-times-faster-B.mp4',
);
const frameCount = 2967;
const rate = { num: 30, den: 1 } as const;
const chunkFrames = 60;
const captionStart = 1800;
const captionEnd = captionStart + chunkFrames - 1;
const timeoutMs = 1_200_000;

async function sourceAsset(path: string): Promise<Asset> {
  const { sha256, bytes } = await hashFileSha256(path);
  return {
    key: sha256,
    type: 'video',
    path,
    sha256,
    bytes,
    producedBy: { node: 'external', kind: 'ingest', kindVersion: '0', inputs: [] },
  };
}

function nodeContext(workDir: string, video: Asset, signal: AbortSignal) {
  const findings: Finding[] = [];
  const logs: string[] = [];
  const record = (message: string): void => {
    logs.push(message);
  };
  const context: Omit<NodeContext<unknown>, 'params'> = {
    inputs: { video },
    tmpDir: workDir,
    outDir: workDir,
    rate,
    log: { debug: record, info: record, warn: record, error: record },
    signal,
    findings: {
      add: (finding: Finding): void => {
        findings.push(finding);
      },
    },
    locks: new FileLocks(),
  };
  return { context, findings, logs };
}

/** Measures the node from input probing through final asset hashing. */
async function encode(
  workDir: string,
  path: string,
  signal: AbortSignal,
  chunkCacheDir?: string,
): Promise<{ video: Asset; elapsedMs: number; logs: string[] }> {
  const { context, logs } = nodeContext(workDir, await sourceAsset(path), signal);
  const params = EncodeFinalParamsSchema.parse({
    profile: 'reel',
    width: 1080,
    height: 1920,
    captionsEngine: 'hyperframes',
    ...(chunkCacheDir === undefined ? {} : { chunked: true, chunkCacheDir }),
  });
  const startedMs = performance.now();
  const { video } = await encodeFinalNode.execute({ ...context, params });
  return { video, elapsedMs: Math.round(performance.now() - startedMs), logs };
}

/** Simulates the upstream composited caption fix without changing the decoded pixels elsewhere. */
async function prepareFixedSource(fixedPath: string, signal: AbortSignal): Promise<void> {
  await run(
    'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      reel15Path,
      '-vf',
      'drawtext=font=Sans:text=Corrected:fontsize=48:fontcolor=white:x=40:y=1500:' +
        `box=1:boxcolor=black:enable='between(n,${String(captionStart)},${String(captionEnd)})'`,
      '-map',
      '0:v:0',
      '-map',
      '0:a:0',
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-qp',
      '0',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'copy',
      fixedPath,
    ],
    { memoryMb: ENCODE_FINAL_MEMORY_MB, signal },
  );
}

/** Reads all video frame presentation times in seconds. The row count verifies frame count. */
async function presentationTimes(path: string, signal: AbortSignal): Promise<number[]> {
  const result = await run(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'frame=pts_time',
      '-of',
      'csv=p=0',
      path,
    ],
    { memoryMb: ENCODE_FINAL_MEMORY_MB, signal },
  );
  return result.stdout
    .trim()
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => Number(line.split(',')[0]));
}

/** Compares only selected frames. Reset PTS to pair those frames in presentation order. */
async function framesPsnr(
  chunkedPath: string,
  comparisonPath: string,
  select: string,
  signal: AbortSignal,
): Promise<number[]> {
  const filter =
    `[0:v]select='${select}',setpts=N/30/TB[a];` +
    `[1:v]select='${select}',setpts=N/30/TB[b];` +
    '[a][b]psnr=stats_file=-';
  const result = await run(
    'ffmpeg',
    [
      '-v',
      'error',
      '-xerror',
      '-i',
      chunkedPath,
      '-i',
      comparisonPath,
      '-lavfi',
      filter,
      '-an',
      '-f',
      'null',
      '-',
    ],
    { memoryMb: ENCODE_FINAL_MEMORY_MB, signal },
  );
  return Array.from(result.stdout.matchAll(/psnr_avg:([0-9.]+|inf)/g), ([, value]) =>
    value === 'inf' ? Number.POSITIVE_INFINITY : Number(value),
  );
}

/** Tests the effect of IDR alignment in one continuous, independently encoded video. */
async function renderAlignedWhole(path: string, signal: AbortSignal): Promise<void> {
  await run(
    'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      reel15Path,
      '-map',
      '0:v:0',
      '-an',
      '-vf',
      'scale=1080:1920:flags=lanczos,setsar=1,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv',
      '-c:v',
      'libx264',
      '-profile:v',
      'high',
      '-preset',
      'medium',
      '-crf',
      '18',
      '-pix_fmt',
      'yuv420p',
      '-g',
      String(chunkFrames),
      '-keyint_min',
      String(chunkFrames),
      '-sc_threshold',
      '0',
      '-x264-params',
      'open-gop=0:scenecut=0',
      '-force_key_frames',
      `expr:eq(mod(n,${String(chunkFrames)}),0)`,
      '-frames:v',
      String(frameCount),
      '-r',
      '30/1',
      '-fps_mode',
      'cfr',
      path,
    ],
    { memoryMb: ENCODE_FINAL_MEMORY_MB, signal },
  );
}

it.skipIf(!existsSync(reel15Path))(
  'reel 15 (@real) passes production chunked encode, seam parity, export QA and caption-fix reuse',
  async () => {
    const realRoot = join(homedir(), '.cache/cutwright/real');
    mkdirSync(realRoot, { recursive: true });
    const workDir = mkdtempSync(join(realRoot, 'encode-final-'));
    const signal = AbortSignal.timeout(timeoutMs);
    const locks = new FileLocks();
    try {
      const lock = await locks.acquireHeavy(signal);
      try {
        await verifyReel(workDir, signal);
      } finally {
        await lock.release();
      }
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  },
  timeoutMs + 30_000,
);

async function verifyReel(workDir: string, signal: AbortSignal): Promise<void> {
  const chunks = planRenderChunks({ frameCount, frameRate: rate });
  const chunkCacheDir = join(workDir, 'chunk-cache');
  const cold = await encode(join(workDir, 'cold'), reel15Path, signal, chunkCacheDir);
  expect(cold.logs).toContain(
    `Chunked final encode rebuilt ${String(chunks.length)} chunk(s), reused 0 chunk(s): ${cold.video.path}.`,
  );
  process.stdout.write(
    `[P8.13 @real] cold ${String(cold.elapsedMs)} ms including frame hashing, ${String(chunks.length)} chunks rebuilt\n`,
  );

  // Preparing the new upstream composite is outside the timings for the final encode node.
  const fixedPath = join(workDir, 'fixed.mp4');
  await prepareFixedSource(fixedPath, signal);
  const fix = await encode(join(workDir, 'fix'), fixedPath, signal, chunkCacheDir);
  expect(fix.logs).toContain(
    `Chunked final encode rebuilt 1 chunk(s), reused ${String(chunks.length - 1)} chunk(s): ${fix.video.path}.`,
  );
  process.stdout.write(
    `[P8.13 @real] caption fix ${String(fix.elapsedMs)} ms including frame hashing, ` +
      `1 chunk rebuilt, ${(cold.elapsedMs / fix.elapsedMs).toFixed(2)}x faster than cold chunked\n`,
  );
  const captionSelect =
    `between(n\\,${String(captionStart - 1)}\\,${String(captionStart)})+` +
    `between(n\\,${String(captionEnd)}\\,${String(captionEnd + 1)})`;
  const captionPsnr = await framesPsnr(cold.video.path, fix.video.path, captionSelect, signal);
  expect(captionPsnr).toHaveLength(4);
  const [before, first, last, after] = captionPsnr;
  expect([before, after]).toEqual([Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY]);
  expect(first).toBeLessThan(Number.POSITIVE_INFINITY);
  expect(last).toBeLessThan(Number.POSITIVE_INFINITY);

  const whole = await encode(join(workDir, 'whole'), reel15Path, signal);
  process.stdout.write(
    `[P8.13 @real] whole ${String(whole.elapsedMs)} ms, ${(whole.elapsedMs / fix.elapsedMs).toFixed(2)}x caption-fix speedup\n`,
  );
  const chunkedTimes = await presentationTimes(cold.video.path, signal);
  const wholeTimes = await presentationTimes(whole.video.path, signal);
  expect(chunkedTimes).toEqual(wholeTimes);
  expect(chunkedTimes).toHaveLength(frameCount);
  expect(await presentationTimes(fix.video.path, signal)).toEqual(wholeTimes);
  for (let frame = 0; frame < frameCount; frame += 1) {
    expect(chunkedTimes[frame]).toBeCloseTo(frame / rate.num, 4);
  }

  const qa = nodeContext(join(workDir, 'qa'), cold.video, signal);
  const assets = await exportQaNode.execute({
    ...qa.context,
    params: ExportQaParamsSchema.parse({}),
  });
  expect(existsSync(assets.report.path)).toBe(true);
  const errors = qa.findings.filter(({ severity }) => severity === 'error');
  process.stdout.write(
    `[P8.13 @real] export QA ${String(qa.findings.length)} findings, ${String(errors.length)} errors\n`,
  );
  expect(errors).toEqual([]);

  // The compact modulo expression selects the three frames at each seam, excluding frame 0 and 1.
  // With -xerror the PSNR passes also require a full, error-free video decode.
  const seams = seamFramesForChunks(chunks, frameCount);
  const select = 'gte(n\\,2)*(eq(mod(n\\,60)\\,59)+eq(mod(n\\,60)\\,0)+eq(mod(n\\,60)\\,1))';
  const wholePsnr = await framesPsnr(cold.video.path, whole.video.path, select, signal);
  const alignedPath = join(workDir, 'aligned.mp4');
  await renderAlignedWhole(alignedPath, signal);
  const alignedPsnr = await framesPsnr(cold.video.path, alignedPath, select, signal);
  expect(wholePsnr).toHaveLength(seams.length);
  expect(alignedPsnr).toHaveLength(seams.length);
  const wholeMinimum = Math.min(...wholePsnr);
  const alignedMinimum = Math.min(...alignedPsnr);
  process.stdout.write(
    `[P8.13 @real] minimum seam PSNR over ${String(seams.length)} frames: ` +
      `${wholeMinimum.toFixed(2)} dB whole, ${alignedMinimum.toFixed(2)} dB IDR-aligned whole\n`,
  );
  // Matching IDRs still leaves x264's rate control and lookahead different across
  // independent encodes. Reel 15 measured 40.82 dB at normal delivery settings
  // and 42.67 dB with IDR alignment. Keep separate floors for the two comparisons.
  expect.soft(wholeMinimum, 'minimum seam PSNR against whole delivery').toBeGreaterThanOrEqual(40);
  expect.soft(alignedMinimum, 'minimum seam PSNR against aligned whole').toBeGreaterThanOrEqual(42);
  expect(
    cold.elapsedMs / fix.elapsedMs,
    'caption fix must be at least 10x faster than the cold chunked encode including frame hashing',
  ).toBeGreaterThanOrEqual(10);
}
