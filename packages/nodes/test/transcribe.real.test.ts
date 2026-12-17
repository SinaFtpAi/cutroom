import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { Asset, Finding, NodeContext } from '@cutwright/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { TranscribeParamsSchema, transcribeNode } from '../src/transcribe.js';
import type { TranscribeParams } from '../src/transcribe.js';

/**
 * Real-world transcribe checks (task P2.07, `@real`): a 30 second clip of
 * the RW-1 reel-15 take transcribes through the bridge with the local
 * Taraneh engine, and with the gemini cloud engine when an
 * `OPENROUTER_API_KEY` is present in the environment. The clip starts at
 * second 0 because the stored R15 transcript's first segment starts at
 * 1.6 s, so the first 30 seconds are known speech. Outputs land under
 * `~/.cache/cutwright/real/transcribe/` (plan/testing.md section 5) and the
 * clip is trimmed once with ffmpeg, never copied into the repo.
 */

/** Fixtures root: `$CUTWRIGHT_FIXTURES`, defaulting to the studio checkout. */
const fixturesRoot = process.env.CUTWRIGHT_FIXTURES ?? '/home/sina/projects/studio';
/** RW-1 take the clip is trimmed from. */
const sourcePath = join(fixturesRoot, 'creators/sina/reels/15-twenty-times-faster/footage/R15.MOV');
/** Whether the RW-1 take is on this machine. */
const sourcePresent = existsSync(sourcePath);
/** Whether a gemini key is available through the environment. */
const geminiKeyPresent = (process.env.OPENROUTER_API_KEY ?? '').trim() !== '';
/** Cache folder for real-test clips and outputs. */
const realCacheDir = join(homedir(), '.cache/cutwright/real/transcribe');
/** The trimmed 30 second clip both engines transcribe. */
const clipPath = join(realCacheDir, 'r15-first-30s.wav');

/**
 * The `transcript.json` shape the bridge tool writes, parsed at this
 * boundary before any field is trusted.
 */
const TranscriptFileSchema = z.strictObject({
  source: z.string(),
  engine: z.string(),
  model: z.string(),
  duration: z.number(),
  segments: z.array(
    z.strictObject({
      start: z.number(),
      end: z.number(),
      text: z.string(),
      words: z.array(z.strictObject({ text: z.string(), start: z.number(), end: z.number() })),
    }),
  ),
  words: z.array(z.strictObject({ text: z.string(), start: z.number(), end: z.number() })),
});

/**
 * Trims the RW-1 take to its first 30 seconds as 16 kHz mono wav, once.
 *
 * @returns The clip path.
 */
function ensureClip(): string {
  mkdirSync(realCacheDir, { recursive: true });
  if (!existsSync(clipPath)) {
    const run = spawnSync(
      'ffmpeg',
      ['-y', '-i', sourcePath, '-t', '30', '-vn', '-ac', '1', '-ar', '16000', clipPath],
      { encoding: 'utf8', timeout: 300_000 },
    );
    expect(run.status, `trimming the real clip failed: ${run.stderr}`).toBe(0);
  }
  return clipPath;
}

/**
 * Builds one node context rooted in a fresh real-cache run folder.
 *
 * @param params - Already-parsed node params.
 * @param audioPath - Clip path the audio asset points at.
 * @returns The context plus its run folder to clean-up-check afterwards.
 */
function makeContext(
  params: TranscribeParams,
  audioPath: string,
): { ctx: NodeContext<TranscribeParams>; runDir: string; findings: Finding[] } {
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
    key: createHash('sha256').update(readFileSync(audioPath)).digest('hex'),
    type: 'audio',
    path: audioPath,
    sha256: createHash('sha256').update(readFileSync(audioPath)).digest('hex'),
    bytes: readFileSync(audioPath).byteLength,
    producedBy: { node: 'ingest', kind: 'ingest', kindVersion: '1', inputs: [] },
  };
  const ctx: NodeContext<TranscribeParams> = {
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
 * Checks one transcript asset against the clip both engines must satisfy.
 *
 * @param asset - Asset the node returned.
 * @param expectedEngine - Engine name the transcript must report.
 * @param expectedModel - Model name the transcript must report.
 */
function expectTranscript(asset: Asset, expectedEngine: string, expectedModel: string): void {
  const document = TranscriptFileSchema.parse(
    JSON.parse(readFileSync(asset.path, 'utf8')) as unknown,
  );
  expect(document.engine).toBe(expectedEngine);
  expect(document.model).toBe(expectedModel);
  expect(document.duration).toBeLessThanOrEqual(30.5);
  expect(document.words.length).toBeGreaterThan(0);
  for (const word of document.words) {
    expect(word.end).toBeGreaterThanOrEqual(word.start);
    expect(word.start).toBeGreaterThanOrEqual(0);
  }
  expect(asset.bytes).toBe(readFileSync(asset.path).byteLength);
  expect(asset.sha256).toBe(createHash('sha256').update(readFileSync(asset.path)).digest('hex'));
}

describe('transcribe node on real footage (@real)', () => {
  it.skipIf(!sourcePresent)(
    'transcribes a 30 s clip with the local engine',
    async () => {
      mkdirSync(realCacheDir, { recursive: true });
      const params = TranscribeParamsSchema.parse({ engine: 'local' });
      const { ctx, runDir } = makeContext(params, ensureClip());
      try {
        const assets = await transcribeNode.execute(ctx);
        expectTranscript(assets.transcript, 'taraneh', 'areffarhadi/Taraneh-WLarge');
      } finally {
        rmSync(runDir, { recursive: true, force: true });
      }
    },
    900_000,
  );

  it.skipIf(!sourcePresent || !geminiKeyPresent)(
    'transcribes a 30 s clip with the gemini engine when a key is set',
    async () => {
      mkdirSync(realCacheDir, { recursive: true });
      const params = TranscribeParamsSchema.parse({ engine: 'gemini' });
      const { ctx, runDir } = makeContext(params, ensureClip());
      try {
        const assets = await transcribeNode.execute(ctx);
        expectTranscript(assets.transcript, 'gemini', 'google/gemini-3.8-flash');
      } finally {
        rmSync(runDir, { recursive: true, force: true });
      }
    },
    900_000,
  );
});
