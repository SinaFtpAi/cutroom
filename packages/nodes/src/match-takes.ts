import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import type { BridgeResponse, RunBridgeOptions } from '@cutroom/bridge';
import { runBridgeNode } from '@cutroom/bridge';
import type { Asset, NodeContext, NodeKind } from '@cutroom/core';
import {
  ScriptFileSchema,
  TakesSchema,
  expandScriptLines,
  normalizeScriptEntries,
} from '@cutroom/schema';
import type { ScriptLine } from '@cutroom/schema';
import {
  MATCH_NO_CANDIDATE_CODE,
  applyBridgeScores,
  buildTakesDocument,
  matchFinding,
  matchScriptToWords,
  parseAlignedWords,
  parseScriptYaml,
  renderTakesYaml,
} from '@cutroom/takes';
import type { BridgeScoreRow, MatchedLine, TimedWord } from '@cutroom/takes';
import { z } from 'zod';

import {
  errorDetail,
  forwardBridgeLog,
  processFailure,
  stampJsonAsset,
  throwToolFailure,
} from './internal/bridge-helpers.js';
import { tempSiblingPath } from './internal/media-helpers.js';
import {
  DEFAULT_SILENCE_DB,
  DEFAULT_SILENCE_MIN_SECONDS,
  MATCH_TAKES_MEMORY_MB,
  measureSpeechBurstsWithFfmpeg,
  matchInputFailure,
} from './match-takes-silence.js';
import type { MeasureSpeechBursts } from './match-takes-silence.js';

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
 * and assignment live in `@cutroom/takes`; this kind is the thin wiring
 * (script and words files in, bridge scoring, takes file out), like
 * `align` and `transcribe` are thin over their tools, and the audio
 * level measure lives in `match-takes-silence.ts`.
 *
 * Deterministic: the same script, words and audio give the same
 * candidates and scores (silencedetect and the Ghost scoring are pure
 * functions of their inputs), so the kind promises byte-identical
 * outputs across runs.
 */

/** Default picker port when the edit does not name one: the takepick
 * README example port. */
const DEFAULT_TAKES_PORT = 8768;

/**
 * Default proxy path: the take-picker skill's conventional proxy
 * location relative to the reel folder.
 */
const DEFAULT_PROXY_PATH = 'tmp/take-choice/proxy.mp4';

/** Default preview handles in seconds (the takepick loader default). */
const DEFAULT_HANDLES_SECONDS = 0.4;

/** Default whole-line region padding in seconds (the takepick default). */
const DEFAULT_REGION_PAD_SECONDS = 2;

/** Version of this node kind; bumped when its output can change. */
const MATCH_TAKES_NODE_VERSION = '1' as const;

/**
 * Params of the `match-takes` node kind. `scriptPath` (the compiler's
 * shape) and the inline `script` entries are the two ways to supply the
 * script; the presentation fields name the generated takes file and
 * default to the recorded file names of the words and audio assets.
 * The compiler-shaped `takes.from` is accepted: `auto` matches, an
 * explicit assignment list stops the run with CR-E3701 until a later
 * task consumes it.
 */
export const MatchTakesParamsSchema = z.strictObject({
  scriptPath: z.string().trim().min(1).optional(),
  script: ScriptFileSchema.optional(),
  takes: TakesSchema.optional(),
  title: z.string().trim().min(1).optional(),
  key: z
    .string()
    .regex(/^[a-z0-9-]+$/)
    .optional(),
  port: z.number().int().min(1024).max(65535).optional(),
  source: z.string().trim().min(1).optional(),
  proxy: z.string().trim().min(1).optional(),
  transcript: z.string().trim().min(1).optional(),
  handles: z.number().nonnegative().optional(),
  regionPad: z.number().nonnegative().optional(),
  intro: z.string().trim().min(1).optional(),
  maxCandidatesPerLine: z.number().int().min(1).max(99).optional(),
  minCoverage: z.number().positive().max(1).optional(),
  silenceDb: z.number().optional(),
  silenceMinSeconds: z.number().positive().optional(),
});

/**
 * Parsed params of the `match-takes` node kind.
 */
export type MatchTakesParams = z.infer<typeof MatchTakesParamsSchema>;

/**
 * The bridge runner operations call: the real runner by default, or a
 * fake in tests so the node's mapping can be exercised without
 * spawning Python.
 */
export type MatchTakesBridgeRunner = (options: RunBridgeOptions) => Promise<BridgeResponse>;

/**
 * Injectable seams of the `match-takes` node kind.
 */
export interface MatchTakesNodeDeps {
  /** Bridge runner to invoke; defaults to the real runner. */
  bridgeRunner?: MatchTakesBridgeRunner;
  /** Burst measure to invoke; defaults to ffmpeg silencedetect. */
  measureSpeechBursts?: MeasureSpeechBursts;
}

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
 * Resolves the script lines of one run: the compiler's `scriptPath`
 * wins over inline entries, and both expand split parts to picker
 * lines.
 *
 * @param ctx - The node context of the run.
 * @returns The flat script lines.
 * @throws {CutroomError} `CR-E3701` when no script is named or the file cannot be read.
 */
async function resolveScriptLines(ctx: NodeContext<MatchTakesParams>): Promise<ScriptLine[]> {
  if (ctx.params.scriptPath !== undefined) {
    let scriptText: string;
    try {
      scriptText = await readFile(ctx.params.scriptPath, 'utf8');
    } catch (error) {
      throw matchInputFailure(
        `Could not read the script file ${ctx.params.scriptPath}.`,
        'Check that the script file named by scriptPath exists and is readable.',
        { path: ctx.params.scriptPath, detail: errorDetail(error) },
        error,
      );
    }
    return parseScriptYaml(scriptText);
  }
  if (ctx.params.script !== undefined) {
    return expandScriptLines(normalizeScriptEntries(ctx.params.script));
  }
  throw matchInputFailure(
    'The match-takes node has no script to match.',
    'Set scriptPath to the edit script file, or pass the script lines inline.',
    { reason: 'missing-script' },
  );
}

/**
 * Reads and parses the aligned-words asset of one run.
 *
 * @param wordsAsset - The words input asset.
 * @returns The timed words.
 * @throws {CutroomError} `CR-E3701` when the file is unreadable, not JSON, or not a transcript.
 */
async function loadAlignedWords(wordsAsset: Asset): Promise<TimedWord[]> {
  let wordsText: string;
  try {
    wordsText = await readFile(wordsAsset.path, 'utf8');
  } catch (error) {
    throw matchInputFailure(
      `Could not read the words file ${wordsAsset.path}.`,
      'Check that the words asset finished writing, or re-run the align node.',
      { path: wordsAsset.path, detail: errorDetail(error) },
      error,
    );
  }
  let wordsValue: unknown;
  try {
    wordsValue = JSON.parse(wordsText) as unknown;
  } catch (error) {
    throw matchInputFailure(
      `The words file ${wordsAsset.path} is not valid JSON.`,
      'Re-run the align node so the words file is rewritten as JSON.',
      { path: wordsAsset.path, detail: errorDetail(error) },
      error,
    );
  }
  return parseAlignedWords(wordsValue);
}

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
 * @throws {CutroomError} From the bridge tool, or `CR-E3701`/`CR-E2001` for unreadable scores.
 */
async function scoreCandidates(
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
    outDir: ctx.outDir,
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
 * Builds the takes document, writes `takes.yaml` atomically (temp
 * sibling, then rename, so no half-written output survives a failure
 * per constitution C4), and stamps the takes asset.
 *
 * @param ctx - The node context of the run.
 * @param wordsAsset - The words input asset.
 * @param audioAsset - The audio input asset.
 * @param scoredLines - Lines after bridge scoring.
 * @returns The stamped takes asset.
 */
async function writeTakesAsset(
  ctx: NodeContext<MatchTakesParams>,
  wordsAsset: Asset,
  audioAsset: Asset,
  scoredLines: readonly MatchedLine[],
): Promise<Asset> {
  // TODO(lane-d): presentation fields fall back to invented defaults here because the compiler passes only scriptPath and takes; fix when Lane A wires title, source, proxy, transcript and silence settings through compile.ts.
  const document = buildTakesDocument(
    {
      title: ctx.params.title ?? 'Takes',
      key: ctx.params.key ?? 'takes',
      port: ctx.params.port ?? DEFAULT_TAKES_PORT,
      source: ctx.params.source ?? basename(audioAsset.path),
      proxy: ctx.params.proxy ?? DEFAULT_PROXY_PATH,
      transcript: ctx.params.transcript ?? basename(wordsAsset.path),
      handles: ctx.params.handles ?? DEFAULT_HANDLES_SECONDS,
      regionPad: ctx.params.regionPad ?? DEFAULT_REGION_PAD_SECONDS,
      intro:
        ctx.params.intro ??
        'Pick one take for every line. Takes marked words not timed were found from the audio level; listen before picking them.',
    },
    scoredLines,
  );
  const yamlText = renderTakesYaml(document);

  const takesPath = join(ctx.outDir, 'takes.yaml');
  const tempPath = tempSiblingPath(takesPath);
  try {
    await mkdir(ctx.outDir, { recursive: true });
    await writeFile(tempPath, yamlText, 'utf8');
    await rename(tempPath, takesPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw processFailure(
      `Could not write the takes file ${takesPath}.`,
      'Check that the output directory exists, is writable and has enough free space.',
      { path: takesPath, detail: errorDetail(error) },
      error,
    );
  }

  return stampJsonAsset({
    outputPath: takesPath,
    assetType: 'report',
    node: 'match-takes',
    kind: 'match-takes',
    kindVersion: MATCH_TAKES_NODE_VERSION,
    inputs: [wordsAsset.key, audioAsset.key],
    outputName: 'takes',
    toolName: 'match-takes',
  });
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
      // TODO(lane-d): explicit takes.from assignments are rejected; fix when the picks node (P4.02) can consume explicit assignments from the compiler.
      if (ctx.params.takes !== undefined && ctx.params.takes.from !== 'auto') {
        throw matchInputFailure(
          'Explicit take assignments are not matched automatically yet.',
          'Remove the takes list from the edit, or set takes.from to auto so takes are matched from the script.',
          { reason: 'explicit-takes' },
        );
      }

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

      const takesAsset = await writeTakesAsset(ctx, wordsAsset, audioAsset, scoredLines);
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
