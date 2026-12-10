import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Asset, Finding, NodeContext } from '@cutroom/core';
import { parseTakesYaml } from '@cutroom/takes';
import { describe, expect, it } from 'vitest';

import { MatchTakesParamsSchema, matchTakesNode } from '../src/match-takes.js';
import type { MatchTakesParams } from '../src/match-takes.js';

/**
 * Real-world take matching checks (task P4.01, `@real`): reel 15's stored
 * aligned words and voice audio go through the real `match-takes` node
 * (real Python `score` bridge, real ffmpeg silence measurement), and the
 * generated `takes.yaml` candidate sets are compared with the hand-fixed
 * `edit/takes.yaml` from Studio, the task's done-when ground truth.
 *
 * The assertion is a recall floor, not per-take perfection (the align
 * real test's precedent): a hand take counts as contained when a
 * candidate overlaps at least half of its duration. Variant takes whose
 * spoken words differ from the script (numbers spoken as words, Latin
 * terms transliterated) score low in the Ghost rules the bridge uses, so
 * a draft matcher cannot honestly reach every one; the picker owner
 * confirms the rest by listening. What must never happen is a wholesale
 * regression (wrong clusters, missing lines), which an 85% floor with
 * the misses named in the failure message catches loudly. The generated
 * file is also loaded by the real takepick Python config loader when
 * that tool is synced, proving the format contract end to end.
 */

/** Repository root, resolved from this test file (`packages/nodes/test/`). */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
/** Fixtures root: `$CUTROOM_FIXTURES`, defaulting to the studio checkout. */
const fixturesRoot = process.env.CUTROOM_FIXTURES ?? '/home/sina/projects/studio';
/** Reel 15 folder under the fixtures root. */
const reel15Dir = join(fixturesRoot, 'creators/sina/reels/15-twenty-times-faster');
/** The voice audio the hand takes were cut from. */
const audioPath = join(reel15Dir, 'audio/R15.wav');
/** The stored aligned words (segments carry the aligner output). */
const wordsPath = join(reel15Dir, 'transcripts/R15-aligned.json');
/** The hand-fixed takes file: script lines and expected take ranges. */
const handTakesPath = join(reel15Dir, 'edit/takes.yaml');
/** Whether every reel-15 fixture is on this machine. */
const fixturesPresent = existsSync(audioPath) && existsSync(wordsPath) && existsSync(handTakesPath);
/** Cache folder for real-test outputs. */
const realCacheDir = join(homedir(), '.cache/cutroom/real/match-takes');
/** Minimum share of hand takes a line's candidate set must contain. */
const MIN_RECALL = 0.85;

/**
 * Whether the frozen takepick project can import its config loader.
 *
 * @returns True when `takepick.config` imports in the frozen project.
 */
function takepickLoaderAvailable(): boolean {
  const result = spawnSync(
    'uv',
    ['run', '--frozen', '--project', 'py/tools/takepick', 'python', '-c', 'import takepick.config'],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 240_000,
      env: {
        ...process.env,
        UV_CACHE_DIR: process.env.UV_CACHE_DIR ?? join(homedir(), '.cache/cutroom/uv-cache'),
      },
    },
  );
  return result.status === 0;
}

/** Whether the takepick loader probe passed on this machine. */
const loaderPresent = fixturesPresent && takepickLoaderAvailable();

/**
 * Builds one node context rooted in a fresh real-cache run folder.
 *
 * @param params - Already-parsed node params.
 * @returns The context plus its run folder to clean up afterwards.
 */
function makeContext(params: MatchTakesParams): {
  ctx: NodeContext<MatchTakesParams>;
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
  const assetFor = (path: string, type: 'audio' | 'words'): Asset => ({
    key: createHash('sha256').update(readFileSync(path)).digest('hex'),
    type,
    path,
    sha256: createHash('sha256').update(readFileSync(path)).digest('hex'),
    bytes: readFileSync(path).byteLength,
    producedBy: { node: 'ingest', kind: 'ingest', kindVersion: '1', inputs: [] },
  });
  const ctx: NodeContext<MatchTakesParams> = {
    params,
    inputs: { words: assetFor(wordsPath, 'words'), audio: assetFor(audioPath, 'audio') },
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
 * Whether a candidate range contains a hand take: at least half of the
 * hand take's duration lies inside the candidate.
 *
 * @param candidateStart - Candidate start in seconds.
 * @param candidateEnd - Candidate end in seconds.
 * @param handStart - Hand take start in seconds.
 * @param handEnd - Hand take end in seconds.
 * @returns True when the overlap covers at least half the hand take.
 */
function containsHandTake(
  candidateStart: number,
  candidateEnd: number,
  handStart: number,
  handEnd: number,
): boolean {
  const overlap = Math.max(0, Math.min(candidateEnd, handEnd) - Math.max(candidateStart, handStart));
  return overlap >= 0.5 * (handEnd - handStart);
}

describe('match-takes on real footage (@real)', () => {
  it.skipIf(!fixturesPresent)(
    'contains the hand-fixed reel 15 takes in its candidate sets',
    async () => {
      mkdirSync(realCacheDir, { recursive: true });
      // The script and presentation fields come from the hand file itself
      // (its script lines are the read.html lines), minus its takes.
      const hand = parseTakesYaml(readFileSync(handTakesPath, 'utf8'));
      const params = MatchTakesParamsSchema.parse({
        script: hand.lines.map((line) => ({
          id: line.id,
          text: line.script,
          ...(line.optional === true ? { optional: true } : {}),
        })),
        title: hand.title,
        key: hand.key,
        port: hand.port,
        source: hand.source,
        proxy: hand.proxy,
        transcript: hand.transcript,
        handles: hand.handles,
        regionPad: hand.region_pad,
        intro: hand.intro,
      });
      const { ctx, runDir } = makeContext(params);
      try {
        const assets = await matchTakesNode.execute(ctx);
        const generated = parseTakesYaml(readFileSync(assets.takes.path, 'utf8'));
        expect(generated.lines.map((line) => line.id)).toEqual(hand.lines.map((line) => line.id));

        let handTotal = 0;
        let contained = 0;
        const misses: string[] = [];
        for (const handLine of hand.lines) {
          const generatedLine = generated.lines.find((line) => line.id === handLine.id);
          const candidates = generatedLine?.takes ?? [];
          expect(
            candidates.length,
            `line ${handLine.id} must offer at least one candidate`,
          ).toBeGreaterThan(0);
          for (const handTake of handLine.takes) {
            handTotal += 1;
            if (
              candidates.some((candidate) =>
                containsHandTake(candidate.start, candidate.end, handTake.start, handTake.end),
              )
            ) {
              contained += 1;
            } else {
              misses.push(`${handLine.id} ${String(handTake.start)}-${String(handTake.end)}`);
            }
          }
        }
        expect(handTotal).toBeGreaterThan(0);
        expect(
          contained / handTotal,
          `hand takes contained ${String(contained)}/${String(handTotal)}; misses: ${misses.join(', ')}`,
        ).toBeGreaterThanOrEqual(MIN_RECALL);

        // The takepick Python loader is the external format contract.
        if (loaderPresent) {
          const loaded = spawnSync(
            'uv',
            [
              'run',
              '--frozen',
              '--project',
              'py/tools/takepick',
              'python',
              '-c',
              'import sys; from pathlib import Path; from takepick.config import ConfigLoader; c = ConfigLoader().load(Path(sys.argv[1])); print(len(c.lines))',
              assets.takes.path,
            ],
            {
              cwd: repoRoot,
              encoding: 'utf8',
              timeout: 240_000,
              env: {
                ...process.env,
                UV_CACHE_DIR:
                  process.env.UV_CACHE_DIR ?? join(homedir(), '.cache/cutroom/uv-cache'),
              },
            },
          );
          expect(loaded.status, loaded.stderr).toBe(0);
          expect(Number(loaded.stdout.trim())).toBe(hand.lines.length);
        }
      } finally {
        rmSync(runDir, { recursive: true, force: true });
      }
    },
    900_000,
  );
});
