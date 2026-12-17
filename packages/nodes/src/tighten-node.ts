import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CutwrightError, finding, frameToSeconds, toFrame } from '@cutwright/core';
import type { Asset, NodeContext, NodeKind, Rate } from '@cutwright/core';
import {
  JOIN_FADE_SECONDS,
  measureLevelWindowsDb,
  measureSilences,
  probeMedia,
  run,
  speechSpansFromSilences,
} from '@cutwright/media';
import { z } from 'zod';
import { readMeasuredTimeline, timelineVideoSpans } from './audio-chain.js';
import { resolveSourceDurationSeconds } from './cut-plan.js';
import { hashFileSha256, tempSiblingPath } from './internal/media-helpers.js';

import type { TightenCutBoundary } from './tighten-args.js';
import {
  buildTightenPieceArgs,
  buildTightenSilenceArgs,
  findUnclaimedBursts,
} from './tighten-args.js';
import { planTightenedReel, tightenFailure } from './tighten-plan.js';
import type {
  TightenParams,
  TightenSegmentBlueprint,
  TightenSegmentInput,
  TightenWordInput,
} from './tighten-types.js';
import {
  TIGHTEN_MEMORY_MB,
  TIGHTEN_NODE_VERSION,
  TIGHTEN_SAMPLE_RATE_HZ,
  TightenParamsSchema,
  UNCLAIMED_BURST_CODE,
} from './tighten-types.js';

/** One aligned word of a source `words.json`, as the align node writes it. */
export const TightenWordSchema = z
  .object({
    text: z.string().min(1),
    start: z.number().nonnegative(),
    end: z.number().nonnegative(),
  })
  .refine((word) => word.end >= word.start, {
    error: 'Aligned word end must not be before its start.',
    path: ['end'],
  });

/** The aligned-words document shape the executor reads (sorted by start). */
export const TightenWordsDocumentSchema = z.object({ words: z.array(TightenWordSchema) }).refine(
  (document) =>
    document.words.every((word, index) => {
      const previousWord = document.words[index - 1];
      return previousWord === undefined || word.start >= previousWord.start;
    }),
  { error: 'Aligned words must be sorted by start time.', path: ['words'] },
);

/**
 * Creates the `tighten` node kind.
 *
 * @returns The tighten node kind.
 */
export function createTightenNode(): NodeKind<
  TightenParams,
  { voice: 'audio'; words: 'words'; timeline: 'timeline' }
> {
  return {
    kind: 'tighten',
    version: TIGHTEN_NODE_VERSION,
    params: TightenParamsSchema,
    inputs: { video: 'video', timeline: 'timeline', words: 'words' },
    outputs: { voice: 'audio', words: 'words', timeline: 'timeline' },
    // One audio decode at a time for measurement and piece trims; no
    // picture is decoded, so no 4K decoder is declared (C9).
    resources: { heavy: true, memoryMb: TIGHTEN_MEMORY_MB },
    deterministic: true,
    async execute(
      ctx: NodeContext<TightenParams>,
    ): Promise<Record<'voice' | 'words' | 'timeline', Asset>> {
      // Input wiring is checked before any probing, cheapest refusal
      // first (constitution C4): words, then timeline, then video.
      const wordsInput = ctx.inputs.words;
      if (wordsInput === undefined) {
        throw tightenFailure(
          'CR-E2001',
          'The tighten node has no words input.',
          'Connect the aligned words asset to the words input of the tighten node.',
          { reason: 'missing-input', input: 'words' },
        );
      }
      const timelineInput = ctx.inputs.timeline;
      if (timelineInput === undefined) {
        throw tightenFailure(
          'CR-E2001',
          'The tighten node has no timeline input.',
          'Connect the measured cut-plan timeline asset to the timeline input of the tighten node.',
          { reason: 'missing-input', input: 'timeline' },
        );
      }
      const videoInput = ctx.inputs.video;
      if (videoInput === undefined) {
        throw tightenFailure(
          'CR-E2001',
          'The tighten node has no video input.',
          'Connect the assembled cut-reel video asset to the video input of the tighten node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      const rate: Rate = ctx.params.rate ?? ctx.rate;

      const probe = await probeMedia(videoInput.path, { signal: ctx.signal });
      for (const item of probe.findings) {
        ctx.findings.add(item);
      }
      if (probe.audio === null) {
        throw tightenFailure(
          'CR-E3002',
          `Media file has no audio stream to tighten: ${videoInput.path}.`,
          'Check that the assembled reel is a complete media file with sound, or re-export it and try again.',
          { path: videoInput.path, reason: 'no-audio-stream' },
        );
      }
      if (
        probe.video !== null &&
        probe.frameRate !== null &&
        probe.frameRate.num * rate.den !== rate.num * probe.frameRate.den
      ) {
        throw tightenFailure(
          'CR-E3002',
          `Video frame rate ${String(probe.frameRate.num)}/${String(probe.frameRate.den)} fps (${videoInput.path}) does not match the timeline rate ${String(rate.num)}/${String(rate.den)} fps.`,
          'Re-export the assembled reel at the timeline frame rate, or set the timeline rate to the reel frame rate.',
          {
            path: videoInput.path,
            reason: 'frame-rate-mismatch',
            actualRate: probe.frameRate,
            expectedRate: rate,
          },
        );
      }
      // The probed duration in seconds is the speech-span horizon;
      // frame-count fallback converts at the source rate, never the
      // timeline rate (the cut-plan precedent).
      const durationSeconds = resolveSourceDurationSeconds(probe, videoInput.path);
      if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
        throw tightenFailure(
          'CR-E3002',
          `Media file has no usable duration to tighten against: ${videoInput.path}.`,
          'Check that the assembled reel is a complete media file, or re-export it and try again.',
          { path: videoInput.path, reason: 'no-duration' },
        );
      }

      // Measured timeline clips are authoritative for the assembled
      // spans; they must tile the reel from frame 0 with named
      // sources, or the planner would tighten guessed edges.
      const timeline = await readMeasuredTimeline(timelineInput.path);
      if (timeline.rate.num * rate.den !== rate.num * timeline.rate.den) {
        throw tightenFailure(
          'CR-E3003',
          `Measured timeline rate ${String(timeline.rate.num)}/${String(timeline.rate.den)} fps does not match the run rate ${String(rate.num)}/${String(rate.den)} fps.`,
          'Wire the timeline the cut-plan node measured at the run frame rate, or set the run rate to the timeline rate.',
          { reason: 'timeline-rate-mismatch', timelineRate: timeline.rate, expectedRate: rate },
        );
      }
      const spans = timelineVideoSpans(timeline);
      interface ClipFacts {
        id: string;
        reelStartFrame: number;
        reelEndFrame: number;
        srcStartFrame: number;
        srcEndFrame: number;
        sourcePath: string;
      }
      const clips: ClipFacts[] = [];
      let expectedStartFrame = 0;
      for (const span of spans) {
        if (
          span.name === undefined ||
          span.name === '' ||
          span.sourceStartFrame === undefined ||
          span.sourceEndFrame === undefined ||
          span.sourcePath === undefined ||
          span.timelineStartFrame !== expectedStartFrame ||
          span.timelineEndFrame <= span.timelineStartFrame
        ) {
          throw tightenFailure(
            'CR-E3003',
            `Measured timeline carries an unusable segment at frames ${String(span.timelineStartFrame)} to ${String(span.timelineEndFrame)} for tightening.`,
            'Wire the cut-plan timeline asset, which carries one named, tiling segment per edit segment.',
            {
              timelineStartFrame: span.timelineStartFrame,
              timelineEndFrame: span.timelineEndFrame,
              reason: 'timeline-clip-invalid',
            },
          );
        }
        clips.push({
          id: span.name,
          reelStartFrame: span.timelineStartFrame,
          reelEndFrame: span.timelineEndFrame,
          srcStartFrame: span.sourceStartFrame,
          srcEndFrame: span.sourceEndFrame,
          sourcePath: span.sourcePath,
        });
        expectedStartFrame = span.timelineEndFrame;
      }
      if (clips.length === 0) {
        throw tightenFailure(
          'CR-E3003',
          'The measured timeline carries no segments to tighten.',
          'Wire the cut-plan timeline asset, which carries one named segment per edit segment.',
          { reason: 'timeline-no-clips' },
        );
      }
      // One wired words asset covers one source file (the cut-reel
      // and captions precedent): a multi-source timeline refuses
      // instead of mapping another source's words onto this reel.
      const sourcePaths = [...new Set(clips.map((clip) => clip.sourcePath))];
      if (sourcePaths.length > 1) {
        throw tightenFailure(
          'CR-E3003',
          `The tighten node cannot map one aligned words file onto a timeline cutting from ${String(sourcePaths.length)} source files (${sourcePaths.join(', ')}).`,
          'Tighten one source at a time with that source\u2019s own words file so every word lands on its own reel time.',
          { sources: sourcePaths, reason: 'tighten-multiple-sources' },
        );
      }

      // Blueprint lookup by segment id; an unknown id refuses here
      // instead of being silently dropped at planning time.
      const blueprintById = new Map<string, TightenSegmentBlueprint>();
      for (const blueprint of ctx.params.segments) {
        if (blueprintById.has(blueprint.id)) {
          throw tightenFailure(
            'CR-E3003',
            `Tighten segment blueprint repeats segment "${blueprint.id}".`,
            'Pass one blueprint entry per segment id.',
            { segment: blueprint.id, reason: 'segment-blueprint-duplicate' },
          );
        }
        blueprintById.set(blueprint.id, blueprint);
      }
      const clipIds = new Set(clips.map((clip) => clip.id));
      for (const blueprintId of blueprintById.keys()) {
        if (!clipIds.has(blueprintId)) {
          throw tightenFailure(
            'CR-E3003',
            `Tighten segment blueprint names segment "${blueprintId}", which the measured timeline has no segment for.`,
            'Declare blueprint entries only for segments in the measured timeline.',
            { segment: blueprintId, reason: 'segment-blueprint-unknown' },
          );
        }
      }

      // Source words file boundary, then one mapping pass: each word
      // joins the clip its midpoint falls in (source seconds), and
      // its reel interval is that clip's offset applied once.
      let wordsDocument: z.infer<typeof TightenWordsDocumentSchema>;
      try {
        wordsDocument = TightenWordsDocumentSchema.parse(
          JSON.parse(await readFile(wordsInput.path, 'utf8')) as unknown,
        );
      } catch (error) {
        throw new CutwrightError(
          finding('CR-E3003', {
            message: `Could not read the aligned words file as a words document: ${wordsInput.path}.`,
            hint: 'Wire the words.json asset the align node wrote (a flat word list with text, start and end seconds), then run again.',
            data: { path: wordsInput.path, reason: 'words-unreadable' },
          }),
          { cause: error },
        );
      }
      const reelWords: TightenWordInput[] = [];
      for (const word of wordsDocument.words) {
        const midpointSeconds = (word.start + word.end) / 2;
        const clip = clips.find((candidate) => {
          const srcStartSeconds = frameToSeconds(toFrame(candidate.srcStartFrame), rate);
          const srcEndSeconds = frameToSeconds(toFrame(candidate.srcEndFrame), rate);
          return midpointSeconds >= srcStartSeconds && midpointSeconds < srcEndSeconds;
        });
        if (clip === undefined) {
          continue;
        }
        const clipReelStartSeconds = frameToSeconds(toFrame(clip.reelStartFrame), rate);
        const clipSrcStartSeconds = frameToSeconds(toFrame(clip.srcStartFrame), rate);
        reelWords.push({
          text: word.text,
          startSeconds: clipReelStartSeconds + (word.start - clipSrcStartSeconds),
          endSeconds: clipReelStartSeconds + (word.end - clipSrcStartSeconds),
          srcSeconds: word.start,
        });
      }

      const silenceReport = await measureSilences(videoInput.path, {
        noiseDb: ctx.params.silenceDb,
        minDurationSeconds: ctx.params.silenceMinSeconds,
        signal: ctx.signal,
      });
      const speechSpans = speechSpansFromSilences(silenceReport.spans, durationSeconds);
      const levelWindowsDb = await measureLevelWindowsDb(videoInput.path, {
        signal: ctx.signal,
      });

      const fadeSeconds =
        ctx.params.joinFadeSeconds ??
        (ctx.params.joinFadeFrames === undefined
          ? JOIN_FADE_SECONDS
          : frameToSeconds(toFrame(ctx.params.joinFadeFrames), rate));

      const segmentInputs: TightenSegmentInput[] = clips.map((clip) => {
        const blueprint = blueprintById.get(clip.id);
        const srcInSeconds = frameToSeconds(toFrame(clip.srcStartFrame), rate);
        const srcOutSeconds = frameToSeconds(toFrame(clip.srcEndFrame), rate);
        const markerOpensChapter = ctx.params.markers.some(
          (marker) => marker.atSeconds >= srcInSeconds && marker.atSeconds < srcOutSeconds,
        );
        return {
          id: clip.id,
          reelStartFrame: clip.reelStartFrame,
          reelEndFrame: clip.reelEndFrame,
          srcStartFrame: clip.srcStartFrame,
          srcInSeconds,
          srcOutSeconds,
          ...(blueprint?.setup === undefined ? {} : { setup: blueprint.setup }),
          ...(blueprint?.atempo === undefined ? {} : { atempo: blueprint.atempo }),
          chapterBreakBefore: blueprint?.chapterBreakBefore === true || markerOpensChapter,
          ...(blueprint?.shots === undefined ? {} : { shots: blueprint.shots }),
        };
      });

      const plan = planTightenedReel({
        rate,
        segments: segmentInputs,
        words: reelWords,
        speechSpans,
        gapFrames: ctx.params.gapFrames,
        chapterGapFrames: ctx.params.chapterGapFrames,
        setupAtempo: ctx.params.setupAtempo,
        edgeLeadSeconds: ctx.params.edgeLeadSeconds,
        edgeTailSeconds: ctx.params.edgeTailSeconds,
      });

      // Burst proof over every realised cut: a loud window inside an
      // ASR span but outside measured speech warns CR-W3302 with the
      // word and level, while the tightening itself still proceeds.
      const boundaries: TightenCutBoundary[] = plan.pieces.flatMap((piece) => [
        {
          segmentId: piece.segmentId,
          side: 'in' as const,
          seconds: frameToSeconds(toFrame(piece.inFrame), rate),
        },
        {
          segmentId: piece.segmentId,
          side: 'out' as const,
          seconds: frameToSeconds(toFrame(piece.outFrame), rate),
        },
      ]);
      for (const burst of findUnclaimedBursts({
        boundaries,
        words: reelWords,
        speechSpans,
        levelWindowsDb,
      })) {
        ctx.findings.add(
          finding(UNCLAIMED_BURST_CODE, {
            message: `Segment "${burst.segmentId}" ${burst.side} cut at ${String(burst.seconds)} s sits inside the word "${burst.wordText}" with an unclaimed burst at ${String(Math.round(burst.levelDb))} dB around it.`,
            hint: 'Listen at the flagged cut: keep the burst as part of the word, or move the segment edge so the burst stays outside the kept speech.',
            location: { file: videoInput.path, seconds: burst.seconds, node: burst.segmentId },
            data: {
              segment: burst.segmentId,
              side: burst.side,
              seconds: burst.seconds,
              levelDb: burst.levelDb,
              wordText: burst.wordText,
              reason: 'unclaimed-burst',
            },
          }),
        );
      }

      // Render the planned actions one decode at a time into WAV
      // intermediates, join by stream copy, then encode the voice
      // track once as 32-bit float (the kit `voice.wav` form).
      const voicePath = join(ctx.tmpDir, 'voice.wav');
      const wordsPath = join(ctx.tmpDir, 'words.json');
      const timelinePath = join(ctx.tmpDir, 'timeline.json');
      const tempVoicePath = tempSiblingPath(voicePath);
      const tempWordsPath = tempSiblingPath(wordsPath);
      const tempTimelinePath = tempSiblingPath(timelinePath);
      const cleanupTemps = async (): Promise<void> => {
        await rm(tempVoicePath, { force: true }).catch(() => undefined);
        await rm(tempWordsPath, { force: true }).catch(() => undefined);
        await rm(tempTimelinePath, { force: true }).catch(() => undefined);
        await rm(voicePath, { force: true }).catch(() => undefined);
        await rm(wordsPath, { force: true }).catch(() => undefined);
        await rm(timelinePath, { force: true }).catch(() => undefined);
      };
      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        const piecePaths: string[] = [];
        for (const [actionIndex, action] of plan.actions.entries()) {
          const piecePath = join(ctx.tmpDir, `piece-${String(actionIndex).padStart(4, '0')}.wav`);
          if (action.kind === 'silence') {
            await run(
              'ffmpeg',
              buildTightenSilenceArgs({ outputPath: piecePath, frames: action.frames, rate }),
              { memoryMb: TIGHTEN_MEMORY_MB, signal: ctx.signal },
            );
          } else {
            await run(
              'ffmpeg',
              buildTightenPieceArgs({
                inputPath: videoInput.path,
                outputPath: piecePath,
                inFrame: action.inFrame,
                outFrame: action.outFrame,
                outFrames: action.outFrames,
                tempo: action.tempo,
                fadeSeconds,
                rate,
              }),
              { memoryMb: TIGHTEN_MEMORY_MB, signal: ctx.signal },
            );
          }
          piecePaths.push(piecePath);
        }
        const listPath = join(ctx.tmpDir, 'concat-list.txt');
        const listText = piecePaths
          .map((piecePath) => `file '${piecePath.replaceAll("'", "'\\''")}'`)
          .join('\n');
        await writeFile(listPath, `${listText}\n`, 'utf8');
        const joinedPath = join(ctx.tmpDir, 'joined.wav');
        await run(
          'ffmpeg',
          [
            '-nostdin',
            '-hide_banner',
            '-loglevel',
            'error',
            '-y',
            '-f',
            'concat',
            '-safe',
            '0',
            '-i',
            listPath,
            '-c:a',
            'pcm_s16le',
            '-ar',
            String(TIGHTEN_SAMPLE_RATE_HZ),
            '-ac',
            '1',
            joinedPath,
          ],
          { memoryMb: TIGHTEN_MEMORY_MB, signal: ctx.signal },
        );
        await run(
          'ffmpeg',
          [
            '-nostdin',
            '-hide_banner',
            '-loglevel',
            'error',
            '-y',
            '-i',
            joinedPath,
            '-c:a',
            'pcm_f32le',
            '-ar',
            String(TIGHTEN_SAMPLE_RATE_HZ),
            '-ac',
            '1',
            tempVoicePath,
          ],
          { memoryMb: TIGHTEN_MEMORY_MB, signal: ctx.signal },
        );
        // Documents are complete at temp siblings first and only
        // then renamed under ctx.tmpDir, like the other media nodes.
        const wordsFile = {
          words: plan.words.map((word) => ({
            text: word.text,
            start: word.startSeconds,
            end: word.endSeconds,
            seg: word.seg,
            src: word.src,
          })),
        };
        const timelineFile = {
          version: 1,
          rate: { num: rate.num, den: rate.den },
          frames: plan.frames,
          totalSeconds: plan.totalSeconds,
          segments: plan.segments,
        };
        await writeFile(tempWordsPath, `${JSON.stringify(wordsFile, null, 2)}\n`, 'utf8');
        await writeFile(tempTimelinePath, `${JSON.stringify(timelineFile, null, 2)}\n`, 'utf8');
        await rename(tempVoicePath, voicePath);
        await rename(tempWordsPath, wordsPath);
        await rename(tempTimelinePath, timelinePath);
      } catch (error) {
        await cleanupTemps();
        if (error instanceof CutwrightError) {
          throw error;
        }
        throw new CutwrightError(
          finding('CR-E4303', {
            message: `Could not write the tighten output files: ${voicePath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: voicePath },
            data: { outputPath: voicePath, wordsPath, timelinePath },
          }),
          { cause: error },
        );
      }

      const producedBy: Asset['producedBy'] = {
        node: 'tighten',
        kind: 'tighten',
        kindVersion: TIGHTEN_NODE_VERSION,
        inputs: [videoInput.key, timelineInput.key, wordsInput.key],
      };
      const stamp = async (path: string, type: Asset['type']): Promise<Asset> => {
        let hash: { sha256: string; bytes: number };
        try {
          hash = await hashFileSha256(path);
        } catch (error) {
          throw new CutwrightError(
            finding('CR-E4303', {
              message: `Could not read the finished tighten output: ${path}.`,
              hint: 'Check that the output directory exists, is writable and has enough free space.',
              location: { file: path },
              data: { outputPath: path },
            }),
            { cause: error },
          );
        }
        return {
          key: hash.sha256,
          type,
          path,
          sha256: hash.sha256,
          bytes: hash.bytes,
          producedBy,
        };
      };
      const voice = await stamp(voicePath, 'audio');
      const words = await stamp(wordsPath, 'words');
      const timelineAsset = await stamp(timelinePath, 'timeline');
      ctx.log.info(
        `Tightened ${String(plan.segments.length)} segment(s) into ${String(plan.frames)} frames with ${String(plan.words.length)} words.`,
      );
      return { voice, words, timeline: timelineAsset };
    },
  };
}

/**
 * The `tighten` node kind: the shared instance planners and
 * executors register.
 */
export const tightenNode: NodeKind<
  TightenParams,
  { voice: 'audio'; words: 'words'; timeline: 'timeline' }
> = createTightenNode();
