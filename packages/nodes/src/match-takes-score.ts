import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { BridgeResponse, RunBridgeOptions } from '@cutwright/bridge';
import type { Asset, NodeContext } from '@cutwright/core';
import { applyBridgeScores } from '@cutwright/takes';
import type { BridgeScoreRow, MatchedLine } from '@cutwright/takes';
import { z } from 'zod';

import {
  errorDetail,
  forwardBridgeLog,
  processFailure,
  throwToolFailure,
} from './internal/bridge-helpers.js';
import { MATCH_TAKES_MEMORY_MB, matchInputFailure } from './match-takes-silence.js';
import type { MatchTakesParams } from './match-takes-params.js';

/**
 * Bridge scoring of the `match-takes` node (task P4.01): sends the
 * discovery candidates to the Python takepick `score` operation and
 * applies its rows authoritatively. Split from `match-takes.ts` so
 * the node kind stays the thin wiring over its inputs, scoring and
 * presentation steps.
 */

/**
 * The bridge runner operations call: the real runner by default, or a
 * fake in tests so the node's mapping can be exercised without
 * spawning Python.
 */
export type MatchTakesBridgeRunner = (options: RunBridgeOptions) => Promise<BridgeResponse>;

/** One scored take row as the Python score operation writes it. */
const ScoreRowSchema = z
  .strictObject({
    lineId: z.string().min(1),
    takeNumber: z.number().int().positive(),
    start: z.number().nonnegative(),
    end: z.number().positive(),
    score: z.number().min(0).max(1),
    coverage: z.number().min(0).max(1),
    silenceScore: z.number().min(0).max(1),
    repeatedPrefixWords: z.number().int().nonnegative(),
    reasons: z.array(z.string()),
  })
  .refine((row) => row.end > row.start, {
    error: 'A score row end must be after its start.',
  });

/** The `scores.json` document of the score operation, at this boundary. */
const ScoresFileSchema = z.strictObject({
  scores: z.array(ScoreRowSchema),
});

/**
 * Scores the matched lines through the Python `score` bridge: sends
 * every timed candidate, forwards non-error findings, reads and
 * validates `scores.json`, and applies the rows authoritatively.
 *
 * @param ctx - The node context of the run.
 * @param bridgeRunner - The bridge runner to call.
 * @param wordsAsset - The words input asset, sent as the bridge words input.
 * @param matchedLines - Lines with discovery candidates.
 * @returns The scored lines and the scores file path.
 * @throws {CutwrightError} From the bridge tool, or `CR-E3701`/`CR-E2001` for unreadable scores.
 */
export async function scoreCandidates(
  ctx: NodeContext<MatchTakesParams>,
  bridgeRunner: MatchTakesBridgeRunner,
  wordsAsset: Asset,
  matchedLines: readonly MatchedLine[],
): Promise<{ scoredLines: MatchedLine[]; scoresPath: string }> {
  // The bridge scores every timed candidate; untimed ranges have no
  // words to score and stay marked for the owner to hear.
  const response = await bridgeRunner({
    tool: 'takepick',
    operation: 'score',
    params: {
      lines: matchedLines.map((line) => ({
        id: line.id,
        script: line.script,
        takes: line.takes
          .filter((take) => !take.wordsNotTimed)
          .map((take) => ({ start: take.start, end: take.end })),
      })),
    },
    inputs: { words: wordsAsset.path },
    // The bridge writes scores.json into its outDir, so that folder
    // must stage inside ctx.tmpDir (a distinct bridge-scores subfolder,
    // separate from takes.yaml): the executor only publishes outputs
    // returned from the temporary directory and rejects any other path.
    outDir: join(ctx.tmpDir, 'bridge-scores'),
    tmpDir: ctx.tmpDir,
    memoryMb: MATCH_TAKES_MEMORY_MB,
    signal: ctx.signal,
    onLog: (line) => {
      forwardBridgeLog(line, ctx.log);
    },
  });
  for (const item of response.findings) {
    if (item.severity !== 'error') {
      ctx.findings.add(item);
    }
  }
  if (!response.ok) {
    throwToolFailure(response.findings, 'takepick', response.stderrTail);
  }
  const scoresPath = response.outputs.scores;
  if (scoresPath === undefined) {
    throw processFailure(
      'The takepick tool reported success without a scores output.',
      'Fix the takepick tool so it returns its scores output, or check its log.',
      { reason: 'missing-output', output: 'scores' },
    );
  }
  let scoresText: string;
  try {
    scoresText = await readFile(scoresPath, 'utf8');
  } catch (error) {
    throw processFailure(
      'The scores output of the takepick tool could not be read.',
      'Check that the takepick tool finished writing its scores output.',
      { reason: 'unreadable-scores', path: scoresPath, detail: errorDetail(error) },
      error,
    );
  }
  let scoresValue: unknown;
  try {
    scoresValue = JSON.parse(scoresText) as unknown;
  } catch (error) {
    throw matchInputFailure(
      'The scores output of the takepick tool is not valid JSON.',
      'Fix the takepick tool so it writes scores.json as JSON, or check its log.',
      { path: scoresPath, detail: errorDetail(error) },
      error,
    );
  }
  const scoresParsed = ScoresFileSchema.safeParse(scoresValue);
  if (!scoresParsed.success) {
    throw matchInputFailure(
      'The scores output of the takepick tool does not follow the score rows shape.',
      'Fix the takepick tool so its scores rows carry lineId, takeNumber, times, score, coverage, silenceScore, repeatedPrefixWords and reasons.',
      {
        issues: scoresParsed.error.issues.slice(0, 5).map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      },
    );
  }
  const scoreRows: BridgeScoreRow[] = scoresParsed.data.scores;
  return { scoredLines: applyBridgeScores(matchedLines, scoreRows), scoresPath };
}
