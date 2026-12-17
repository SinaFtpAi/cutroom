import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { CutwrightError, finding, frameToSeconds, toFrame } from '@cutwright/core';
import type { Asset, NodeContext, NodeKind } from '@cutwright/core';
import { probeMedia, run } from '@cutwright/media';
import { hashFileSha256, tempSiblingPath } from './internal/media-helpers.js';

import {
  assertSfxOutput,
  buildSfxArgs,
  measureSfxPeak,
  readCreditsForSound,
  sfxPlacementForPeak,
} from './sfx-build.js';
import { isSoundCredited, resolveSfxAnchorFrame, resolveSfxSoundFile } from './sfx-library.js';
import type {
  MeasureSfxPeakResult,
  SfxAnchorTables,
  SfxParams,
  SfxPlacement,
} from './sfx-types.js';
import { SFX_MEMORY_MB, SFX_NODE_VERSION, SfxParamsSchema, sfxFailure } from './sfx-types.js';

/**
 * Creates the `sfx` node kind.
 *
 * @returns The `sfx` node kind.
 */
export function createSfxNode(): NodeKind<SfxParams, { video: 'video' }> {
  return {
    kind: 'sfx',
    version: SFX_NODE_VERSION,
    params: SfxParamsSchema,
    inputs: { video: 'video' },
    // The optional voice port carries the processed voice track
    // (tighten/voice-clean output) onto a picture the picture nodes
    // left silent: wired plans mux that soundtrack here instead of
    // the video's own audio (finding 2).
    optionalInputs: { voice: 'audio' },
    outputs: { video: 'video' },
    resources: { memoryMb: SFX_MEMORY_MB },
    deterministic: true,
    async execute(ctx: NodeContext<SfxParams>): Promise<Record<'video', Asset>> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw sfxFailure(
          'CR-E2001',
          'The sfx node has no video input.',
          'Connect a video asset to the video input of the sfx node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      const voice = ctx.inputs.voice;
      const probe = await probeMedia(video.path, { signal: ctx.signal });
      for (const item of probe.findings) {
        ctx.findings.add(item);
      }
      // The soundtrack is the wired voice when present: the picture
      // chain (base, composite) carries no audio, so the video's own
      // stream is silent by construction on a compiled plan.
      const soundtrackProbe =
        voice === undefined ? probe : await probeMedia(voice.path, { signal: ctx.signal });
      if (voice !== undefined) {
        for (const item of soundtrackProbe.findings) {
          ctx.findings.add(item);
        }
      }
      if (soundtrackProbe.audio === null) {
        if (voice !== undefined) {
          throw sfxFailure(
            'CR-E3002',
            `Voice file has no audio stream to mix sound effects onto: ${voice.path}.`,
            'Check that the voice file is a complete audio file with sound, or re-export it and try again.',
            { path: voice.path, reason: 'no-voice-audio-stream' },
          );
        }
        throw sfxFailure(
          'CR-E3002',
          `Media file has no audio stream to mix sound effects onto: ${video.path}.`,
          'Check that the file is a complete media file with sound, or re-export it and try again.',
          { path: video.path, reason: 'no-audio-stream' },
        );
      }
      if (probe.frameRate === null || probe.durationFrames < 1) {
        throw sfxFailure(
          'CR-E3002',
          `Media file has no measurable timeline to place sound effects on: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          {
            path: video.path,
            reason: probe.frameRate === null ? 'no-frame-rate' : 'no-frames',
          },
        );
      }
      // The picture is copied, not retimed, but anchors are read in
      // timeline frames: a video probed at another rate would put
      // every peak at the wrong audio time. Cross-multiplication
      // compares speeds, so 60/2 still matches 30/1.
      if (
        probe.video !== null &&
        probe.frameRate.num * ctx.rate.den !== ctx.rate.num * probe.frameRate.den
      ) {
        throw sfxFailure(
          'CR-E3002',
          `Video frame rate ${String(probe.frameRate.num)}/${String(probe.frameRate.den)} fps (${video.path}) does not match the timeline rate ${String(ctx.rate.num)}/${String(ctx.rate.den)} fps.`,
          'Re-export the video at the timeline frame rate, or set the timeline rate to the video frame rate.',
          {
            path: video.path,
            reason: 'frame-rate-mismatch',
            actualRate: probe.frameRate,
            expectedRate: ctx.rate,
          },
        );
      }
      const sampleRate = soundtrackProbe.audio.sampleRate;
      const channels = soundtrackProbe.audio.channels;
      if (sampleRate === null || channels === null) {
        throw sfxFailure(
          'CR-E3002',
          `Media file reports no sample rate or channel count to mix sound effects onto: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          { path: video.path, reason: 'no-audio-shape' },
        );
      }

      // The soundtrack shape is checked here, before any cue is
      // resolved or peak decoded, because buildSfxArgs would only
      // refuse it after every sample had already been measured.
      if (channels !== 1 && channels !== 2) {
        throw sfxFailure(
          'CR-E3003',
          `SFX mix supports mono or stereo soundtracks; got ${String(channels)} channels.`,
          'Re-export the soundtrack as mono or stereo before adding sound effects.',
          { channels, reason: 'channels-unsupported' },
        );
      }

      // Resolve every cue before spawning anything: anchor frames,
      // library files, credits and measured peaks all refuse here, so
      // a bad cue fails in milliseconds instead of after an encode.
      // Anchors resolve (and bound against the input duration) for
      // all cues first, so a past-end cue refuses before any sound is
      // resolved or peak decoded: at or past the last frame the hit
      // would be delayed past the voice and silently truncated by
      // the first-duration mix.
      const tables: SfxAnchorTables = {
        segments: ctx.params.segments,
        markers: ctx.params.markers,
        words: ctx.params.words,
      };
      const durationFrames = Number(probe.durationFrames);
      const anchorFrames: number[] = [];
      for (let cueIndex = 0; cueIndex < ctx.params.sfx.length; cueIndex += 1) {
        const cue = ctx.params.sfx[cueIndex];
        if (cue === undefined) {
          anchorFrames.push(0);
          continue;
        }
        const cueLabel = `sfx[${String(cueIndex)}]`;
        const anchorFrame = resolveSfxAnchorFrame(cue.at, tables, cueLabel);
        if (anchorFrame >= durationFrames) {
          throw sfxFailure(
            'CR-E3003',
            `${cueLabel} anchors to frame ${String(anchorFrame)}, which is at or past the end of the ${String(durationFrames)} frames input.`,
            'Anchor the cue before the last frame of the input.',
            {
              cue: cueLabel,
              anchorFrame,
              durationFrames,
              reason: 'anchor-past-end',
            },
          );
        }
        anchorFrames.push(anchorFrame);
      }
      const creditsByFile = new Map<string, string>();
      const peakByFile = new Map<string, MeasureSfxPeakResult>();
      const placements: SfxPlacement[] = [];
      for (let cueIndex = 0; cueIndex < ctx.params.sfx.length; cueIndex += 1) {
        const cue = ctx.params.sfx[cueIndex];
        if (cue === undefined) {
          continue;
        }
        const cueLabel = `sfx[${String(cueIndex)}]`;
        const anchorFrame = anchorFrames[cueIndex] ?? 0;
        const resolved = await resolveSfxSoundFile(cue.sound, ctx.params.libraryDir);
        let creditsText = creditsByFile.get(resolved.filePath);
        if (creditsText === undefined) {
          creditsText = await readCreditsForSound(ctx.params, resolved.filePath);
          creditsByFile.set(resolved.filePath, creditsText);
        }
        if (!isSoundCredited(creditsText, resolved.stem)) {
          throw sfxFailure(
            'CR-E3003',
            `${cueLabel} sound "${cue.sound}" has no entry in the sfx library credits file.`,
            'Add the sound with its source and licence to the credits file in sound/sfx.',
            {
              cue: cueLabel,
              sound: cue.sound,
              stem: resolved.stem,
              libraryDir: ctx.params.libraryDir,
              reason: 'sound-not-credited',
            },
          );
        }
        let measured = peakByFile.get(resolved.filePath);
        if (measured === undefined) {
          measured = await measureSfxPeak(resolved.filePath, {
            tmpDir: ctx.tmpDir,
            signal: ctx.signal,
          });
          peakByFile.set(resolved.filePath, measured);
        }
        const anchorSeconds = frameToSeconds(toFrame(anchorFrame), ctx.rate);
        const placement = sfxPlacementForPeak(anchorSeconds, measured.peakSeconds);
        placements.push({ filePath: resolved.filePath, gainDb: cue.gainDb, ...placement });
      }

      const outputPath = join(ctx.tmpDir, 'sfx.mov');
      const tempPath = tempSiblingPath(outputPath);
      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        await run(
          'ffmpeg',
          buildSfxArgs({
            videoPath: video.path,
            ...(voice === undefined ? {} : { voicePath: voice.path }),
            outputPath: tempPath,
            placements,
            sampleRate,
            channels,
            frameCount: Number(probe.durationFrames),
            frameRate: ctx.rate,
            hasVideo: probe.video !== null,
          }),
          { memoryMb: SFX_MEMORY_MB, signal: ctx.signal },
        );
        const outputProbe = await probeMedia(tempPath, { signal: ctx.signal });
        assertSfxOutput({
          outputPath,
          sourcePath: video.path,
          expectedFrameCount: Number(probe.durationFrames),
          outputProbe,
        });
        // No half-written output survives a failure (C4): the complete
        // temp file is only renamed into place under `ctx.tmpDir` for
        // the executor to publish.
        await rename(tempPath, outputPath);
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        await rm(outputPath, { force: true }).catch(() => undefined);
        if (error instanceof CutwrightError) {
          throw error;
        }
        throw new CutwrightError(
          finding('CR-E4303', {
            message: `Could not write the sfx output file: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath, sourcePath: video.path },
          }),
          { cause: error },
        );
      }

      let sha256: string;
      let bytes: number;
      try {
        ({ sha256, bytes } = await hashFileSha256(outputPath));
      } catch (error) {
        throw new CutwrightError(
          finding('CR-E4303', {
            message: `Could not read the finished sfx output: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath },
          }),
          { cause: error },
        );
      }
      ctx.log.info(`Mixed ${String(placements.length)} sound effects onto ${video.path}.`);
      return {
        video: {
          key: sha256,
          type: 'video',
          path: outputPath,
          sha256,
          bytes,
          producedBy: {
            node: 'sfx',
            kind: 'sfx',
            kindVersion: SFX_NODE_VERSION,
            inputs: [video.key, ...(voice === undefined ? [] : [voice.key])],
          },
        },
      };
    },
  };
}

/**
 * The `sfx` node kind: the shared instance planners and executors
 * register.
 */
export const sfxNode: NodeKind<SfxParams, { video: 'video' }> = createSfxNode();
