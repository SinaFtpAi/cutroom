import { runBridgeNode } from '@cutroom/bridge';
import type { BridgeResponse, RunBridgeOptions } from '@cutroom/bridge';
import { CutroomError, finding } from '@cutroom/core';
import type { Asset, NodeContext, NodeKind } from '@cutroom/core';
import { EditSchema } from '@cutroom/schema';
import type { Edit, StationName } from '@cutroom/schema';
import { z } from 'zod';

import { privateBridgeOutDir, processFailure } from './internal/bridge-helpers.js';
import { runSingleOutputBridgeOperation } from './internal/single-output.js';

/**
 * The `clips` node kind and the `make-clips` builder (task P14.10,
 * feature F-146): short-form candidates from a long edit's aligned
 * transcript, and one reel edit per chosen candidate.
 *
 * The node is a thin bridge caller over the Python `clips` tool's
 * `find` operation: it forwards the wired transcript (and the
 * optional face-track JSON, when one is wired) and stamps the
 * returned candidate manifest as a `json` asset. The finder scores
 * contiguous sentence windows on a five-part rubric and greedily
 * keeps non-overlapping winners, so every candidate starts and ends
 * on a phrase edge with word-safe padded cut edges.
 *
 * {@link buildClipReelEdits} is the `make-clips` agent action's
 * builder (P12.08): it turns the candidates a person chose into one
 * schema-valid reel edit per candidate, cut from the same source
 * media, entering the line at station 2 because the clip range, hook
 * and crop were already decided upstream. The builder is pure: it
 * writes no files and registers no action, so the action registry
 * can call it inside its own versioned writes.
 */

/**
 * Memory cap for one clips run, in megabytes: the finder holds the
 * transcript words and sentence windows in memory, which for a
 * multi-hour talk is still a few tens of megabytes of text.
 */
export const CLIPS_MEMORY_MB = 1024;

/**
 * Bridge timeout for one find, in milliseconds. The search itself is
 * pure text work (a 10-minute transcript scores in well under a
 * second), but a cold `uv` project sync on the first run in a fresh
 * worktree can take minutes.
 */
const CLIPS_TIMEOUT_MS = 10 * 60_000;

/**
 * Version of this node kind; bumped when its output can change, and
 * part of every cache key and of each produced asset's provenance.
 */
const CLIPS_NODE_VERSION = '1' as const;

/**
 * Factory station a clip reel enters the line at, by the task's
 * number: station 2. The candidate already carries its decided
 * range, rubric reason and crop, so the reel skips the script step
 * and enters with its range made; the single source leaves the
 * station-2 pick one choice.
 */
export const CLIPS_ENTRY_STATION = 2;

/**
 * Name of {@link CLIPS_ENTRY_STATION} in the factory vocabulary
 * (`factory.md` section 3 numbers its stations from 1, and the
 * schema's `STATION_NAMES` keeps that order): station 2 is
 * `takes`. The name is written out here, not derived by indexing,
 * so the pair stays readable; a test pins the two against
 * `STATION_NAMES` so they cannot drift apart silently.
 */
export const CLIPS_ENTRY_STATION_NAME: StationName = 'takes';

/**
 * Rounding slack, in seconds, for the sentence-containment check in
 * {@link buildClipReelEdits}. The finder rounds candidate edges and
 * sentence edges separately to three decimals, so a sentence can sit
 * at most this far outside its candidate in a genuine manifest; a
 * hand-edited one falls outside by far more.
 */
const SENTENCE_CONTAINMENT_TOLERANCE_SECONDS = 0.001;

/**
 * Params of the `clips` node kind, validated at the boundary before
 * execution and mirrored by the clips tool's pydantic request model
 * where the fields cross the bridge. The duration window itself is
 * checked again in `execute` (an inverted window is `CR-E4307`)
 * because the schema must stay open for preset files that only set
 * one bound and inherit the other from the preset merge.
 */
export const ClipsParamsSchema = z.strictObject({
  /** Shortest accepted clip, in seconds. */
  minDurationSeconds: z
    .number()
    .positive()
    .default(25)
    .describe('Shortest accepted clip in seconds; the default window is 25 to 50 seconds.'),
  /** Longest accepted clip, in seconds; must exceed the minimum. */
  maxDurationSeconds: z
    .number()
    .positive()
    .default(50)
    .describe('Longest accepted clip in seconds; must be above minDurationSeconds.'),
  /** Most non-overlapping candidates the finder may select. */
  topN: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(3)
    .describe('Maximum number of non-overlapping candidates to select.'),
  /** Lowest rubric score (0 to 1) a candidate must reach. */
  minScore: z
    .number()
    .min(0)
    .max(1)
    .default(0.5)
    .describe('Lowest five-part rubric score, from 0 to 1, a candidate must reach.'),
});

/**
 * Parsed params of the `clips` node kind.
 */
export type ClipsParams = z.infer<typeof ClipsParamsSchema>;

/**
 * One sentence span inside a clip candidate: a complete phrase with
 * its source-time bounds, on which the builder hangs one edit
 * segment.
 */
export interface ClipSentence {
  /** Sentence start in source seconds. */
  startSeconds: number;
  /** Sentence end in source seconds. */
  endSeconds: number;
  /** The sentence text as transcribed. */
  text: string;
}

/**
 * The vertical delivery safe zone a candidate was scored against:
 * the 1080x1920 canvas and the bands the platform UI covers, plus
 * whether an editor must confirm the crop before the clip is cut.
 */
export interface ClipSafeZone {
  /** Canvas width in pixels. */
  width: number;
  /** Canvas height in pixels. */
  height: number;
  /** Selected crop mode, such as `face-track 9:16`. */
  crop: string;
  /** Top band in pixels the platform UI covers. */
  topReserved: number;
  /** Bottom band in pixels the platform UI covers. */
  bottomReserved: number;
  /** True when an editor must confirm the crop first. */
  needsManualCheck: boolean;
}

/**
 * One clip candidate from the clips manifest: a non-overlapping
 * short-form window with its score, hook window, chosen crop and
 * the sentence spans a reel edit is built from. Frame bounds arrive
 * at the finder's frame rate; the builder cuts in seconds at the
 * edit-spec edge, where the compiler converts to frames once.
 */
export interface ClipCandidate {
  /** Candidate id assigned by the finder, such as `short-01`. */
  id: string;
  /** Cut start in source seconds, padded outside the first word. */
  startSeconds: number;
  /** Cut end in source seconds, padded outside the last word. */
  endSeconds: number;
  /** Candidate length in seconds inside the accepted window. */
  durationSeconds: number;
  /** Cut start frame at the finder's frame rate. */
  startFrame: number;
  /** Cut end frame at the finder's frame rate. */
  endFrame: number;
  /** Weighted five-part rubric score from 0 to 1. */
  score: number;
  /** Hook component of the rubric score, from 0 to 1. */
  hookScore: number;
  /** Opening sentence window in source seconds, when the finder scored one. */
  hookWindow?: { startSeconds: number; endSeconds: number } | undefined;
  /** Vertical canvas and reserved bands the crop was checked against. */
  safeZone9x16?: ClipSafeZone | undefined;
  /** Readable rubric breakdown, such as `hook=0.95, standalone=0.90`. */
  reason: string;
  /** Selection state from the finder; chosen candidates carry `selected`. */
  result?: string | undefined;
  /** The spoken text of the candidate window. */
  text: string;
  /** Transcript segment indexes the window covers. */
  segmentIndices: number[];
  /** Crop mode the finder selected for the window. */
  selectedCrop: string;
  /** Sentence spans of the window; the builder cuts one segment per sentence. */
  sentences?: ClipSentence[] | undefined;
}

/**
 * Options for {@link buildClipReelEdits}: the preset and the single
 * source every chosen candidate is cut from. One source is the
 * `make-clips` contract: clips come from the same long edit the
 * transcript was aligned from.
 */
export interface BuildClipReelEditsOptions {
  /** Preset path of the reel edits, such as `sina/reel`. */
  preset: string;
  /** Source id the segments reference, such as `A`. */
  sourceId: string;
  /** Source media path relative to the workspace, such as `footage/long.mov`. */
  sourcePath: string;
}

/**
 * One built clip reel edit: the candidate it came from, the station
 * it enters the line at, and the schema-valid edit spec itself.
 */
export interface ClipReelEdit {
  /** Id of the candidate this edit was built from. */
  candidateId: string;
  /** Station the edit enters the line at; always {@link CLIPS_ENTRY_STATION}. */
  entryStation: typeof CLIPS_ENTRY_STATION;
  /** Name of the entry station; always {@link CLIPS_ENTRY_STATION_NAME}. */
  entryStationName: StationName;
  /** The reel edit spec, ready for the action registry to version and write. */
  edit: Edit;
}

/**
 * The bridge runner operations call: the real runner by default, or
 * a fake in unit tests so the node's mapping can be exercised
 * without spawning Python.
 */
export type ClipsBridgeRunner = (options: RunBridgeOptions) => Promise<BridgeResponse>;

/**
 * Builds a registered error for one clips failure.
 *
 * @param code - Registered finding code, such as `CR-E4307`.
 * @param message - One sentence naming what went wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @returns The error to throw.
 */
function clipsFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutroomError {
  return new CutroomError(finding(code, { message, hint, data }));
}

/**
 * Refuses an inverted duration window before the tool is called, so
 * the user fixes the preset instead of reading a tool log.
 *
 * @param params - Already-parsed clips params.
 * @throws {CutroomError} `CR-E4307` when the minimum is not below the maximum.
 */
function assertValidClipsWindow(params: ClipsParams): void {
  if (params.minDurationSeconds >= params.maxDurationSeconds) {
    throw clipsFailure(
      'CR-E4307',
      `minDurationSeconds (${String(params.minDurationSeconds)}s) must be below maxDurationSeconds (${String(params.maxDurationSeconds)}s).`,
      'Set minDurationSeconds below maxDurationSeconds in the clips node params.',
      {
        minDurationSeconds: params.minDurationSeconds,
        maxDurationSeconds: params.maxDurationSeconds,
      },
    );
  }
}

/**
 * Builds the `clips` node kind around one bridge runner.
 *
 * Execution runs the Python `find` operation over the `transcript`
 * input (plus the optional `faceTrack` input when wired), forwards
 * its log lines and findings to the context sinks, throws its first
 * error finding on failure, and stamps the finished manifest file
 * (hash, size and provenance) as the `candidates` asset. The
 * timeline frame rate travels with the params so the manifest's
 * frame bounds land on this edit's own frames.
 *
 * @param runner - Bridge runner to invoke; defaults to the real runner.
 * @returns The `clips` node kind.
 */
export function createClipsNode(
  runner: ClipsBridgeRunner = runBridgeNode,
): NodeKind<ClipsParams, { candidates: 'json' }> {
  return {
    kind: 'clips',
    version: CLIPS_NODE_VERSION,
    params: ClipsParamsSchema,
    inputs: { transcript: 'words' },
    // The face track only steers the crop choice; without one every
    // candidate is stamped `editor-override-needed` and a person
    // confirms the crop at the gate, so the port stays optional.
    optionalInputs: { faceTrack: 'json' },
    outputs: { candidates: 'json' },
    // Pure text work over word timings: no media decode and no GPU,
    // so the node takes neither the heavy lock nor a 4K decoder
    // slot (constitution C9); the memory cap still bounds the run.
    resources: { memoryMb: CLIPS_MEMORY_MB },
    deterministic: true,
    async execute(ctx: NodeContext<ClipsParams>): Promise<{ candidates: Asset }> {
      const transcript = ctx.inputs.transcript;
      if (transcript === undefined) {
        throw processFailure(
          'The clips node has no transcript input.',
          'Connect an aligned transcript asset to the transcript input of the clips node.',
          { reason: 'missing-input', input: 'transcript' },
        );
      }
      assertValidClipsWindow(ctx.params);
      const faceTrack: Asset | undefined = ctx.inputs.faceTrack;
      // The shared single-output helper forwards findings and log
      // lines, throws the tool's first error on failure, hashes the
      // manifest (streamed), and joins the wired face track to the
      // stamped provenance so runs with and without one never share
      // a cache identity.
      const candidates = await runSingleOutputBridgeOperation({
        tool: 'clips',
        operation: 'find',
        outputName: 'candidates',
        inputName: 'transcript',
        outputType: 'json',
        params: {
          minDurationSeconds: ctx.params.minDurationSeconds,
          maxDurationSeconds: ctx.params.maxDurationSeconds,
          topN: ctx.params.topN,
          minScore: ctx.params.minScore,
          fps: ctx.rate.num / ctx.rate.den,
        },
        input: transcript,
        ...(faceTrack === undefined ? {} : { additionalInputs: { faceTrack } }),
        outDir: await privateBridgeOutDir(ctx.tmpDir),
        tmpDir: ctx.tmpDir,
        signal: ctx.signal,
        log: ctx.log,
        findings: ctx.findings,
        runner,
        memoryMb: CLIPS_MEMORY_MB,
        timeoutMs: CLIPS_TIMEOUT_MS,
        kind: 'clips',
        kindVersion: CLIPS_NODE_VERSION,
      });
      return { candidates };
    },
  };
}

/**
 * The `clips` node kind with the real bridge runner: the shared
 * instance planners and executors register.
 */
export const clipsNode: NodeKind<ClipsParams, { candidates: 'json' }> = createClipsNode();

/**
 * Builds one schema-valid reel edit per chosen candidate (the
 * `make-clips` builder): segments are the candidate's sentence
 * spans in order, or one segment over the whole candidate range
 * when the finder supplied no sentences. The title is the opening
 * sentence, because a clip is named by its hook. Chosen candidates
 * must be non-empty with unique ids, nonnegative positive ranges and
 * no overlaps, mirroring the finder's own guarantees for hand-picked
 * subsets; every sentence must also lie inside its candidate (within
 * the finder's 0.001s rounding tolerance), and `preset`, `sourceId`
 * and `sourcePath` must be non-empty. Each built edit is parsed with
 * `EditSchema` before it is returned, so the schema-valid claim above
 * is enforced here rather than trusted.
 *
 * @param candidates - The candidates a person chose, in any order.
 * @param options - Preset and the single source all clips cut from.
 * @returns One built edit per candidate, sorted by candidate start.
 * @throws {CutroomError} `CR-E4307` on an empty choice, a duplicate
 *   id, a negative time, a non-positive candidate or sentence range,
 *   overlapping candidates or sentences, a sentence outside its
 *   candidate, an empty preset/source field, or an edit the schema
 *   rejects.
 */
export function buildClipReelEdits(
  candidates: readonly ClipCandidate[],
  options: BuildClipReelEditsOptions,
): ClipReelEdit[] {
  // The preset and source fields land verbatim in every built edit;
  // an empty one would only surface later as a schema rejection far
  // from the choice that caused it, so refuse it here by name.
  for (const field of ['preset', 'sourceId', 'sourcePath'] as const) {
    if (options[field].trim() === '') {
      throw clipsFailure(
        'CR-E4307',
        `The ${field} for clip reel edits must not be empty.`,
        `Set a non-empty ${field}, then build the clip reels again.`,
        { field },
      );
    }
  }
  if (candidates.length === 0) {
    throw clipsFailure(
      'CR-E4307',
      'No clip candidates were chosen to build reel edits from.',
      'Choose at least one candidate from the clips manifest, then build the clip reels again.',
      { candidateCount: 0 },
    );
  }
  const seenIds = new Set<string>();
  for (const candidate of candidates) {
    // Source times are nonnegative by contract (the edit schema's
    // `SecondsSchema`); a negative candidate start would otherwise
    // become a segment the schema rejects.
    if (candidate.startSeconds < 0 || candidate.endSeconds < 0) {
      throw clipsFailure(
        'CR-E4307',
        `Clip candidate ${candidate.id} has a negative time (${String(candidate.startSeconds)}s to ${String(candidate.endSeconds)}s).`,
        'Use nonnegative candidate times in the clips manifest, then build the clip reels again.',
        { candidateId: candidate.id },
      );
    }
    if (candidate.endSeconds <= candidate.startSeconds) {
      throw clipsFailure(
        'CR-E4307',
        `Clip candidate ${candidate.id} ends at or before it starts (${String(candidate.startSeconds)}s to ${String(candidate.endSeconds)}s).`,
        'Choose candidates whose end is after their start, then build the clip reels again.',
        { candidateId: candidate.id },
      );
    }
    if (seenIds.has(candidate.id)) {
      throw clipsFailure(
        'CR-E4307',
        `Clip candidate id ${candidate.id} was chosen more than once.`,
        'Choose each candidate once, then build the clip reels again.',
        { candidateId: candidate.id },
      );
    }
    seenIds.add(candidate.id);
    // The builder cuts one segment per sentence, so a sentence with
    // no positive range, or one overlapping its neighbour, would
    // become a segment the edit schema or the cut cannot honour.
    // The finder never emits those; a hand-edited manifest might.
    const sentences = candidate.sentences ?? [];
    for (let sentenceIndex = 0; sentenceIndex < sentences.length; sentenceIndex += 1) {
      const sentence = sentences[sentenceIndex];
      const previousSentence = sentenceIndex === 0 ? undefined : sentences[sentenceIndex - 1];
      if (sentence === undefined) {
        continue;
      }
      if (sentence.startSeconds < 0 || sentence.endSeconds < 0) {
        throw clipsFailure(
          'CR-E4307',
          `Clip candidate ${candidate.id} has a sentence with a negative time (${String(sentence.startSeconds)}s to ${String(sentence.endSeconds)}s).`,
          'Fix the sentence times in the clips manifest so they are nonnegative, then build the clip reels again.',
          { candidateId: candidate.id, sentenceIndex },
        );
      }
      if (sentence.endSeconds <= sentence.startSeconds) {
        throw clipsFailure(
          'CR-E4307',
          `Clip candidate ${candidate.id} has a sentence that ends at or before it starts (${String(sentence.startSeconds)}s to ${String(sentence.endSeconds)}s).`,
          'Fix the sentence range in the clips manifest, then build the clip reels again.',
          { candidateId: candidate.id, sentenceIndex },
        );
      }
      if (previousSentence !== undefined && sentence.startSeconds < previousSentence.endSeconds) {
        throw clipsFailure(
          'CR-E4307',
          `Clip candidate ${candidate.id} has overlapping sentences around ${String(sentence.startSeconds)}s.`,
          'Fix the sentence ranges in the clips manifest so they do not overlap, then build the clip reels again.',
          { candidateId: candidate.id, sentenceIndex },
        );
      }
      // A sentence outside its candidate would emit a segment cut
      // from outside the chosen clip. The finder rounds both edges
      // to milliseconds, so allow exactly that rounding slack.
      if (
        sentence.startSeconds < candidate.startSeconds - SENTENCE_CONTAINMENT_TOLERANCE_SECONDS ||
        sentence.endSeconds > candidate.endSeconds + SENTENCE_CONTAINMENT_TOLERANCE_SECONDS
      ) {
        throw clipsFailure(
          'CR-E4307',
          `Clip candidate ${candidate.id} has a sentence outside the candidate range (${String(sentence.startSeconds)}s to ${String(sentence.endSeconds)}s outside ${String(candidate.startSeconds)}s to ${String(candidate.endSeconds)}s).`,
          'Fix the sentence range in the clips manifest so it lies inside its candidate, then build the clip reels again.',
          { candidateId: candidate.id, sentenceIndex },
        );
      }
    }
  }
  // Sort a copy so the caller's manifest order is never mutated; the
  // overlap check then only compares neighbours.
  const ordered = [...candidates].sort((left, right) => left.startSeconds - right.startSeconds);
  for (let index = 1; index < ordered.length; index += 1) {
    const previous = ordered[index - 1];
    const current = ordered[index];
    if (
      previous !== undefined &&
      current !== undefined &&
      current.startSeconds < previous.endSeconds
    ) {
      throw clipsFailure(
        'CR-E4307',
        `Clip candidates ${previous.id} and ${current.id} overlap (${String(previous.startSeconds)}s-${String(previous.endSeconds)}s and ${String(current.startSeconds)}s-${String(current.endSeconds)}s).`,
        'Choose non-overlapping candidates, then build the clip reels again.',
        { candidateIds: [previous.id, current.id] },
      );
    }
  }
  return ordered.map((candidate) => ({
    candidateId: candidate.id,
    entryStation: CLIPS_ENTRY_STATION,
    entryStationName: CLIPS_ENTRY_STATION_NAME,
    // Parse every built edit on the way out: the checks above name
    // the common bad ranges, but only the schema itself can prove
    // the returned spec is the schema-valid edit the docstring claims.
    edit: assertSchemaValidReelEdit(reelEditForCandidate(candidate, options), candidate.id),
  }));
}

/**
 * Parses one built reel edit with the edit schema, refusing it as
 * `CR-E4307` when the schema rejects it.
 *
 * @param edit - The built edit spec to prove.
 * @param candidateId - Id of the candidate the edit came from.
 * @returns The parsed edit, with schema trimming applied.
 * @throws {CutroomError} `CR-E4307` when `EditSchema` rejects the edit.
 */
function assertSchemaValidReelEdit(edit: Edit, candidateId: string): Edit {
  const parsed = EditSchema.safeParse(edit);
  if (!parsed.success) {
    throw clipsFailure(
      'CR-E4307',
      `Clip candidate ${candidateId} produced a reel edit the edit schema rejects.`,
      'Fix the candidate, preset or source fields named in the schema issues, then build the clip reels again.',
      {
        candidateId,
        issues: parsed.error.issues.slice(0, 5).map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      },
    );
  }
  return parsed.data;
}

/**
 * Builds the one reel edit spec for a chosen candidate.
 *
 * @param candidate - The chosen candidate to cut.
 * @param options - Preset and source the edit references.
 * @returns The schema-valid edit spec value.
 */
function reelEditForCandidate(candidate: ClipCandidate, options: BuildClipReelEditsOptions): Edit {
  // One segment per sentence keeps caption and cue anchors on their
  // phrase edges; a candidate without sentences still cuts as one
  // segment over its whole chosen range.
  const sentences =
    candidate.sentences === undefined || candidate.sentences.length === 0
      ? undefined
      : candidate.sentences;
  const segments =
    sentences === undefined
      ? [
          {
            id: segmentIdForIndex(0),
            source: options.sourceId,
            in: candidate.startSeconds,
            out: candidate.endSeconds,
          },
        ]
      : sentences.map((sentence, index) => ({
          id: segmentIdForIndex(index),
          source: options.sourceId,
          in: sentence.startSeconds,
          out: sentence.endSeconds,
        }));
  const openingText = (sentences?.[0]?.text ?? candidate.text).trim();
  return {
    version: 1,
    kind: 'reel',
    preset: options.preset,
    title: openingText === '' ? `Clip ${candidate.id}` : openingText,
    sources: [{ id: options.sourceId, path: options.sourcePath }],
    segments,
  };
}

/**
 * Names one edit segment by position, `L01`, `L02`, and so on: the
 * ids the caption and cue tables reference.
 *
 * @param index - Zero-based segment position inside the candidate.
 * @returns The segment id.
 */
function segmentIdForIndex(index: number): string {
  return `L${String(index + 1).padStart(2, '0')}`;
}
