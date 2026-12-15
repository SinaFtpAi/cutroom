import { lstat, mkdir, readFile, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';

import { CutroomError, finding, frameToSeconds, toFrame } from '@cutroom/core';
import type { Asset, NodeContext, NodeKind, Rate } from '@cutroom/core';
import { aformat, amix, aresample, asetpts, atrim, probeMedia, run } from '@cutroom/media';
import type { MediaProbe } from '@cutroom/media';
import { z } from 'zod';

import { DURATION_DECIMALS, hashFileSha256, tempSiblingPath } from './internal/media-helpers.js';

/**
 * The `sfx` node kind (task P6.03): anchored sound-effect cues mixed
 * onto the soundtrack. The soundtrack is the wired `voice` audio
 * asset when one is connected (the tighten/voice-clean chain, task
 * P6.09 fix round finding 2: the picture nodes drop audio, so the
 * processed voice travels on its own port and is muxed here, the
 * first node of the sound tail), otherwise the input video's own
 * audio stream. Each cue lands where its anchor resolves
 * in timeline frames (the same anchor kinds a graphics cue carries:
 * a frame, a segment start or end, a named marker, or a word occurrence
 * in a segment), and the sample is placed by its measured peak, never
 * by its file start: many library hits carry a quiet head before the
 * transient, so placing the file start on the anchor would put the
 * audible hit late by that head (the peak-delay lesson). Gains are in
 * decibels, applied exactly (`normalize=0` on the mix), and the picture
 * is stream-copied so no second picture decode happens. The output is
 * float PCM in a MOV intermediate like `audio-chain`; the later mix and
 * loudness steps master it.
 *
 * Sounds resolve from the workspace library directory (`sound/sfx/` by
 * default, passed absolute by the wiring) rather than arriving as input
 * assets: the edit names a sound (`click-soft`), the node finds the one
 * library file carrying that stem, and the library's credits file must
 * mention every sound used, so an uncredited effect refuses here instead
 * of reaching the final. Sample contents are not graph inputs yet, so
 * they do not enter the cache key (see the P6.09 wiring note in the task
 * report).
 *
 * Runs past 50 lines in `execute` on purpose: the node-kind interface
 * is that one method, which must probe, resolve anchors and library
 * sounds, measure peaks, mix, verify and stamp its asset in one
 * dispatch (the same shape as the other node kinds in this package).
 */

/**
 * Memory cap for one sfx run, in megabytes: decoding the soundtrack plus
 * a handful of short library samples and mixing them fits inside it;
 * the picture is stream-copied, never decoded. This is the planned
 * declaration for the `sfx` kind in `compile.ts`.
 */
export const SFX_MEMORY_MB = 512;

/**
 * Version of this node kind; bumped when its output can change, and
 * part of every cache key and of each produced asset's provenance.
 */
const SFX_NODE_VERSION = '1' as const;

/**
 * Audio file extensions a library sound may carry, lowercase with dot.
 * The library holds mixed banks (wav hits beside mp3 recordings), so a
 * stem match considers every one of them and refuses when two files
 * share the stem: picking one silently would place the wrong sound.
 */
const SFX_AUDIO_EXTENSIONS: ReadonlySet<string> = new Set([
  '.wav',
  '.mp3',
  '.ogg',
  '.opus',
  '.m4a',
  '.aac',
  '.flac',
  '.aif',
  '.aiff',
]);

/**
 * Largest decoded sample kept in memory while its peak is measured, in
 * bytes: mono float32 at 48 kHz is 192 KB per second, so this cap holds
 * about five minutes of sample. Library effects are seconds long; a
 * longer file is a bed wearing an effect's name and should be trimmed
 * or split before it is cued.
 */
const SFX_PEAK_DECODE_MAX_BYTES = 64 * 1024 * 1024;

/**
 * One cue anchor in frame space, mirroring the compiled anchor the
 * `compile.ts` compiler emits for `sound.sfx` entries and the graphics
 * cue anchor it shares the shape with: exactly one of a word in a
 * segment, a segment, a frame, or a marker (`seconds` anchors already
 * became frames at compile time, constitution C3). `occurrence` belongs
 * only to the word anchor and `segmentEnd` only to the segment anchor.
 */
export const SfxAnchorParamsSchema = z
  .strictObject({
    word: z.string().trim().min(1).optional(),
    segment: z.string().trim().min(1).optional(),
    occurrence: z.number().int().nonnegative().optional(),
    segmentEnd: z.boolean().optional(),
    frame: z.number().int().nonnegative().optional(),
    marker: z.string().trim().min(1).optional(),
  })
  .refine(
    (anchor) => {
      const hasWord = anchor.word !== undefined;
      const hasSegment = anchor.segment !== undefined;
      const wordAnchor = hasWord && hasSegment;
      const segmentAnchor = hasSegment && !hasWord;
      const anchorGroups = [
        wordAnchor,
        segmentAnchor,
        anchor.frame !== undefined,
        anchor.marker !== undefined,
      ];
      const exactlyOneGroup = anchorGroups.filter((present) => present).length === 1;
      const wordHasSegment = !hasWord || hasSegment;
      const occurrenceBelongsToWord = anchor.occurrence === undefined || hasWord;
      const segmentEndBelongsToSegment = anchor.segmentEnd === undefined || segmentAnchor;
      return (
        exactlyOneGroup && wordHasSegment && occurrenceBelongsToWord && segmentEndBelongsToSegment
      );
    },
    {
      error:
        'An sfx anchor needs exactly one of a word in a segment, a segment, a frame or a marker.',
    },
  );

/**
 * Parsed sfx anchor params.
 */
export type SfxAnchorParams = z.infer<typeof SfxAnchorParamsSchema>;

/**
 * One sound-effect cue as the compiler emits it: where it lands, the
 * library sound name or path, and its gain in decibels.
 */
export const SfxCueParamsSchema = z.strictObject({
  at: SfxAnchorParamsSchema,
  sound: z.string().trim().min(1),
  // Bounded here, at plan validation, to the same -96 to +96 dB band
  // the mix builder enforces, so an out-of-range gain refuses in
  // milliseconds instead of after every sample is peak-decoded. The
  // builder keeps its own guard for direct callers.
  gainDb: z
    .number()
    .min(-96, { error: 'SFX gainDb must be between -96 and 96 decibels.' })
    .max(96, { error: 'SFX gainDb must be between -96 and 96 decibels.' })
    .refine((gain) => Number.isFinite(gain), {
      error: 'SFX gainDb must be a finite number of decibels.',
    }),
});

/**
 * Parsed sfx cue params.
 */
export type SfxCueParams = z.infer<typeof SfxCueParamsSchema>;

/**
 * One segment span in timeline frames, the measured table a segment
 * anchor resolves against (start, or end with `segmentEnd`). The wiring
 * supplies measured spans; declared edit spans would drift from the cut.
 */
export const SfxSegmentParamsSchema = z
  .strictObject({
    id: z.string().min(1),
    startFrame: z.number().int().nonnegative(),
    endFrame: z.number().int().positive(),
  })
  .refine((segment) => segment.endFrame > segment.startFrame, {
    error: 'SFX segment endFrame must be after its startFrame.',
    path: ['endFrame'],
  });

/**
 * Parsed sfx segment params.
 */
export type SfxSegmentParams = z.infer<typeof SfxSegmentParamsSchema>;

/**
 * One named marker in timeline frames, the table a marker anchor
 * resolves against.
 */
export const SfxMarkerParamsSchema = z.strictObject({
  name: z.string().min(1),
  frame: z.number().int().nonnegative(),
});

/**
 * Parsed sfx marker params.
 */
export type SfxMarkerParams = z.infer<typeof SfxMarkerParamsSchema>;

/**
 * One aligned word in timeline frames, in spoken order: a word anchor
 * picks the `occurrence`-th entry matching its segment and text.
 */
export const SfxWordParamsSchema = z.strictObject({
  segmentId: z.string().min(1),
  text: z.string().min(1),
  frame: z.number().int().nonnegative(),
});

/**
 * Parsed sfx word params.
 */
export type SfxWordParams = z.infer<typeof SfxWordParamsSchema>;

/**
 * Params of the `sfx` node kind: the anchored cues the compiler emits
 * under `sound.sfx`, the workspace library directory they resolve in,
 * the credits file that must credit every used sound, and the measured
 * anchor tables (segments, markers, words) in timeline frames.
 * `libraryDir` defaults to the workspace-relative `sound/sfx`; the
 * wiring passes the absolute workspace path. Without `creditsPath`,
 * each sound is credited by the nearest `credits.txt` (or
 * `CREDITS.txt`) from its own folder up to the library folder; an
 * explicit `creditsPath` wins for every sound and resolves against
 * the library folder when relative.
 */
export const SfxParamsSchema = z.strictObject({
  sfx: z.array(SfxCueParamsSchema).default([]),
  libraryDir: z.string().trim().min(1).default('sound/sfx'),
  creditsPath: z.string().trim().min(1).optional(),
  segments: z.array(SfxSegmentParamsSchema).default([]),
  markers: z.array(SfxMarkerParamsSchema).default([]),
  words: z.array(SfxWordParamsSchema).default([]),
});

/**
 * Parsed params of the `sfx` node kind.
 */
export type SfxParams = z.infer<typeof SfxParamsSchema>;

/**
 * The anchor resolution tables a cue anchor is read against: measured
 * segment spans, marker frames and aligned word frames, all in
 * timeline frames.
 */
export interface SfxAnchorTables {
  /** Measured segment spans by segment id. */
  segments: readonly SfxSegmentParams[];
  /** Named marker frames. */
  markers: readonly SfxMarkerParams[];
  /** Aligned words in spoken order. */
  words: readonly SfxWordParams[];
}

/**
 * One resolved library sound: the file to decode and the stem its
 * credit is looked up by.
 */
export interface ResolveSfxSoundFileResult {
  /** Absolute or library-relative path of the one matching file. */
  filePath: string;
  /** File name without its extension, as the credits file lists it. */
  stem: string;
}

/**
 * One placed cue ready for the mix render: the sample file, its gain
 * in decibels, its delay from the timeline head, and how much of its
 * head to trim when the peak offset runs past the anchor.
 */
export interface SfxPlacement {
  /** Library sample file to mix in. */
  filePath: string;
  /** Gain in decibels, applied exactly. */
  gainDb: number;
  /** Seconds from the timeline head to the (trimmed) sample start. */
  delaySeconds: number;
  /** Seconds of sample head to drop so the peak still lands on the anchor. */
  trimStartSeconds: number;
}

/**
 * Options for {@link buildSfxArgs}.
 */
export interface BuildSfxArgsOptions {
  /** Video file carrying the picture (and the soundtrack when no voice is wired). */
  videoPath: string;
  /**
   * Processed voice audio file to mix onto instead of the video's
   * own soundtrack (input 1); the picture still copies from input 0.
   */
  voicePath?: string | undefined;
  /** Output file path (the temp path when called from the node). */
  outputPath: string;
  /** Resolved placements, one per cue, in cue order. */
  placements: readonly SfxPlacement[];
  /** Sample rate every branch is resampled to, from the soundtrack probe. */
  sampleRate: number;
  /** Channel count of the soundtrack: 1 (mono) or 2 (stereo). */
  channels: number;
  /** Exact number of frames the output must contain (the input count). */
  frameCount: number;
  /** Timeline frame rate; the `-t` value derives from it. */
  frameRate: Rate;
  /** True when the input carries a video stream to copy through. */
  hasVideo: boolean;
}

/**
 * Options for {@link measureSfxPeak}.
 */
export interface MeasureSfxPeakOptions {
  /** Scratch folder for the decoded mono sample; created if missing. */
  tmpDir: string;
  /** Cancellation signal forwarded to the capped runner. */
  signal?: AbortSignal;
}

/**
 * One measured sample peak: where the loudest sample sits.
 */
export interface MeasureSfxPeakResult {
  /** Seconds from the sample head to its loudest sample. */
  peakSeconds: number;
  /** Absolute value of the loudest sample, 0 to 1 for normalised files. */
  peakAmplitude: number;
  /** Sample rate the sample was decoded at, in hertz. */
  sampleRate: number;
  /** Number of samples decoded. */
  sampleCount: number;
}

/**
 * The loudest sample of a decoded buffer, earliest on a tie.
 */
export interface FindPeakSampleResult {
  /** Index of the loudest sample. */
  index: number;
  /** Absolute value at that index. */
  amplitude: number;
}

/**
 * Builds a registered error for one sfx failure.
 *
 * @param code - Registered finding code, such as `CR-E3003`.
 * @param message - One sentence naming what went wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @returns The error to throw.
 */
function sfxFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutroomError {
  return new CutroomError(finding(code, { message, hint, data }));
}

/**
 * Resolves one cue anchor to its timeline frame. A frame anchor passes
 * through; a segment anchor reads the measured segment span (its end
 * with `segmentEnd`); a marker anchor reads the marker table; a word
 * anchor reads the `occurrence`-th (default first) aligned word with
 * its text in its segment. Exported as the test seam for the anchor
 * rules `execute` runs per cue.
 *
 * @param anchor - Compiled cue anchor to resolve.
 * @param tables - Measured segments, markers and words.
 * @param cueLabel - Cue name for error messages, such as `sfx[0]`.
 * @returns The anchor frame in timeline frames.
 * @throws {CutroomError} CR-E3003 when the anchor names a segment,
 *   marker or word the tables do not carry, or carries no usable kind
 *   (the schema rejects the last shape for parsed params; direct
 *   callers get the same refusal here).
 */
export function resolveSfxAnchorFrame(
  anchor: SfxAnchorParams,
  tables: SfxAnchorTables,
  cueLabel = 'sfx cue',
): number {
  if (anchor.frame !== undefined) {
    return anchor.frame;
  }
  if (anchor.marker !== undefined) {
    const marker = tables.markers.find((entry) => entry.name === anchor.marker);
    if (marker === undefined) {
      throw sfxFailure(
        'CR-E3003',
        `${cueLabel} anchors to marker "${anchor.marker}", which the edit markers do not declare.`,
        'Anchor to a marker name from the edit markers list, or add the marker.',
        { cue: cueLabel, marker: anchor.marker, reason: 'unknown-marker' },
      );
    }
    return marker.frame;
  }
  if (anchor.word !== undefined && anchor.segment !== undefined) {
    const occurrence = anchor.occurrence ?? 0;
    const matches = tables.words.filter(
      (word) => word.segmentId === anchor.segment && word.text === anchor.word,
    );
    const word = matches[occurrence];
    if (word === undefined) {
      throw sfxFailure(
        'CR-E3003',
        `${cueLabel} anchors to occurrence ${String(occurrence)} of word "${anchor.word}" in segment "${anchor.segment}", which the aligned words do not carry.`,
        'Anchor to a word the segment speaks, with an occurrence the segment reaches.',
        {
          cue: cueLabel,
          word: anchor.word,
          segment: anchor.segment,
          occurrence,
          reason: 'unknown-word',
        },
      );
    }
    return word.frame;
  }
  if (anchor.segment !== undefined) {
    const segment = tables.segments.find((entry) => entry.id === anchor.segment);
    if (segment === undefined) {
      throw sfxFailure(
        'CR-E3003',
        `${cueLabel} anchors to segment "${anchor.segment}", which the measured segments do not carry.`,
        'Anchor to a segment id from the edit segments list.',
        { cue: cueLabel, segment: anchor.segment, reason: 'unknown-segment' },
      );
    }
    return anchor.segmentEnd === true ? segment.endFrame : segment.startFrame;
  }
  throw sfxFailure(
    'CR-E3003',
    `${cueLabel} carries no anchor the sfx node can resolve.`,
    'Anchor the cue to a frame, a segment, a marker, or a word in a segment.',
    { cue: cueLabel, reason: 'empty-anchor' },
  );
}

/**
 * Tests whether a credits file credits one library sound. Studio banks
 * list their sounds as plain tokens in free text (`click-soft: made
 * locally`), as comma lists, or as path tokens (`pop/hit-5.mp3`), so a
 * sound is credited when a whitespace-, comma- or colon-separated
 * token equals its stem, its file name, or the basename stem of a
 * path token: a substring match would credit `click` from the token
 * `click-soft`.
 *
 * @param creditsText - Whole credits file text.
 * @param stem - Sound stem to look up, such as `click-soft`.
 * @returns True when the credits text carries the stem as a token.
 */
export function isSoundCredited(creditsText: string, stem: string): boolean {
  const tokens = creditsText.split(/[\s,;:]+/);
  return tokens.some((token) => {
    const trimmed = token.trim();
    if (trimmed === stem) {
      return true;
    }
    // A path token (`pop/hit-5.mp3`, as the rec bank lists its sounds)
    // credits by the stem of its basename, never by a substring of it.
    const fileName = basename(trimmed);
    if (fileName === stem) {
      return true;
    }
    const extension = extname(fileName).toLowerCase();
    return SFX_AUDIO_EXTENSIONS.has(extension) && fileName.slice(0, -extension.length) === stem;
  });
}

/**
 * Lists every audio file under a library folder, recursively, sorted
 * so resolution never depends on directory order.
 *
 * @param libraryDir - Library folder to walk.
 * @param sound - Sound name for error messages.
 * @returns Sorted audio file paths under the library.
 * @throws {CutroomError} CR-E4303 when the library cannot be read.
 */
async function listLibraryAudioFiles(libraryDir: string, sound: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      throw new CutroomError(
        finding('CR-E4303', {
          message: `Could not read the sfx library folder: ${directory}.`,
          hint: 'Check that the workspace sound/sfx folder exists and is readable.',
          data: { libraryDir, sound, reason: 'library-unreadable' },
        }),
        { cause: error },
      );
    }
    for (const entry of entries) {
      const entryPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(entryPath);
      } else if (SFX_AUDIO_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
        found.push(entryPath);
      }
    }
  };
  await walk(libraryDir);
  found.sort();
  return found;
}

/**
 * Tests whether a path is a folder or lies below it. Both paths must
 * already be absolute and normalised (`resolve` or `realpath` output).
 *
 * @param candidate - Path to test.
 * @param folder - Folder that must contain it.
 * @returns True when `candidate` is `folder` or inside it.
 */
function isInsideFolder(candidate: string, folder: string): boolean {
  return candidate === folder || candidate.startsWith(`${folder}${sep}`);
}

/**
 * Refuses a sound path outside the library (audit #1, major 4). The
 * written path must lie inside the library first; when the file
 * exists, its real path must also lie inside the library's real path,
 * so a symlink (to a file or through a symlinked folder) cannot reach
 * outside. A missing file skips the real-path check: there is nothing
 * to read, and the caller refuses it as not found.
 *
 * @param candidate - Absolute, normalised sound path.
 * @param sound - Cue sound as the edit wrote it, for the message.
 * @param libraryDir - Library folder as passed, for the message.
 * @param libraryRoot - Absolute, normalised library folder.
 * @throws {CutroomError} CR-E3003 when the path or its real path
 *   escapes the library, or a link at the path does not resolve;
 *   CR-E4303 when the library folder cannot be
 *   resolved.
 */
async function assertInsideLibrary(
  candidate: string,
  sound: string,
  libraryDir: string,
  libraryRoot: string,
): Promise<void> {
  if (!isInsideFolder(candidate, libraryRoot)) {
    throw sfxFailure(
      'CR-E3003',
      `SFX sound "${sound}" resolves outside the library folder ${libraryDir}.`,
      'Name a sound inside the workspace sound/sfx library, such as click-soft.',
      { sound, libraryDir, reason: 'escapes-library' },
    );
  }
  let realCandidate: string;
  try {
    realCandidate = await realpath(candidate);
  } catch {
    // Nothing at the path: the caller refuses it as not found. An
    // entry that exists but does not resolve (a dangling or looping
    // symlink) refuses here, so it cannot start resolving later.
    const entryExists = await lstat(candidate).then(
      () => true,
      () => false,
    );
    if (!entryExists) {
      return;
    }
    throw sfxFailure(
      'CR-E3003',
      `SFX sound "${sound}" is a link that does not resolve inside the library folder ${libraryDir}.`,
      'Copy the sound file into the workspace sound/sfx library instead of linking to it.',
      { sound, libraryDir, reason: 'symlink-unresolved' },
    );
  }
  let realLibraryRoot: string;
  try {
    realLibraryRoot = await realpath(libraryRoot);
  } catch (error) {
    throw new CutroomError(
      finding('CR-E4303', {
        message: `Could not read the sfx library folder: ${libraryDir}.`,
        hint: 'Check that the workspace sound/sfx folder exists and is readable.',
        data: { libraryDir, sound, reason: 'library-unreadable' },
      }),
      { cause: error },
    );
  }
  if (!isInsideFolder(realCandidate, realLibraryRoot)) {
    throw sfxFailure(
      'CR-E3003',
      `SFX sound "${sound}" links to ${realCandidate}, outside the library folder ${libraryDir}.`,
      'Copy the sound file into the workspace sound/sfx library instead of linking to it.',
      { sound, libraryDir, realPath: realCandidate, reason: 'symlink-escapes-library' },
    );
  }
}

/**
 * Resolves one cue sound to its library file. A sound carrying a path
 * separator (an absolute path included) resolves against the library
 * and must stay inside it; any other sound matches by stem against
 * every audio file in the library (recursively, so a bank subfolder
 * works). Containment is checked twice (audit #1, major 4): on the
 * written path, and on the real path once the file exists, so a
 * symlink inside the library cannot point the decoder at a file
 * outside it. Exported as the test seam for the library rules.
 *
 * @param sound - Cue sound name, library-relative path, or absolute
 *   path inside the library.
 * @param libraryDir - Workspace library folder, such as `sound/sfx`.
 * @returns The one matching file and its stem.
 * @throws {CutroomError} CR-E3003 when no file or more than one file
 *   matches, or a path or symlink escapes the library; CR-E4303 when
 *   the library folder cannot be read.
 */
export async function resolveSfxSoundFile(
  sound: string,
  libraryDir: string,
): Promise<ResolveSfxSoundFileResult> {
  const libraryRoot = resolve(libraryDir);
  if (isAbsolute(sound) || sound.includes('/') || sound.includes(sep)) {
    // `resolve` keeps an absolute sound as written, so absolute and
    // relative paths share the one containment check below.
    const candidate = resolve(libraryRoot, sound);
    await assertInsideLibrary(candidate, sound, libraryDir, libraryRoot);
    try {
      await stat(candidate);
    } catch {
      throw sfxFailure(
        'CR-E3003',
        `SFX sound "${sound}" is not in the library folder ${libraryDir}.`,
        'Add the sound file to sound/sfx, or fix the cue sound name.',
        { sound, libraryDir, reason: 'sound-not-found' },
      );
    }
    return { filePath: candidate, stem: basename(candidate, extname(candidate)) };
  }
  const wantedStem = extname(sound) === '' ? sound : basename(sound, extname(sound));
  const matches = (await listLibraryAudioFiles(libraryDir, sound)).filter(
    (filePath) => basename(filePath, extname(filePath)) === wantedStem,
  );
  if (matches.length === 0) {
    throw sfxFailure(
      'CR-E3003',
      `SFX sound "${sound}" is not in the library folder ${libraryDir}.`,
      'Add the sound file to sound/sfx, or fix the cue sound name.',
      { sound, libraryDir, reason: 'sound-not-found' },
    );
  }
  if (matches.length > 1) {
    throw sfxFailure(
      'CR-E3003',
      `SFX sound "${sound}" matches more than one file in the library folder ${libraryDir}: ${matches.join(', ')}.`,
      'Rename one file so each sound stem names exactly one library file.',
      { sound, libraryDir, matches, reason: 'sound-ambiguous' },
    );
  }
  const filePath = matches[0] ?? join(libraryRoot, sound);
  // The walk lists symlinked files too (a symlink entry is not a
  // directory), so the stem match gets the same real-path check.
  await assertInsideLibrary(filePath, sound, libraryDir, libraryRoot);
  return { filePath, stem: wantedStem };
}

/**
 * Finds the loudest sample of a decoded buffer: the earliest index
 * holding the maximum absolute value, so two equal crests of one burst
 * place by the first crest, not the last.
 *
 * @param samples - Decoded mono samples.
 * @returns The peak index and amplitude, or null for an empty buffer.
 */
export function findPeakSample(samples: ArrayLike<number>): FindPeakSampleResult | null {
  let peakIndex = -1;
  let peakAmplitude = 0;
  for (let index = 0; index < samples.length; index += 1) {
    const amplitude = Math.abs(samples[index] ?? 0);
    if (amplitude > peakAmplitude) {
      peakAmplitude = amplitude;
      peakIndex = index;
    }
  }
  return peakIndex < 0 ? null : { index: peakIndex, amplitude: peakAmplitude };
}

/**
 * Splits one placement offset into a delay and a head trim: when the
 * anchor time is past the peak offset the sample starts late by the
 * difference; when the anchor lands before the peak offset the sample
 * head is trimmed so the peak still sits on the anchor and the delay
 * is zero.
 *
 * @param anchorSeconds - Timeline time the peak must land on.
 * @param peakSeconds - Seconds from the sample head to its peak.
 * @returns The delay and head trim that put the peak on the anchor.
 */
export function sfxPlacementForPeak(
  anchorSeconds: number,
  peakSeconds: number,
): { delaySeconds: number; trimStartSeconds: number } {
  const startSeconds = anchorSeconds - peakSeconds;
  if (startSeconds >= 0) {
    return { delaySeconds: startSeconds, trimStartSeconds: 0 };
  }
  return { delaySeconds: 0, trimStartSeconds: -startSeconds };
}

/**
 * Measures one library sample's peak by decoding it to mono float at
 * its own sample rate under the memory cap and reading the loudest
 * sample. The decode goes to a scratch file (never stdout, which the
 * shared runner captures as text) and is refused past
 * {@link SFX_PEAK_DECODE_MAX_BYTES} decoded bytes.
 *
 * @param filePath - Library sample file to measure.
 * @param options - Scratch folder and cancellation signal.
 * @returns The peak time, amplitude, rate and sample count.
 * @throws {CutroomError} CR-E3003 when the sample has no audio stream,
 *   decodes past the size cap, is empty, or is silent; CR-E4303 when
 *   the decoded scratch file cannot be read.
 */
export async function measureSfxPeak(
  filePath: string,
  options: MeasureSfxPeakOptions,
): Promise<MeasureSfxPeakResult> {
  const probe = await probeMedia(filePath, {
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  const sampleRate = probe.audio?.sampleRate;
  if (probe.audio === null || sampleRate === null || sampleRate === undefined || sampleRate < 1) {
    throw sfxFailure(
      'CR-E3002',
      `SFX sample has no usable audio stream to measure a peak in: ${filePath}.`,
      'Check that the sample is a complete audio file, or re-export it and try again.',
      { path: filePath, reason: 'no-audio-stream' },
    );
  }
  await mkdir(options.tmpDir, { recursive: true });
  const rawPath = join(options.tmpDir, `peak-${String(process.pid)}.raw`);
  try {
    await run(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-i',
        filePath,
        '-ac',
        '1',
        '-ar',
        String(sampleRate),
        '-f',
        'f32le',
        rawPath,
      ],
      { memoryMb: SFX_MEMORY_MB, signal: options.signal },
    );
    const decodedBytes = await stat(rawPath);
    if (decodedBytes.size > SFX_PEAK_DECODE_MAX_BYTES) {
      throw sfxFailure(
        'CR-E3003',
        `SFX sample ${filePath} decodes to ${String(decodedBytes.size)} bytes, over the ${String(SFX_PEAK_DECODE_MAX_BYTES)} byte peak-measure cap.`,
        'Trim the sample to the hit itself before cueing it.',
        { path: filePath, reason: 'sample-too-long', bytes: decodedBytes.size },
      );
    }
    let buffer: Buffer;
    try {
      buffer = await readFile(rawPath);
    } catch (error) {
      throw new CutroomError(
        finding('CR-E4303', {
          message: `Could not read the decoded sfx sample: ${filePath}.`,
          hint: 'Check that the scratch folder exists, is writable and has enough free space.',
          data: { path: filePath, reason: 'decode-unreadable' },
        }),
        { cause: error },
      );
    }
    const sampleCount = Math.floor(buffer.length / 4);
    const samples = new Float32Array(sampleCount);
    const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    for (let index = 0; index < sampleCount; index += 1) {
      samples[index] = view.getFloat32(index * 4, true);
    }
    const peak = findPeakSample(samples);
    if (peak === null) {
      throw sfxFailure(
        'CR-E3003',
        `SFX sample ${filePath} decodes to no samples, so it has no peak to place.`,
        'Cue a sample that carries the hit itself.',
        { path: filePath, reason: 'empty-sample' },
      );
    }
    if (peak.amplitude <= 0) {
      throw sfxFailure(
        'CR-E3003',
        `SFX sample ${filePath} is silent, so it has no peak to place.`,
        'Cue a sample that carries the hit itself.',
        { path: filePath, reason: 'silent-sample' },
      );
    }
    return {
      peakSeconds: peak.index / sampleRate,
      peakAmplitude: peak.amplitude,
      sampleRate,
      sampleCount,
    };
  } finally {
    await rm(rawPath, { force: true }).catch(() => undefined);
  }
}

/**
 * Formats one placement gain for the ffmpeg `volume` filter. This
 * package writes the text locally because `@cutroom/media` has no
 * volume builder yet; the value is validated here so filter text can
 * never carry raw user input.
 *
 * @param gainDb - Gain in decibels.
 * @returns Filter text such as `-18`.
 * @throws {CutroomError} CR-E3003 when the gain is not finite or is
 *   outside the sane -96 to +96 dB band.
 */
function formatGainDb(gainDb: number): string {
  if (!Number.isFinite(gainDb) || gainDb < -96 || gainDb > 96) {
    throw sfxFailure(
      'CR-E3003',
      `SFX gain must be a finite number between -96 and 96 dB; got ${String(gainDb)}.`,
      'Pass a gain in decibels such as -18.',
      { gainDb, reason: 'gain-out-of-range' },
    );
  }
  return String(Number(gainDb.toFixed(DURATION_DECIMALS)));
}

/**
 * Validates one placement before its filter text is built.
 *
 * @param placement - Placement to check.
 * @param index - Placement position, for error messages.
 * @throws {CutroomError} CR-E3003 for a non-finite or negative delay or
 *   trim, or an out-of-range gain (via {@link formatGainDb}).
 */
function requireValidPlacement(placement: SfxPlacement, index: number): void {
  if (!Number.isFinite(placement.delaySeconds) || placement.delaySeconds < 0) {
    throw sfxFailure(
      'CR-E3003',
      `SFX placement ${String(index)} delay must be a finite number of seconds at or above 0; got ${String(placement.delaySeconds)}.`,
      'Place the peak with sfxPlacementForPeak so delay and trim are never negative.',
      { placement: index, reason: 'delay-invalid' },
    );
  }
  if (!Number.isFinite(placement.trimStartSeconds) || placement.trimStartSeconds < 0) {
    throw sfxFailure(
      'CR-E3003',
      `SFX placement ${String(index)} trim must be a finite number of seconds at or above 0; got ${String(placement.trimStartSeconds)}.`,
      'Place the peak with sfxPlacementForPeak so delay and trim are never negative.',
      { placement: index, reason: 'trim-invalid' },
    );
  }
  formatGainDb(placement.gainDb);
}

/**
 * Builds ffmpeg arguments for one sfx mix, without the `ffmpeg`
 * executable. Pure: the same options always give the same arguments.
 * The soundtrack is reset to the timeline head and normalised to the
 * probed rate and layout; each placement is head-trimmed when needed,
 * resampled to the same shape, gained in decibels and delayed so its
 * peak lands on its anchor. `adelay` takes whole milliseconds, so the
 * delay rounds to the nearest millisecond (error at most 0.5 ms, inside
 * the 1 ms placement bound). The mix keeps the first input's duration
 * with normalisation off, so gains stay exact; the picture is copied
 * with an exact frame count and matching `-t`, and all source metadata
 * is stripped.
 *
 * @param options - Inputs, output, placements and probed stream shape.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutroomError} CR-E3101 for a zero frame count; CR-E3003 for
 *   an invalid placement, sample rate or channel count.
 */
export function buildSfxArgs(options: BuildSfxArgsOptions): string[] {
  if (options.frameCount < 1) {
    throw sfxFailure(
      'CR-E3101',
      `SFX mix needs at least one frame, got ${String(options.frameCount)}.`,
      'Probe the input again so the sfx frame count is the input frame count.',
      { expectedFrameCount: options.frameCount },
    );
  }
  if (!Number.isInteger(options.sampleRate) || options.sampleRate < 1) {
    throw sfxFailure(
      'CR-E3003',
      `SFX mix sample rate must be a positive whole number; got ${String(options.sampleRate)}.`,
      'Probe the soundtrack again for its sample rate.',
      { sampleRate: options.sampleRate, reason: 'sample-rate-invalid' },
    );
  }
  if (options.channels !== 1 && options.channels !== 2) {
    throw sfxFailure(
      'CR-E3003',
      `SFX mix supports mono or stereo soundtracks; got ${String(options.channels)} channels.`,
      'Re-export the soundtrack as mono or stereo before adding sound effects.',
      { channels: options.channels, reason: 'channels-unsupported' },
    );
  }
  options.placements.forEach((placement, index) => {
    requireValidPlacement(placement, index);
  });

  const layout = options.channels === 1 ? 'mono' : 'stereo';
  const shapeChain = `${aresample(options.sampleRate)},${aformat({ channelLayouts: [layout] })}`;
  // The soundtrack branch reads the wired voice file (input 1) when
  // present, else the video's own audio (input 0); placement inputs
  // follow whichever soundtrack input came first.
  const soundtrackIndex = options.voicePath === undefined ? 0 : 1;
  const parts: string[] = [
    `[${String(soundtrackIndex)}:a]${asetpts('PTS-STARTPTS')},${shapeChain}[voice]`,
  ];
  options.placements.forEach((placement, placementIndex) => {
    const inputIndex = placementIndex + soundtrackIndex + 1;
    const chain: string[] = [];
    if (placement.trimStartSeconds > 0) {
      chain.push(atrim({ startSeconds: placement.trimStartSeconds }));
    }
    chain.push(asetpts('PTS-STARTPTS'), shapeChain);
    chain.push(`volume=${formatGainDb(placement.gainDb)}dB`);
    // adelay rounds to whole milliseconds per channel; the nearest
    // millisecond keeps the placed peak within half a millisecond.
    const delayMs = Math.round(placement.delaySeconds * 1000);
    const delays = Array.from({ length: options.channels }, () => String(delayMs)).join('|');
    chain.push(`adelay=${delays}`);
    parts.push(`[${String(inputIndex)}:a]${chain.join(',')}[sfx${String(placementIndex)}]`);
  });
  const mixLabels = [
    '[voice]',
    ...options.placements.map((unused, index) => `[sfx${String(index)}]`),
  ];
  parts.push(
    `${mixLabels.join('')}${amix({
      inputs: mixLabels.length,
      duration: 'first',
      normalize: false,
    })}[aout]`,
  );
  const graph = parts.join(';');

  const args: string[] = ['-hide_banner', '-loglevel', 'error', '-y', '-i', options.videoPath];
  if (options.voicePath !== undefined) {
    args.push('-i', options.voicePath);
  }
  for (const placement of options.placements) {
    args.push('-i', placement.filePath);
  }
  args.push('-filter_complex', graph);
  if (options.hasVideo) {
    args.push('-map', '0:v:0', '-c:v', 'copy');
  }
  args.push(
    '-map',
    '[aout]',
    '-c:a',
    'pcm_f32le',
    '-map_metadata',
    '-1',
    '-map_metadata:s:a',
    '-1',
  );
  if (options.hasVideo) {
    args.push(
      '-map_metadata:s:v',
      '-1',
      '-map_chapters',
      '-1',
      '-frames:v',
      String(options.frameCount),
      '-t',
      frameToSeconds(toFrame(options.frameCount), options.frameRate).toFixed(DURATION_DECIMALS),
    );
  }
  args.push(options.outputPath);
  return args;
}

/**
 * Options for {@link assertSfxOutput}.
 */
export interface AssertSfxOutputOptions {
  /** Output path named in a failure (the temp path the node wrote). */
  outputPath: string;
  /** Source file the effects were mixed onto, named in a failure. */
  sourcePath: string;
  /** Exact frame count the output must contain (the input count). */
  expectedFrameCount: number;
  /** Probe result of the finished sfx file. */
  outputProbe: MediaProbe;
}

/**
 * Asserts a finished sfx mix holds the input frame count (when it has
 * video) and a PCM audio stream, throwing CR-E3101 on any mismatch.
 * Exported as the test seam for the post-encode guard `execute` runs
 * before the output is renamed into place: a normal encode cannot
 * disagree, so tests drive this guard directly.
 *
 * @param options - Output, source, expectation and the probed output.
 * @throws {CutroomError} CR-E3101 when frames or audio disagree.
 */
export function assertSfxOutput(options: AssertSfxOutputOptions): void {
  if (options.outputProbe.video !== null) {
    const actualFrames = Number(options.outputProbe.durationFrames);
    if (actualFrames !== options.expectedFrameCount) {
      throw sfxFailure(
        'CR-E3101',
        `SFX frame count mismatch for ${options.outputPath}: expected ${String(options.expectedFrameCount)} frames, got ${String(actualFrames)}.`,
        'Re-run the sfx mix so it is encoded again with the exact input frame count.',
        {
          outputPath: options.outputPath,
          sourcePath: options.sourcePath,
          expectedFrameCount: options.expectedFrameCount,
          actualFrameCount: actualFrames,
        },
      );
    }
  }
  const audioCodec = options.outputProbe.audio?.codecName ?? null;
  if (!audioCodec?.startsWith('pcm_')) {
    throw sfxFailure(
      'CR-E3101',
      `SFX output for ${options.outputPath} has no PCM audio stream (got ${audioCodec ?? 'none'}).`,
      'Re-run the sfx mix so the mixed audio is written as PCM again.',
      {
        outputPath: options.outputPath,
        sourcePath: options.sourcePath,
        actualAudioCodec: audioCodec,
      },
    );
  }
}

/**
 * Reads the credits file covering one resolved library sound. An
 * explicit `creditsPath` wins for every sound (resolved against the
 * library folder when relative, never the process working directory);
 * otherwise the nearest `credits.txt` or `CREDITS.txt` wins, searched
 * from the sound's own folder up to the library folder, because the
 * Studio banks keep their credits beside their sounds (per-folder
 * forge and playbook credits, the rec bank's folder crediting its
 * `pop/` path tokens). Only the nearest file counts: a nearer bank
 * file that omits the sound refuses, even when a farther file credits
 * it. A sound resolved outside the library is covered only by a
 * credits file in its own folder.
 *
 * @param params - Parsed sfx params carrying the library and credits path.
 * @param filePath - Resolved library sound file.
 * @returns The credits file text covering the sound.
 * @throws {CutroomError} CR-E3003 when no credits file covers the
 *   sound; CR-E4303 when the named credits file cannot be read.
 */
async function readCreditsForSound(params: SfxParams, filePath: string): Promise<string> {
  const libraryRoot = resolve(params.libraryDir);
  if (params.creditsPath !== undefined) {
    const creditsPath = isAbsolute(params.creditsPath)
      ? params.creditsPath
      : resolve(libraryRoot, params.creditsPath);
    try {
      return await readFile(creditsPath, 'utf8');
    } catch (error) {
      throw new CutroomError(
        finding('CR-E4303', {
          message: `Could not read the sfx credits file: ${creditsPath}.`,
          hint: 'Check that the credits file exists and is readable, then run again.',
          data: { creditsPath, reason: 'credits-unreadable' },
        }),
        { cause: error },
      );
    }
  }
  const soundFolder = dirname(resolve(filePath));
  const insideLibrary =
    soundFolder === libraryRoot || soundFolder.startsWith(`${libraryRoot}${sep}`);
  const folders: string[] = [];
  let folder = soundFolder;
  for (;;) {
    folders.push(folder);
    if (!insideLibrary || folder === libraryRoot) {
      break;
    }
    folder = dirname(folder);
  }
  for (const candidateFolder of folders) {
    for (const fileName of ['credits.txt', 'CREDITS.txt']) {
      try {
        return await readFile(join(candidateFolder, fileName), 'utf8');
      } catch {
        // Absence at this folder or spelling only means trying the
        // next one up; a file that exists but cannot be read still
        // refuses below when no covering file yields text.
      }
    }
  }
  throw sfxFailure(
    'CR-E3003',
    `No credits file covers the sfx sound ${filePath} in the library folder ${params.libraryDir}.`,
    'Add a credits.txt beside the sound (or in the library folder) listing it with its source and licence.',
    { path: filePath, libraryDir: params.libraryDir, reason: 'credits-missing' },
  );
}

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
        if (error instanceof CutroomError) {
          throw error;
        }
        throw new CutroomError(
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
        throw new CutroomError(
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
