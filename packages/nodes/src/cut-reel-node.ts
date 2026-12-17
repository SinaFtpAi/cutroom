import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { CutwrightError, finding, frameToSeconds, toFrame } from '@cutwright/core';
import type { Asset, NodeContext, NodeKind, Rate } from '@cutwright/core';
import { JOIN_FADE_SECONDS, probeMedia, run } from '@cutwright/media';
import { readMeasuredTimeline, timelineVideoSpans } from './audio-chain.js';
import { displayedSize, hashFileSha256, tempSiblingPath } from './internal/media-helpers.js';

import {
  buildCutReelAudioArgs,
  buildCutReelClipArgs,
  buildCutReelConcatArgs,
  buildCutReelFinalMuxArgs,
} from './cut-reel-args.js';
import type { CutReelClip, CutReelParams, CutReelSegmentRow } from './cut-reel-params.js';
import {
  CUT_REEL_MEMORY_MB,
  CUT_REEL_NODE_VERSION,
  CutReelParamsSchema,
  cutReelFailure,
  renderSegmentsYaml,
} from './cut-reel-params.js';
import { proveTimelineEdges } from './cut-reel-proof.js';

/**
 * Creates the `cut-reel` node kind.
 *
 * @returns The cut-reel node kind.
 */
export function createCutReelNode(): NodeKind<CutReelParams, { video: 'video' }> {
  return {
    kind: 'cut-reel',
    version: CUT_REEL_NODE_VERSION,
    params: CutReelParamsSchema,
    inputs: { timeline: 'timeline' },
    outputs: { video: 'video' },
    resources: { heavy: true, memoryMb: CUT_REEL_MEMORY_MB, decoders4k: 1 },
    deterministic: true,
    // The aligned words are named only by the `wordsPath` param, so
    // their content hash joins the cache key through this
    // declaration: re-aligned words at the same path must miss the
    // cache and re-run the edge proof, never reuse a reel proved
    // against the old words.
    paramFilePaths: (params: unknown): string[] => {
      if (typeof params !== 'object' || params === null) {
        return [];
      }
      const wordsPath: unknown = (params as { wordsPath?: unknown }).wordsPath;
      return typeof wordsPath === 'string' && wordsPath !== '' ? [wordsPath] : [];
    },
    async execute(ctx: NodeContext<CutReelParams>): Promise<Record<'video', Asset>> {
      const timelineInput = ctx.inputs.timeline;
      if (timelineInput === undefined) {
        throw cutReelFailure(
          'CR-E2001',
          'The cut-reel node has no timeline input.',
          'Connect the measured cut-plan timeline asset to the timeline input of the cut-reel node.',
          { reason: 'missing-input', input: 'timeline' },
        );
      }
      const rate: Rate = ctx.params.rate ?? ctx.rate;
      const timeline = await readMeasuredTimeline(timelineInput.path);
      if (timeline.rate.num * rate.den !== rate.num * timeline.rate.den) {
        throw cutReelFailure(
          'CR-E3003',
          `Measured timeline rate ${String(timeline.rate.num)}/${String(timeline.rate.den)} fps does not match the run rate ${String(rate.num)}/${String(rate.den)} fps.`,
          'Wire the timeline the cut-plan node measured at the run frame rate, or set the run rate to the timeline rate.',
          { reason: 'timeline-rate-mismatch', timelineRate: timeline.rate, expectedRate: rate },
        );
      }
      const clips: CutReelClip[] = [];
      const clipNames: string[] = [];
      for (const span of timelineVideoSpans(timeline)) {
        if (span.sourceStartFrame === undefined || span.sourceEndFrame === undefined) {
          throw cutReelFailure(
            'CR-E3003',
            `Measured timeline carries a gap at frames ${String(span.timelineStartFrame)} to ${String(span.timelineEndFrame)}, which the cut reel cannot assemble.`,
            'Run the cut plan again so the measured timeline has one segment per planned segment with no gaps.',
            {
              timelineStartFrame: span.timelineStartFrame,
              timelineEndFrame: span.timelineEndFrame,
              reason: 'timeline-gap',
            },
          );
        }
        if (span.sourcePath === undefined) {
          throw cutReelFailure(
            'CR-E3003',
            `Measured timeline segment "${span.name ?? ''}" carries no source file to trim from.`,
            'Wire the timeline the cut-plan node wrote, whose segments name their source files.',
            { segmentId: span.name ?? '', reason: 'timeline-missing-source-path' },
          );
        }
        clips.push({
          sourcePath: span.sourcePath,
          startFrame: span.sourceStartFrame,
          endFrame: span.sourceEndFrame,
        });
        clipNames.push(span.name ?? '');
      }
      // The compiler emits the planned segment ids (fix round, finding
      // 13): validate them against the measured clip names instead of
      // declaring a param nothing reads, so a hand-built plan pairing
      // the wrong segments with this timeline refuses before assembly.
      if (ctx.params.segments !== undefined) {
        const plannedSegments = ctx.params.segments;
        const segmentsMatch =
          plannedSegments.length === clipNames.length &&
          plannedSegments.every((segmentId, index) => segmentId === clipNames[index]);
        if (!segmentsMatch) {
          throw cutReelFailure(
            'CR-E3003',
            `Planned segments ${plannedSegments.join(', ')} do not match the measured timeline segments ${clipNames.join(', ')}.`,
            'Wire the cut-plan timeline asset for the planned segments, or rebuild the plan from the edit.',
            {
              plannedSegments,
              timelineSegments: clipNames,
              reason: 'segments-timeline-mismatch',
            },
          );
        }
      }
      if (clips.length === 0) {
        throw cutReelFailure(
          'CR-E3003',
          'The measured timeline carries no segments to assemble.',
          'Wire the cut-plan timeline asset, which carries one named segment per edit segment.',
          { reason: 'timeline-no-clips' },
        );
      }
      // The generated segments list is rendered before any assembly
      // work, so an unspellable id or crossing edge refuses in the
      // same early pass as the other timeline shape errors; the
      // text is written only after the reel itself is assembled.
      let segmentsText: string | undefined;
      if (ctx.params.segmentsPath !== undefined) {
        const segmentRows: CutReelSegmentRow[] = [];
        for (const [clipIndex, clip] of clips.entries()) {
          const segmentId = clipNames[clipIndex] ?? '';
          // A missing entry refuses instead of defaulting to one
          // source: a multi-source edit would otherwise write
          // segments.yaml naming footage the segment never cuts from.
          const segmentSource = ctx.params.segmentSources?.[segmentId];
          if (segmentSource === undefined) {
            throw cutReelFailure(
              'CR-E3003',
              `Segment "${segmentId}" has no source named in segmentSources for the generated segments file.`,
              `Name the footage source of segment "${segmentId}" in segmentSources, then run again.`,
              { segment: segmentId, reason: 'segment-source-missing' },
            );
          }
          segmentRows.push({
            id: segmentId,
            source: segmentSource,
            inSeconds: frameToSeconds(toFrame(clip.startFrame), rate),
            outSeconds: frameToSeconds(toFrame(clip.endFrame), rate),
          });
        }
        segmentsText = renderSegmentsYaml(segmentRows);
      }

      // Probe each distinct source once: the first clip's displayed
      // size is the canvas, every source must run at the timeline
      // rate, and audio presence must agree across sources.
      interface SourceFacts {
        width: number;
        height: number;
        hasAudio: boolean;
        durationSeconds: number;
      }

      const factsByPath = new Map<string, SourceFacts>();
      for (const clip of clips) {
        if (factsByPath.has(clip.sourcePath)) {
          continue;
        }
        const probe = await probeMedia(clip.sourcePath, { signal: ctx.signal });
        for (const item of probe.findings) {
          ctx.findings.add(item);
        }
        const size = displayedSize(probe.width, probe.height, probe.rotation);
        if (probe.video === null || probe.frameRate === null || size === null) {
          throw cutReelFailure(
            'CR-E3002',
            `Media file has no usable video stream to cut from: ${clip.sourcePath}.`,
            'Check that the source file is a complete media file, or re-export it and try again.',
            { path: clip.sourcePath, reason: 'no-video-stream' },
          );
        }
        if (probe.frameRate.num * rate.den !== rate.num * probe.frameRate.den) {
          throw cutReelFailure(
            'CR-E3002',
            `Source frame rate ${String(probe.frameRate.num)}/${String(probe.frameRate.den)} fps (${clip.sourcePath}) does not match the timeline rate ${String(rate.num)}/${String(rate.den)} fps.`,
            'Cut from sources at the preset frame rate, or set the preset rate to the source rate.',
            {
              path: clip.sourcePath,
              reason: 'frame-rate-mismatch',
              actualRate: probe.frameRate,
              expectedRate: rate,
            },
          );
        }
        factsByPath.set(clip.sourcePath, {
          width: size.width,
          height: size.height,
          hasAudio: probe.audio !== null,
          // The edge proof measures durations in seconds; the frame
          // count converts at the source rate (already matched to
          // the timeline rate above), never at the timeline rate.
          durationSeconds:
            probe.durationSeconds ?? frameToSeconds(probe.durationFrames, probe.frameRate),
        });
      }
      const firstClip = clips[0];
      const canvas = firstClip === undefined ? undefined : factsByPath.get(firstClip.sourcePath);
      if (canvas === undefined) {
        throw cutReelFailure(
          'CR-E3003',
          'The measured timeline carries no segments to assemble.',
          'Wire the cut-plan timeline asset, which carries one named segment per edit segment.',
          { reason: 'timeline-no-clips' },
        );
      }
      // Mixed displayed sizes refuse (fix round, finding 8): scaling a
      // differently sized source onto the first clip's canvas silently
      // distorts it whenever the aspects differ, and the cut plan never
      // measured a canvas change.
      const displayedSizes = [
        ...new Set(
          [...factsByPath.values()].map(
            (facts) => `${String(facts.width)}x${String(facts.height)}`,
          ),
        ),
      ];
      if (displayedSizes.length > 1) {
        throw cutReelFailure(
          'CR-E3003',
          `Cut sources have mixed displayed sizes (${displayedSizes.join(', ')}), which the reel cannot assemble on one canvas.`,
          'Cut from sources that share one displayed size, or split the edit so each run cuts from one size.',
          { displayedSizes, reason: 'mixed-source-sizes' },
        );
      }
      const audioPresence = new Set([...factsByPath.values()].map((facts) => facts.hasAudio));
      if (audioPresence.size !== 1) {
        throw cutReelFailure(
          'CR-E3003',
          'Cut sources disagree on audio presence, so the reel cannot keep one audio stream.',
          'Trim sources that all carry audio, or all carry none, then run again.',
          { reason: 'mixed-audio-presence' },
        );
      }
      const hasAudio = canvas.hasAudio;
      const expectedFrames = clips.reduce(
        (total, clip) => total + (clip.endFrame - clip.startFrame),
        0,
      );

      // The measured-edge proof runs before any assembly work, so
      // a clipped onset refuses while the run has spent nothing on
      // trims (constitution C4 fail-early).
      if (ctx.params.wordsPath !== undefined) {
        await proveTimelineEdges({
          clips,
          clipNames,
          wordsPath: ctx.params.wordsPath,
          silenceDb: ctx.params.silenceDb,
          silenceMinSeconds: ctx.params.silenceMinSeconds,
          rate,
          hasAudio,
          signal: ctx.signal,
          durationsByPath: new Map(
            [...factsByPath].map(([sourcePath, facts]) => [sourcePath, facts.durationSeconds]),
          ),
        });
      }

      const outputPath = join(ctx.tmpDir, 'cut-reel.mp4');
      const tempPath = tempSiblingPath(outputPath);
      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        // One ffmpeg invocation per clip, in timeline order: each opens
        // exactly one input, so concurrent decoding never exceeds the
        // declared single 4K decoder however many sources the timeline
        // cuts from (fix round, finding 8).
        const clipPaths: string[] = [];
        const audioClipPaths: string[] = [];
        for (const [clipIndex, clip] of clips.entries()) {
          const clipPath = join(ctx.tmpDir, `clip-${String(clipIndex).padStart(4, '0')}.mp4`);
          // Video-only intermediates on the frame grid: audio rides
          // separate WAV intermediates (below), so no AAC priming can
          // shift a clip's onset at the join.
          await run(
            'ffmpeg',
            buildCutReelClipArgs({
              clip,
              canvasWidth: canvas.width,
              canvasHeight: canvas.height,
              rate,
              hasAudio: false,
              outputPath: clipPath,
            }),
            { memoryMb: CUT_REEL_MEMORY_MB, signal: ctx.signal },
          );
          clipPaths.push(clipPath);
          if (hasAudio) {
            const audioClipPath = join(
              ctx.tmpDir,
              `clip-${String(clipIndex).padStart(4, '0')}.wav`,
            );
            await run(
              'ffmpeg',
              buildCutReelAudioArgs({
                clip,
                rate,
                outputPath: audioClipPath,
                joinFadeSeconds: ctx.params.joinFadeSeconds ?? JOIN_FADE_SECONDS,
              }),
              {
                memoryMb: CUT_REEL_MEMORY_MB,
                signal: ctx.signal,
              },
            );
            audioClipPaths.push(audioClipPath);
          }
        }
        // Join by stream copy through the concat demuxer: the joins
        // decode nothing, and every intermediate shares encoder
        // parameters, so each copy is a plain packet splice on the
        // frame grid (video) and the sample grid (audio).
        const writeConcatList = async (
          listName: string,
          paths: readonly string[],
        ): Promise<string> => {
          const listPath = join(ctx.tmpDir, listName);
          const listText = paths
            .map((clipPath) => `file '${clipPath.replaceAll("'", "'\\''")}'`)
            .join('\n');
          await writeFile(listPath, `${listText}\n`, 'utf8');
          return listPath;
        };
        const joinedVideoPath = join(ctx.tmpDir, 'joined-video.mp4');
        const videoListPath = await writeConcatList('concat-list.txt', clipPaths);
        await run(
          'ffmpeg',
          buildCutReelConcatArgs({
            listPath: videoListPath,
            hasAudio: false,
            outputPath: joinedVideoPath,
          }),
          { memoryMb: CUT_REEL_MEMORY_MB, signal: ctx.signal },
        );
        let joinedAudioPath: string | undefined;
        if (hasAudio) {
          joinedAudioPath = join(ctx.tmpDir, 'joined-audio.wav');
          const audioListPath = await writeConcatList('concat-audio-list.txt', audioClipPaths);
          await run(
            'ffmpeg',
            buildCutReelConcatArgs({
              listPath: audioListPath,
              hasAudio: true,
              outputPath: joinedAudioPath,
            }),
            { memoryMb: CUT_REEL_MEMORY_MB, signal: ctx.signal },
          );
        }
        // One AAC encode over the spliced WAV at the final mux.
        await run(
          'ffmpeg',
          buildCutReelFinalMuxArgs({
            videoPath: joinedVideoPath,
            ...(joinedAudioPath === undefined ? {} : { audioPath: joinedAudioPath }),
            outputPath: tempPath,
          }),
          { memoryMb: CUT_REEL_MEMORY_MB, signal: ctx.signal },
        );
        const outputProbe = await probeMedia(tempPath, { signal: ctx.signal });
        if (Number(outputProbe.durationFrames) !== expectedFrames) {
          throw cutReelFailure(
            'CR-E3101',
            `Cut reel has ${String(Number(outputProbe.durationFrames))} frames, not the measured ${String(expectedFrames)}.`,
            'Check the source files against the measured timeline, then run again.',
            {
              expectedFrames,
              actualFrames: Number(outputProbe.durationFrames),
              reason: 'frame-count-mismatch',
            },
          );
        }
        await rename(tempPath, outputPath);
        // The generated segments list lands only after the reel
        // assembles, written through a temp sibling and renamed so
        // a failed write never leaves a half-written segments file
        // that `edit.yaml` could reference.
        if (segmentsText !== undefined && ctx.params.segmentsPath !== undefined) {
          const segmentsPath = ctx.params.segmentsPath;
          const segmentsTempPath = tempSiblingPath(segmentsPath);
          try {
            await mkdir(dirname(segmentsPath), { recursive: true });
            await writeFile(segmentsTempPath, segmentsText, 'utf8');
            await rename(segmentsTempPath, segmentsPath);
          } catch (error) {
            await rm(segmentsTempPath, { force: true }).catch(() => undefined);
            throw new CutwrightError(
              finding('CR-E4303', {
                message: `Could not write the generated segments file: ${segmentsPath}.`,
                hint: 'Check that the segments directory exists, is writable and has enough free space.',
                location: { file: segmentsPath },
                data: { outputPath: segmentsPath },
              }),
              { cause: error },
            );
          }
        }
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        await rm(outputPath, { force: true }).catch(() => undefined);
        if (error instanceof CutwrightError) {
          throw error;
        }
        throw new CutwrightError(
          finding('CR-E4303', {
            message: `Could not write the cut-reel output file: ${outputPath}.`,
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
            message: `Could not read the finished cut-reel output: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath },
          }),
          { cause: error },
        );
      }
      ctx.log.info(
        `Assembled cut reel of ${String(clips.length)} segment(s), ${String(expectedFrames)} frames.`,
      );
      return {
        video: {
          key: hash.sha256,
          type: 'video',
          path: outputPath,
          sha256: hash.sha256,
          bytes: hash.bytes,
          producedBy: {
            node: 'cut-reel',
            kind: 'cut-reel',
            kindVersion: CUT_REEL_NODE_VERSION,
            inputs: [timelineInput.key],
          },
        },
      };
    },
  };
}

/**
 * The `cut-reel` node kind: the shared instance planners and
 * executors register.
 */
export const cutReelNode: NodeKind<CutReelParams, { video: 'video' }> = createCutReelNode();
