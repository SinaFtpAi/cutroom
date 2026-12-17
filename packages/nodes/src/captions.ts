import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  CutwrightError,
  finding,
  frameRange,
  frameToSeconds,
  secondsToFrame,
  toFrame,
} from '@cutwright/core';
import type { Asset, NodeContext, NodeKind, Rate } from '@cutwright/core';
import {
  buildAssScript,
  chunkCaptions,
  convertDigits,
  normalizePersianText,
  timeCaptionGroups,
} from '@cutwright/text';
import type { CaptionSegmentInput, CaptionTimingSegment, CaptionWord } from '@cutwright/text';
import { z } from 'zod';

import { readMeasuredTimeline, timelineVideoSpans } from './audio-chain.js';
import { hashFileSha256, tempSiblingPath } from './internal/media-helpers.js';

/**
 * The `captions` node kind (task P3.09): turns the aligned words and
 * the measured cut-plan timeline into the caption asset the finish
 * consumes. For the `libass` engine that asset is the ASS script
 * (`@cutwright/text` generator, task P3.05) which `encode-final` burns;
 * for other engines it is a JSON document of the same timed groups,
 * which the HyperFrames caption block path (P5/P6) consumes
 * instead - the chunking and timing are engine-independent, so both
 * engines share them here. The JSON document also carries the
 * measured timeline segments and words in frame space (plus the
 * groups again under `captions`): compile time cannot know the
 * aligned words or the tightened segment frames, so the `cues`
 * and `compose-layers` nodes read their timeline from this asset,
 * exactly as their params docs promise (task P6.09 fix round,
 * finding 1).
 *
 * Placement follows the measured timeline, never the declared edit
 * spans: each measured clip of the timeline (segment id, source
 * range, timeline range) owns the aligned words whose start sits
 * inside its source range, shifted onto the timeline by the clip's
 * measured offset. Declared segment spans in the params only name
 * each segment's source, because one `words` asset covers one
 * source (the compiler wires the first source's alignment): a
 * segment from another source refuses with CR-E3003 instead of
 * silently losing its captions, until per-source words wiring lands.
 *
 * Display text is normalised (Arabic yeh/kaf fold, ZWNJ kept) and
 * digit-converted to the preset style after chunking, highlights
 * transformed with their group text so phrase resolution still
 * finds them (constitution C8).
 */

/**
 * Memory cap for one captions run, in megabytes: the words and
 * timeline documents are small JSON files and the ASS script is
 * text, so the planned 512 MB declaration already covers it.
 */
export const CAPTIONS_MEMORY_MB = 512;

/** Version of this node kind; bumped when its output can change. */
const CAPTIONS_NODE_VERSION = '3' as const;

/** A rational frame rate at a params boundary, as the compiler emits it. */
const RateSchema = z.strictObject({
  num: z.number().int().positive(),
  den: z.number().int().positive(),
});

/**
 * One segment of the captions blueprint the compiler emits: the
 * segment id, its footage source, and its declared source span in
 * frames. The measured timeline clip of the same name supersedes
 * the declared span at run time; the blueprint only names sources.
 */
export const CaptionsSegmentParamsSchema = z.strictObject({
  id: z.string().min(1),
  sourceId: z.string().min(1),
  sourceStartFrame: z.number().int().nonnegative(),
  sourceEndFrame: z.number().int().positive(),
});

/**
 * Parsed segment blueprint entry.
 */
export type CaptionsSegmentParams = z.infer<typeof CaptionsSegmentParamsSchema>;

/**
 * One caption override group as the edit schema spells it (mirrored
 * here because `@cutwright/nodes` does not depend on `@cutwright/schema`;
 * the edit boundary already validated the shape): word count,
 * replacement text, and optional highlight tones by phrase.
 */
const CaptionOverrideGroupSchema = z.union([
  z.tuple([z.number().int().nonnegative(), z.string()]),
  z.tuple([
    z.number().int().nonnegative(),
    z.string(),
    z.strictObject({ highlight: z.record(z.string(), z.string()) }),
  ]),
]);

/**
 * Params of the `captions` node kind: the preset caption style in
 * frame space where it is a time, the segment blueprint, and the
 * source the wired words asset covers. `words` is the preset
 * `[min, max]` words-per-group range.
 */
export const CaptionsParamsSchema = z
  .strictObject({
    rate: RateSchema.optional(),
    engine: z.enum(['libass', 'hyperframes', 'none']).default('none'),
    style: z.string().min(1).default('band'),
    font: z.string().min(1).optional(),
    weight: z.number().int().positive().optional(),
    words: z.tuple([z.number().int().min(1), z.number().int().min(1)]).default([3, 5]),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    marginV: z.number().int().nonnegative().optional(),
    marginL: z.number().int().nonnegative().optional(),
    marginR: z.number().int().nonnegative().optional(),
    alignment: z.number().int().min(1).max(9).optional(),
    highlights: z.record(z.string(), z.string()).optional(),
    digits: z.enum(['persian', 'latin']).optional(),
    overrides: z.record(z.string(), z.array(CaptionOverrideGroupSchema)).default({}),
    title: z.string().optional(),
    wordsSourceId: z.string().min(1),
    segments: z.array(CaptionsSegmentParamsSchema).min(1),
  })
  .refine((params) => params.words[0] <= params.words[1], {
    error: 'Caption words range needs its minimum at or below its maximum.',
    path: ['words'],
  });

/**
 * Parsed params of the `captions` node kind.
 */
export type CaptionsParams = z.infer<typeof CaptionsParamsSchema>;

/**
 * One aligned word of a `words.json` document, at the boundary the
 * align tool writes: text plus source-time start and end in seconds.
 * Extra tool fields (confidence, flags) are stripped by the schema.
 */
const AlignedWordSchema = z
  .object({
    text: z.string().min(1),
    start: z.number().nonnegative(),
    end: z.number().nonnegative(),
  })
  .refine((word) => word.end >= word.start, {
    error: 'Aligned word end must not be before its start.',
    path: ['end'],
  });

/**
 * The aligned-words document shape this node reads. Words must arrive
 * in start order (fix round, finding 12): chunking assumes document
 * order is spoken order, so an unsorted list refuses at this boundary
 * as an unreadable words document instead of captioning out of order.
 */
const WordsDocumentSchema = z.object({ words: z.array(AlignedWordSchema) }).refine(
  (document) =>
    document.words.every((word, index) => {
      const previousWord = document.words[index - 1];
      return previousWord === undefined || word.start >= previousWord.start;
    }),
  { error: 'Aligned words must be sorted by start time.', path: ['words'] },
);

/**
 * Builds a registered error for one captions failure.
 *
 * @param code - Registered finding code, such as `CR-E3003`.
 * @param message - One sentence naming what went wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @returns The error to throw.
 */
function captionsFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutwrightError {
  return new CutwrightError(finding(code, { message, hint, data }));
}

/**
 * Resolves the ASS font name from the preset font and weight: the
 * generator's default is the pinned Vazirmatn ExtraBold file for
 * weight 800, so a Vazirmatn preset at that weight (or with no
 * weight) omits the name and keeps the default; a lighter Vazirmatn
 * weight names the plain family, and any other family passes
 * through unchanged.
 *
 * @param params - Parsed captions params.
 * @returns The ASS font name, or undefined for the generator default.
 */
function assFontName(params: CaptionsParams): string | undefined {
  if (params.font === undefined || params.font === 'Vazirmatn') {
    return params.weight !== undefined && params.weight < 800 ? 'Vazirmatn' : undefined;
  }
  return params.font;
}

/**
 * Creates the `captions` node kind.
 *
 * @returns The captions node kind.
 */
export function createCaptionsNode(): NodeKind<CaptionsParams, { captionsAss: 'captions' }> {
  return {
    kind: 'captions',
    version: CAPTIONS_NODE_VERSION,
    params: CaptionsParamsSchema,
    inputs: { words: 'words', timeline: 'timeline' },
    outputs: { captionsAss: 'captions' },
    resources: { memoryMb: CAPTIONS_MEMORY_MB },
    deterministic: true,
    async execute(ctx: NodeContext<CaptionsParams>): Promise<Record<'captionsAss', Asset>> {
      const wordsInput = ctx.inputs.words;
      if (wordsInput === undefined) {
        throw captionsFailure(
          'CR-E2001',
          'The captions node has no words input.',
          'Connect the aligned words asset to the words input of the captions node.',
          { reason: 'missing-input', input: 'words' },
        );
      }
      const timelineInput = ctx.inputs.timeline;
      if (timelineInput === undefined) {
        throw captionsFailure(
          'CR-E2001',
          'The captions node has no timeline input.',
          'Connect the measured cut-plan timeline asset to the timeline input of the captions node.',
          { reason: 'missing-input', input: 'timeline' },
        );
      }
      const rate: Rate = ctx.params.rate ?? ctx.rate;

      // The words document is parsed at this file boundary; the
      // timeline reader is the audio-chain node's shared boundary
      // check (JSON shape, timeline validation, rate cross-check).
      let wordsDocument: z.infer<typeof WordsDocumentSchema>;
      try {
        wordsDocument = WordsDocumentSchema.parse(
          JSON.parse(await readFile(wordsInput.path, 'utf8')) as unknown,
        );
      } catch (error) {
        if (error instanceof CutwrightError) {
          throw error;
        }
        throw new CutwrightError(
          finding('CR-E3003', {
            message: `Could not read the aligned words file as a words document: ${wordsInput.path}.`,
            hint: 'Wire the words.json asset the align node wrote (a flat word list with text, start and end seconds), then run again.',
            data: { path: wordsInput.path, reason: 'words-unreadable' },
          }),
          { cause: error },
        );
      }
      const timeline = await readMeasuredTimeline(timelineInput.path);
      if (timeline.rate.num * rate.den !== rate.num * timeline.rate.den) {
        throw captionsFailure(
          'CR-E3003',
          `Measured timeline rate ${String(timeline.rate.num)}/${String(timeline.rate.den)} fps does not match the run rate ${String(rate.num)}/${String(rate.den)} fps.`,
          'Wire the timeline the cut-plan node measured at the run frame rate, or set the run rate to the timeline rate.',
          {
            reason: 'timeline-rate-mismatch',
            timelineRate: timeline.rate,
            expectedRate: rate,
          },
        );
      }

      // Only the `band` style has an ASS rendering (fix round,
      // finding 13): any other libass style refuses here instead of
      // silently rendering band defaults. Other engines carry the
      // style name into their JSON document for their own path.
      if (ctx.params.engine === 'libass' && ctx.params.style !== 'band') {
        throw captionsFailure(
          'CR-E3003',
          `Caption style "${ctx.params.style}" is not supported by the libass engine.`,
          'Set the captions style to band, or use the hyperframes engine for another style.',
          { reason: 'unsupported-style', style: ctx.params.style },
        );
      }

      const blueprintById = new Map(ctx.params.segments.map((segment) => [segment.id, segment]));
      const chunkSegments: CaptionSegmentInput[] = [];
      const timingSegments: CaptionTimingSegment[] = [];
      const seenSegmentIds = new Set<string>();
      for (const span of timelineVideoSpans(timeline)) {
        if (span.sourceStartFrame === undefined || span.sourceEndFrame === undefined) {
          continue;
        }
        // An unnamed media segment carries spoken words this node cannot
        // place (fix round, finding 12): refuse instead of dropping
        // them silently, exactly as the unknown-segment case below.
        if (span.name === undefined || span.name === '') {
          throw captionsFailure(
            'CR-E3003',
            `Measured timeline carries an unnamed media segment at frames ${String(span.timelineStartFrame)} to ${String(span.timelineEndFrame)}, whose words cannot be captioned.`,
            'Name every measured timeline segment after its edit segment, as the cut-plan node writes them.',
            {
              timelineStartFrame: span.timelineStartFrame,
              timelineEndFrame: span.timelineEndFrame,
              reason: 'timeline-unnamed-clip',
            },
          );
        }
        seenSegmentIds.add(span.name);
        const blueprint = blueprintById.get(span.name);
        if (blueprint === undefined) {
          throw captionsFailure(
            'CR-E3003',
            `Measured timeline segment "${span.name}" has no matching captions blueprint segment.`,
            'Declare the segment in the edit so the compiler emits it into the captions blueprint.',
            { segmentId: span.name, reason: 'timeline-unknown-segment' },
          );
        }
        if (blueprint.sourceId !== ctx.params.wordsSourceId) {
          throw captionsFailure(
            'CR-E3003',
            `Segment "${span.name}" comes from source "${blueprint.sourceId}", but the wired words asset covers source "${ctx.params.wordsSourceId}".`,
            'Caption one source per run until per-source words wiring lands: split the edit by source, or align the first source only.',
            {
              segmentId: span.name,
              sourceId: blueprint.sourceId,
              wordsSourceId: ctx.params.wordsSourceId,
              reason: 'words-source-mismatch',
            },
          );
        }
        const sourceStartSeconds = frameToSeconds(toFrame(span.sourceStartFrame), rate);
        const sourceEndSeconds = frameToSeconds(toFrame(span.sourceEndFrame), rate);
        const timelineOffsetSeconds =
          frameToSeconds(toFrame(span.timelineStartFrame), rate) - sourceStartSeconds;
        const segmentWords: CaptionWord[] = wordsDocument.words
          .filter((word) => word.start >= sourceStartSeconds && word.start < sourceEndSeconds)
          .map((word) => ({
            text: word.text,
            startSeconds: word.start + timelineOffsetSeconds,
            endSeconds: word.end + timelineOffsetSeconds,
          }));
        chunkSegments.push({ id: span.name, words: segmentWords });
        timingSegments.push({
          id: span.name,
          range: frameRange(toFrame(span.timelineStartFrame), toFrame(span.timelineEndFrame)),
          words: segmentWords,
        });
      }
      // Every blueprint segment must appear in the measured timeline
      // (fix round, finding 12): a segment the cut plan dropped would
      // lose its words silently if the loop above simply never saw it.
      const missingSegmentIds = ctx.params.segments
        .map((segment) => segment.id)
        .filter((segmentId) => !seenSegmentIds.has(segmentId));
      if (missingSegmentIds.length > 0) {
        throw captionsFailure(
          'CR-E3003',
          `Measured timeline is missing segment(s) ${missingSegmentIds.join(', ')}, whose words cannot be captioned.`,
          'Run the cut plan again so the measured timeline carries every segment, or remove the segment from the edit.',
          { missingSegmentIds, reason: 'timeline-missing-segments' },
        );
      }
      if (chunkSegments.length === 0) {
        throw captionsFailure(
          'CR-E3003',
          'The measured timeline carries no named segments to caption.',
          'Wire the cut-plan timeline asset, which carries one named segment per edit segment.',
          { reason: 'timeline-no-clips' },
        );
      }

      // Overrides naming a segment outside the blueprint would be
      // silently dropped by the chunker, which only reads overrides
      // for segments it visits (fix round, finding 9): refuse naming
      // them, as the compile-time check does for compiled plans. This
      // node-level check covers hand-built plans the compiler never saw.
      const unknownOverrideSegmentIds = Object.keys(ctx.params.overrides).filter(
        (segmentId) => !blueprintById.has(segmentId),
      );
      if (unknownOverrideSegmentIds.length > 0) {
        throw captionsFailure(
          'CR-E3003',
          `Caption overrides name unknown segment(s): ${unknownOverrideSegmentIds.join(', ')}.`,
          'Fix the segment id in the caption overrides, or remove the override.',
          {
            unknownSegmentIds: unknownOverrideSegmentIds,
            reason: 'caption-override-unknown-segment',
          },
        );
      }

      const displayText = (text: string): string => {
        const normalized = normalizePersianText(text);
        return ctx.params.digits === undefined
          ? normalized
          : convertDigits(normalized, ctx.params.digits);
      };
      const chunked = chunkCaptions(chunkSegments, {
        minWords: ctx.params.words[0],
        maxWords: ctx.params.words[1],
        overrides: ctx.params.overrides,
      }).map((group) => ({
        ...group,
        text: displayText(group.text),
        highlights: group.highlights.map((highlight) => ({
          ...highlight,
          text: displayText(highlight.text),
        })),
      }));
      const timed = timeCaptionGroups(chunked, timingSegments, rate);

      const fontName = assFontName(ctx.params);
      const isLibass = ctx.params.engine === 'libass';
      const outputName = isLibass ? 'captions.ass' : 'captions.json';
      const outputPath = join(ctx.tmpDir, outputName);
      const tempPath = tempSiblingPath(outputPath);
      // The JSON form carries the measured timeline beside the
      // groups (finding 1): `segments` and `words` in timeline
      // frames are what the cues and compose-layers nodes resolve
      // against, and `captions` repeats the groups under the key
      // compose-layers reads its caption data from. Words convert
      // from their reel-timeline seconds to frames once, here at
      // the rate the groups were timed at.
      const captionGroups = timed.map((group) => ({
        segmentId: group.segmentId,
        startWordIndex: group.startWordIndex,
        wordCount: group.wordCount,
        text: group.text,
        highlights: group.highlights,
        range: {
          startFrame: Number(group.range.start),
          endFrame: Number(group.range.end),
        },
      }));
      const timelineSegments = timingSegments.map((segment) => ({
        id: segment.id,
        startFrame: Number(segment.range.start),
        endFrame: Number(segment.range.end),
      }));
      const timelineWords = timingSegments.flatMap((segment) =>
        segment.words.map((word) => ({
          segmentId: segment.id,
          text: word.text,
          startFrame: Number(secondsToFrame(word.startSeconds, rate, 'nearest')),
          endFrame: Number(secondsToFrame(word.endSeconds, rate, 'nearest')),
        })),
      );
      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        const content = isLibass
          ? buildAssScript(timed, rate, {
              ...(ctx.params.title === undefined ? {} : { title: ctx.params.title }),
              ...(ctx.params.width === undefined ? {} : { playResX: ctx.params.width }),
              ...(ctx.params.height === undefined ? {} : { playResY: ctx.params.height }),
              style: {
                ...(fontName === undefined ? {} : { fontName }),
                ...(ctx.params.marginV === undefined ? {} : { marginV: ctx.params.marginV }),
                ...(ctx.params.marginL === undefined ? {} : { marginL: ctx.params.marginL }),
                ...(ctx.params.marginR === undefined ? {} : { marginR: ctx.params.marginR }),
                ...(ctx.params.alignment === undefined ? {} : { alignment: ctx.params.alignment }),
                ...(ctx.params.highlights === undefined
                  ? {}
                  : { highlightColours: ctx.params.highlights }),
              },
            })
          : `${JSON.stringify(
              {
                engine: ctx.params.engine,
                style: ctx.params.style,
                rate: { num: rate.num, den: rate.den },
                groups: captionGroups,
                captions: captionGroups,
                segments: timelineSegments,
                words: timelineWords,
              },
              null,
              2,
            )}\n`;
        await writeFile(tempPath, content, 'utf8');
        await rename(tempPath, outputPath);
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        await rm(outputPath, { force: true }).catch(() => undefined);
        if (error instanceof CutwrightError) {
          throw error;
        }
        throw new CutwrightError(
          finding('CR-E4303', {
            message: `Could not write the captions output file: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath },
          }),
          { cause: error },
        );
      }

      let hash: { sha256: string; bytes: number };
      try {
        hash = await hashFileSha256(outputPath);
      } catch (error) {
        throw new CutwrightError(
          finding('CR-E4303', {
            message: `Could not read the finished captions output: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath },
          }),
          { cause: error },
        );
      }
      ctx.log.info(
        `Captioned ${String(timed.length)} group(s) for ${String(chunkSegments.length)} segment(s) (${ctx.params.engine}).`,
      );
      return {
        captionsAss: {
          key: hash.sha256,
          type: 'captions',
          path: outputPath,
          sha256: hash.sha256,
          bytes: hash.bytes,
          producedBy: {
            node: 'captions',
            kind: 'captions',
            kindVersion: CAPTIONS_NODE_VERSION,
            inputs: [wordsInput.key, timelineInput.key],
          },
        },
      };
    },
  };
}

/**
 * The `captions` node kind: the shared instance planners and
 * executors register.
 */
export const captionsNode: NodeKind<CaptionsParams, { captionsAss: 'captions' }> =
  createCaptionsNode();
