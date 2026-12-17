import { runBridgeNode } from '@cutwright/bridge';
import type { Asset, NodeContext, NodeKind } from '@cutwright/core';
import { MATCH_NO_CANDIDATE_CODE, matchFinding, matchScriptToWords } from '@cutwright/takes';
import type { MatchedLine } from '@cutwright/takes';

import { processFailure, stampJsonAsset } from './internal/bridge-helpers.js';
import { loadAlignedWords, resolveScriptLines } from './match-takes-inputs.js';
import { MATCH_TAKES_NODE_VERSION, MatchTakesParamsSchema } from './match-takes-params.js';
import type { MatchTakesParams } from './match-takes-params.js';
import { resolvePresentation, writeTakesAsset } from './match-takes-presentation.js';
import { scoreCandidates } from './match-takes-score.js';
import type { MatchTakesBridgeRunner } from './match-takes-score.js';
import {
  DEFAULT_SILENCE_DB,
  DEFAULT_SILENCE_MIN_SECONDS,
  MATCH_TAKES_MEMORY_MB,
  matchInputFailure,
  measureSpeechBurstsWithFfmpeg,
} from './match-takes-silence.js';
import type { MeasureSpeechBursts } from './match-takes-silence.js';

export { MatchTakesParamsSchema } from './match-takes-params.js';
export type { MatchTakesBridgeRunner } from './match-takes-score.js';
export type { MatchTakesParams } from './match-takes-params.js';
export {
  MATCH_TAKES_MEMORY_MB,
  buildSilenceDetectArgs,
  parseSilenceLines,
  speechBurstsFromSilences,
} from './match-takes-silence.js';
export type {
  MeasureSpeechBursts,
  MeasureSpeechBurstsOptions,
  SilenceSpan,
} from './match-takes-silence.js';

/**
 * The `match-takes` node kind (task P4.01): match the script lines to
 * the aligned words, find the takes the transcriber skipped from the
 * audio level, have the Python takepick `score` operation re-score the
 * timed candidates (word coverage, false starts, lead and tail
 * silence), and write `edit/takes.yaml` in the picker format. Discovery
 * and assignment live in `@cutwright/takes`; this kind is the thin wiring
 * (inputs in `match-takes-inputs.ts`, bridge scoring in
 * `match-takes-score.ts`, presentation and the takes write in
 * `match-takes-presentation.ts`, the audio level measure in
 * `match-takes-silence.ts`), like `align` and `transcribe` are thin
 * over their tools.
 *
 * Deterministic: the same script, words and audio give the same
 * candidates and scores (silencedetect and the Ghost scoring are pure
 * functions of their inputs), so the kind promises byte-identical
 * outputs across runs.
 */

/**
 * Injectable seams of the `match-takes` node kind.
 */
export interface MatchTakesNodeDeps {
  /** Bridge runner to invoke; defaults to the real runner. */
  bridgeRunner?: MatchTakesBridgeRunner;
  /** Burst measure to invoke; defaults to ffmpeg silencedetect. */
  measureSpeechBursts?: MeasureSpeechBursts;
}

/**
 * Warns once per script line that ended with no candidate take at
 * all. Optional lines (including expanded split parts, which are
 * optional by default) never warn: leaving them out is a valid pick.
 *
 * @param ctx - The node context of the run.
 * @param scoredLines - Lines after bridge scoring.
 */
function warnLinesWithoutCandidates(
  ctx: NodeContext<MatchTakesParams>,
  scoredLines: readonly MatchedLine[],
): void {
  for (const line of scoredLines) {
    if (line.takes.length === 0 && !line.optional) {
      ctx.findings.add(
        matchFinding(MATCH_NO_CANDIDATE_CODE, {
          message: `Script line ${line.id} has no candidate take.`,
          location: { node: 'match-takes' },
          data: { lineId: line.id },
        }),
      );
    }
  }
}

/**
 * Creates the `match-takes` node kind around its injected seams.
 *
 * @param deps - Bridge runner and burst measure overrides for tests.
 * @returns The `match-takes` node kind.
 */
export function createMatchTakesNode(
  deps: MatchTakesNodeDeps = {},
): NodeKind<MatchTakesParams, { takes: 'report'; scores: 'json' }> {
  const bridgeRunner = deps.bridgeRunner ?? runBridgeNode;
  const measureSpeechBursts = deps.measureSpeechBursts ?? measureSpeechBurstsWithFfmpeg;
  return {
    kind: 'match-takes',
    version: MATCH_TAKES_NODE_VERSION,
    params: MatchTakesParamsSchema,
    inputs: { words: 'words', audio: 'audio' },
    outputs: { takes: 'report', scores: 'json' },
    resources: { memoryMb: MATCH_TAKES_MEMORY_MB },
    deterministic: true,
    // The script file's content feeds every cache key: editing it in
    // place (same scriptPath param) must not serve stale takes.
    // The executor passes the raw spec params here, so the shape is
    // read defensively before the schema has parsed it.
    paramFilePaths: (params: unknown): string[] => {
      if (typeof params !== 'object' || params === null) {
        return [];
      }
      const scriptPath: unknown = (params as { scriptPath?: unknown }).scriptPath;
      return typeof scriptPath === 'string' && scriptPath !== '' ? [scriptPath] : [];
    },
    /**
     * Runs past 50 lines on purpose: the node-kind interface is this
     * one `execute` method, which must validate both inputs, refuse
     * unsupported params, resolve the presentation, then chain
     * script/words loading, burst measurement, matching, bridge
     * scoring, warnings and both asset stamps in one dispatch (the
     * same shape as `align.ts`); splitting it would only move the
     * wiring checks into helpers that still need the whole context.
     */
    async execute(ctx: NodeContext<MatchTakesParams>): Promise<Record<'takes' | 'scores', Asset>> {
      const wordsAsset = ctx.inputs.words;
      if (wordsAsset === undefined) {
        throw processFailure(
          'The match-takes node has no words input.',
          'Connect a words asset to the words input of the match-takes node.',
          { reason: 'missing-input', input: 'words' },
        );
      }
      const audioAsset = ctx.inputs.audio;
      if (audioAsset === undefined) {
        throw processFailure(
          'The match-takes node has no audio input.',
          'Connect an audio asset to the audio input of the match-takes node.',
          { reason: 'missing-input', input: 'audio' },
        );
      }
      // TODO(#P4.02|lane-d): explicit takes.from assignments are rejected; fix when the picks node (P4.02) can consume explicit assignments from the compiler.
      if (ctx.params.takes !== undefined && ctx.params.takes.from !== 'auto') {
        throw matchInputFailure(
          'Explicit take assignments are not matched automatically yet.',
          'Remove the takes list from the edit, or set takes.from to auto so takes are matched from the script.',
          { reason: 'explicit-takes' },
        );
      }
      // Presentation resolves before any file or bridge work, so a
      // compiler-shaped run (no presentation fields yet) fails fast
      // and writes nothing that could be cached.
      const presentation = resolvePresentation(ctx.params);

      const scriptLines = await resolveScriptLines(ctx);
      const alignedWords = await loadAlignedWords(wordsAsset);

      const bursts = await measureSpeechBursts(audioAsset.path, {
        silenceDb: ctx.params.silenceDb ?? DEFAULT_SILENCE_DB,
        silenceMinSeconds: ctx.params.silenceMinSeconds ?? DEFAULT_SILENCE_MIN_SECONDS,
        signal: ctx.signal,
      });
      const matched = matchScriptToWords(scriptLines, alignedWords, bursts, {
        ...(ctx.params.maxCandidatesPerLine !== undefined
          ? { maxCandidatesPerLine: ctx.params.maxCandidatesPerLine }
          : {}),
        ...(ctx.params.minCoverage !== undefined ? { minCoverage: ctx.params.minCoverage } : {}),
      });

      const { scoredLines, scoresPath } = await scoreCandidates(
        ctx,
        bridgeRunner,
        wordsAsset,
        matched.lines,
      );
      warnLinesWithoutCandidates(ctx, scoredLines);

      const totalTakes = scoredLines.reduce((sum, line) => sum + line.takes.length, 0);
      ctx.log.info(
        `Matched ${String(totalTakes)} candidate takes for ${String(scoredLines.length)} script lines.`,
        {
          lines: scoredLines.length,
          takes: totalTakes,
          unassignedBursts: matched.unassignedBursts.length,
        },
      );

      const takesAsset = await writeTakesAsset(
        ctx,
        presentation,
        [wordsAsset.key, audioAsset.key],
        scoredLines,
      );
      const scoresAsset = await stampJsonAsset({
        outputPath: scoresPath,
        assetType: 'json',
        node: 'match-takes',
        kind: 'match-takes',
        kindVersion: MATCH_TAKES_NODE_VERSION,
        inputs: [wordsAsset.key, audioAsset.key],
        outputName: 'scores',
        toolName: 'takepick',
      });
      return { takes: takesAsset, scores: scoresAsset };
    },
  };
}

/**
 * The `match-takes` node kind with the real bridge runner and the real
 * ffmpeg burst measure: the shared instance planners and executors
 * register.
 */
export const matchTakesNode: NodeKind<MatchTakesParams, { takes: 'report'; scores: 'json' }> =
  createMatchTakesNode();
