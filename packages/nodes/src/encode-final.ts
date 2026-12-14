import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { CutroomError, finding, frameToSeconds } from '@cutroom/core';
import type { Asset, Frame, NodeContext, NodeKind, Rate } from '@cutroom/core';
import { encodeMedia, probeMedia, run, subtitles as subtitlesFilter } from '@cutroom/media';
import type { MediaProbe } from '@cutroom/media';
import { renderChunked } from '@cutroom/render';
import type { ChunkToolVersions } from '@cutroom/render';
import { z } from 'zod';

import {
  DURATION_DECIMALS,
  displayedSize,
  hashFileSha256,
  tempSiblingPath,
} from './internal/media-helpers.js';

/**
 * The `encode-final` node kind (task P3.08): the story delivery encode
 * that closes the pipeline. The picture and audio are encoded with the
 * media package's `delivery` preset (libx264 CRF 18, high profile,
 * BT.709 tags, `+faststart`, AAC 320 kbit/s at 48 kHz stereo), which is
 * the story profile the export QA gate measures, and the result is
 * verified frame-exact before anything is renamed into place.
 *
 * Captions follow the preset engine. With `libass`, the ASS script the
 * captions step produced is burnt into the picture first (`subtitles`
 * filter with `fontsdir`, the P3.05 form) at intermediate quality, and
 * the delivery encode then runs on the captioned file, so the burnt
 * text survives at delivery quality while the audio is encoded once.
 * With `hyperframes`, the caption block was already composited by the
 * render steps upstream and this node only encodes. With `none`, it
 * encodes the plain picture. The ASS script is a graph input asset
 * (`captionsAss`), not a path param (task P3.08 review, finding 7):
 * the executor hashes every declared input into the cache key, so
 * editing the script at the same path invalidates a stale captioned
 * encode instead of reusing it. Core requires every declared input
 * wired, so non-libass runs wire a dummy captions asset this node
 * never reads, the same contract punch declares for its head track.
 * The fonts directory stays a param: fonts ship with the Cutroom
 * install under `assets/fonts`, pinned by `setup.sh`. Their content
 * hashes join every cache key through `paramFilePaths` (finding 9),
 * so replacing a bundled font invalidates a stale captioned encode
 * instead of reusing it, and `execute` verifies the ASS script's
 * required font family actually exists in the directory before
 * burning.
 *
 * Chunked mode (task P8.13, F-97; params `chunked`): instead of the
 * media whole-file delivery encode, `execute` routes the finished
 * picture through the render package's `renderChunked` engine, which
 * encodes cached closed-GOP chunks of about 2 s and splices them by
 * stream copy with the audio encoded once. Chunk keys hash this
 * node's per-frame decoded-picture hashes ({@link videoFrameHashes})
 * inside each chunk range, so a rerun whose unchanged ranges decode
 * pixel-identically reuses those chunks and rebuilds only the ranges
 * a fix touched; the node's log line reports both counts. Reuse is
 * safe by construction (an identical decoded frame hashes
 * identically), never by file identity. One honest limit: the libass
 * burn re-encodes the whole intermediate, so after a libass caption
 * fix every decoded frame differs from the previous burn and chunked
 * mode rebuilds all chunks (correct output, no speedup) until the
 * burn writes a pixel-preserving intermediate. Chunked mode needs
 * the input's audio stream to mux and refuses silent inputs.
 *
 * Runs past 50 lines in `execute` on purpose: the node-kind interface
 * is that one method, which must probe, optionally burn captions,
 * encode, verify and stamp its asset in one dispatch (the same shape
 * as the other node kinds in this package).
 */

/**
 * Memory cap for one final encode run, in megabytes: one 4K decode
 * (constitution C9, held via `decoders4k: 1`) plus the delivery encode
 * must fit inside it.
 */
export const ENCODE_FINAL_MEMORY_MB = 2048;

/**
 * Version of this node kind; bumped when its output can change, and
 * part of every cache key and of each produced asset's provenance.
 */
const ENCODE_FINAL_NODE_VERSION = '4' as const;

/**
 * x264 CRF of the caption burn-in intermediate: the delivery encode
 * re-encodes this file at CRF 18, so the burn step stays near-lossless
 * at the level the punch and overlay intermediates use.
 */
const CAPTION_BURN_VIDEO_CRF = 12;

/** A rational frame rate at a params boundary, as the compiler emits it. */
const RateSchema = z.strictObject({
  num: z.number().int().positive(),
  den: z.number().int().positive(),
});

/**
 * Params of the `encode-final` node kind. `profile` names one of the
 * delivery profiles this node implements (task P3.08 review, finding
 * 6; `youtube` added by task P14.01 for the base YouTube preset):
 * every base profile currently shares the media `delivery` encode,
 * so any other value is refused at parse time instead of silently
 * encoding the delivery preset anyway. `width` and `height` are the
 * story profile size the compiler emits from the preset format; they
 * travel as a pair, and when both are given the input picture must
 * already match them (framing belongs to punch, not to the final
 * encode). `captionsEngine` names the preset caption engine; `libass`
 * additionally requires `fontsDir` here and the ASS script as the
 * `captionsAss` graph input (finding 7). The optional chunked fields
 * (task P8.13) turn on the render package's chunked encode: `chunked`
 * with its persistent `chunkCacheDir`, and the profile quality knobs
 * `chunkCrf` (default 18, the delivery CRF) and `chunkPreset`
 * (default `medium`, the delivery encode's x264 preset).
 */
export const EncodeFinalParamsSchema = z
  .strictObject({
    profile: z.enum(['story', 'reel', 'youtube']).default('story'),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    rate: RateSchema.optional(),
    captionsEngine: z.enum(['libass', 'hyperframes', 'none']).default('none'),
    fontsDir: z.string().min(1).optional(),
    chunked: z.boolean().optional(),
    chunkCacheDir: z.string().min(1).optional(),
    chunkCrf: z.number().int().min(0).max(51).optional(),
    chunkPreset: z.string().min(1).optional(),
  })
  .refine((params) => (params.width === undefined) === (params.height === undefined), {
    error:
      'Final encode profile size needs both width and height, or neither; pass both together or omit both.',
    path: ['width'],
  })
  .refine((params) => params.captionsEngine !== 'libass' || params.fontsDir !== undefined, {
    error:
      'libass caption burn-in needs fontsDir; pass the fonts directory holding the caption fonts (assets/fonts).',
    path: ['fontsDir'],
  })
  .refine((params) => params.chunked !== true || params.chunkCacheDir !== undefined, {
    error:
      'Chunked final encode needs chunkCacheDir; pass the workspace cache directory that holds the reusable render chunks.',
    path: ['chunkCacheDir'],
  });

/**
 * Parsed params of the `encode-final` node kind.
 */
export type EncodeFinalParams = z.infer<typeof EncodeFinalParamsSchema>;

/**
 * Options for {@link buildCaptionBurnArgs}.
 */
export interface BuildCaptionBurnArgsOptions {
  /** Source media file to burn captions into (probed before spawning). */
  inputPath: string;
  /** Output file path (the temp path when called from the node). */
  outputPath: string;
  /** ASS script path: the `captionsAss` input asset path in `execute`. */
  assPath: string;
  /** Parsed encode-final params carrying the fonts dir. */
  params: EncodeFinalParams;
  /** Exact number of frames the output must contain (the input count). */
  frameCount: Frame;
  /** Timeline frame rate; sets the matching `-t` value. */
  frameRate: Rate;
  /** True when the input carries an audio stream to copy through. */
  hasAudio: boolean;
}

/**
 * Builds a registered error for one encode-final failure.
 *
 * @param code - Registered finding code, such as `CR-E3003`.
 * @param message - One sentence naming what went wrong.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable details attached to the finding.
 * @returns The error to throw.
 */
function encodeFinalFailure(
  code: string,
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutroomError {
  return new CutroomError(finding(code, { message, hint, data }));
}

/**
 * Builds ffmpeg arguments for the libass caption burn-in intermediate,
 * without the `ffmpeg` executable. Pure: the same options always give
 * the same arguments. The ASS script is burnt with the `subtitles`
 * filter and its `fontsdir`, the picture is encoded near-losslessly,
 * the source audio is copied untouched for the delivery encode, and
 * both `-frames:v N` and the matching `-t` bound the output exactly.
 *
 * @param options - Input, output, params and probed streams.
 * @returns ffmpeg arguments in spawn order.
 * @throws {CutroomError} CR-E3003 when the ASS path or fonts directory
 *   is missing or empty, or the frame rate is invalid (from the filter
 *   builder); CR-E3101 for a zero frame count.
 */
export function buildCaptionBurnArgs(options: BuildCaptionBurnArgsOptions): string[] {
  const { params } = options;
  // The cross-field rule is re-checked here because the builder is
  // also called directly by tests and future compiler code, bypassing
  // the zod boundary that `execute` normally parses through.
  if (options.assPath === '') {
    throw encodeFinalFailure(
      'CR-E3003',
      'Caption burn-in needs the ASS script path, but none was given.',
      'Wire the libass script the captions step produced to the captionsAss input.',
      { field: 'assPath', captionsEngine: params.captionsEngine },
    );
  }
  if (params.fontsDir === undefined || params.fontsDir === '') {
    throw encodeFinalFailure(
      'CR-E3003',
      'Caption burn-in needs the fonts directory, but none was given.',
      'Pass fontsDir naming the folder holding the caption fonts (assets/fonts).',
      { field: 'fontsDir', captionsEngine: params.captionsEngine },
    );
  }
  if (options.frameCount < 1) {
    throw encodeFinalFailure(
      'CR-E3101',
      `Caption burn-in needs at least one frame, got ${String(options.frameCount)}.`,
      'Probe the input again so the burn-in frame count is the input frame count.',
      { expectedFrameCount: Number(options.frameCount) },
    );
  }
  const burnFilter = subtitlesFilter({ filename: options.assPath, fontsDir: params.fontsDir });
  const durationSeconds = frameToSeconds(options.frameCount, options.frameRate);
  const args: string[] = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    options.inputPath,
    '-vf',
    burnFilter,
    '-map',
    '0:v:0',
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-crf',
    String(CAPTION_BURN_VIDEO_CRF),
    '-preset',
    'veryfast',
  ];
  if (options.hasAudio) {
    args.push('-map', '0:a:0', '-c:a', 'copy');
  } else {
    args.push('-an');
  }
  args.push('-map_metadata', '-1', '-map_metadata:s:v', '-1');
  if (options.hasAudio) {
    args.push('-map_metadata:s:a', '-1');
  }
  args.push(
    '-map_chapters',
    '-1',
    '-frames:v',
    String(options.frameCount),
    '-t',
    durationSeconds.toFixed(DURATION_DECIMALS),
    options.outputPath,
  );
  return args;
}

/**
 * Options for {@link assertEncodeFinalOutput}.
 */
export interface AssertEncodeFinalOutputOptions {
  /** Output path named in a failure (the temp path the node wrote). */
  outputPath: string;
  /** Source file that was encoded, named in a failure. */
  sourcePath: string;
  /** Exact frame count the output must contain (the input count). */
  expectedFrameCount: number;
  /** Story profile width the output must have, when the params give one. */
  expectedWidth?: number | undefined;
  /** Story profile height the output must have, when the params give one. */
  expectedHeight?: number | undefined;
  /** True when the input carried audio the delivery encode must keep as AAC. */
  hasAudio: boolean;
  /** Probe result of the finished encode-final file. */
  outputProbe: MediaProbe;
}

/**
 * Asserts a finished encode-final output holds the exact frame count,
 * is H.264 at the profile size (when one was given) and carries AAC
 * audio (when the input had audio), throwing CR-E3101 on any mismatch.
 * Exported as the test seam for the post-encode guard `execute` runs
 * before the output is renamed into place: a normal encode cannot
 * disagree, so tests drive this guard directly.
 *
 * @param options - Output, source, expectations and the probed output.
 * @throws {CutroomError} CR-E3101 when frames, codec, size or audio disagree.
 */
export function assertEncodeFinalOutput(options: AssertEncodeFinalOutputOptions): void {
  const actualFrames = Number(options.outputProbe.durationFrames);
  if (actualFrames !== options.expectedFrameCount) {
    throw encodeFinalFailure(
      'CR-E3101',
      `Final encode frame count mismatch for ${options.outputPath}: expected ${String(options.expectedFrameCount)} frames, got ${String(actualFrames)}.`,
      'Re-run the final encode so it is encoded again with the exact input frame count.',
      {
        outputPath: options.outputPath,
        sourcePath: options.sourcePath,
        expectedFrameCount: options.expectedFrameCount,
        actualFrameCount: actualFrames,
      },
    );
  }
  const widthMatches =
    options.expectedWidth === undefined || options.outputProbe.width === options.expectedWidth;
  const heightMatches =
    options.expectedHeight === undefined || options.outputProbe.height === options.expectedHeight;
  if (options.outputProbe.video?.codecName !== 'h264' || !widthMatches || !heightMatches) {
    throw encodeFinalFailure(
      'CR-E3101',
      `Final encode size or codec mismatch for ${options.outputPath}: expected h264 at ${String(options.expectedWidth)}x${String(options.expectedHeight)}, got ${String(options.outputProbe.video?.codecName)} at ${String(options.outputProbe.width)}x${String(options.outputProbe.height)}.`,
      'Re-run the final encode so it is encoded again at the story profile size.',
      {
        outputPath: options.outputPath,
        sourcePath: options.sourcePath,
        expectedWidth: options.expectedWidth ?? null,
        expectedHeight: options.expectedHeight ?? null,
        actualWidth: options.outputProbe.width,
        actualHeight: options.outputProbe.height,
        actualCodec: options.outputProbe.video?.codecName ?? null,
      },
    );
  }
  if (options.hasAudio && options.outputProbe.audio?.codecName !== 'aac') {
    throw encodeFinalFailure(
      'CR-E3101',
      `Final encode audio mismatch for ${options.outputPath}: expected AAC audio, got ${String(options.outputProbe.audio?.codecName)}.`,
      'Re-run the final encode so the delivery audio is encoded as AAC again.',
      {
        outputPath: options.outputPath,
        sourcePath: options.sourcePath,
        actualAudioCodec: options.outputProbe.audio?.codecName ?? null,
      },
    );
  }
}

/** Font file extensions libass can resolve from the fonts directory. */
const FONT_FILE_PATTERN = /\.(ttf|otf|ttc|woff2?)$/i;

/**
 * Lists the font files of a fonts directory in sorted order, or an
 * empty list when the folder cannot be read: the files libass can
 * resolve from it, hashed into the cache key by the executor.
 *
 * @param fontsDir - Folder the burn resolves caption fonts from.
 * @returns Sorted absolute font file paths.
 */
function fontFilesInDir(fontsDir: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(fontsDir);
  } catch {
    return [];
  }
  return entries
    .filter((entry) => FONT_FILE_PATTERN.test(entry))
    .sort()
    .map((entry) => join(fontsDir, entry));
}

/**
 * Lists the font files a libass burn resolves from `fontsDir` for
 * the cache key (finding 9): every font file in the directory, in
 * sorted order, so changing any bundled font content invalidates a
 * stale captioned encode (C3). Pure over the params shape apart
 * from the directory listing; non-libass params list nothing.
 *
 * @param params - Unparsed node params, as the executor holds them.
 * @returns Font file paths to hash, sorted.
 */
export function encodeFinalParamFilePaths(params: unknown): string[] {
  if (typeof params !== 'object' || params === null) {
    return [];
  }
  const record = params as { captionsEngine?: unknown; fontsDir?: unknown };
  if (record.captionsEngine !== 'libass') {
    return [];
  }
  if (typeof record.fontsDir !== 'string' || record.fontsDir === '') {
    return [];
  }
  return fontFilesInDir(record.fontsDir);
}

/**
 * Reads the font families an ASS script requires: the `Fontname` of
 * every Style row (at the column the section's `Format:` line
 * declares) plus any `\fn` override in dialogue text, deduplicated
 * in first-use order. Pure text handling; the script is the
 * captions step's own output, so a malformed script simply yields
 * fewer families and the burn's own parse reports the rest.
 *
 * @param assText - Whole ASS script text.
 * @returns Required font family names in first-use order.
 */
export function assFontFamilies(assText: string): string[] {
  const families: string[] = [];
  const addFamily = (family: string): void => {
    const trimmed = family.trim();
    if (
      trimmed !== '' &&
      !families.some((existing) => existing.toLowerCase() === trimmed.toLowerCase())
    ) {
      families.push(trimmed);
    }
  };
  let fontnameIndex = -1;
  for (const line of assText.split(/\r?\n/)) {
    const trimmedLine = line.trim();
    if (/^format:/i.test(trimmedLine)) {
      const fields = trimmedLine
        .slice(trimmedLine.indexOf(':') + 1)
        .split(',')
        .map((field) => field.trim().toLowerCase());
      const fieldIndex = fields.indexOf('fontname');
      if (fieldIndex >= 0) {
        fontnameIndex = fieldIndex;
      }
    } else if (/^style:/i.test(trimmedLine) && fontnameIndex >= 0) {
      const values = trimmedLine.slice(trimmedLine.indexOf(':') + 1).split(',');
      const fontname = values[fontnameIndex];
      if (fontname !== undefined) {
        addFamily(fontname);
      }
    }
    for (const match of trimmedLine.matchAll(/\\fn([^\\}]+)/g)) {
      addFamily(match[1] ?? '');
    }
  }
  return families;
}

/**
 * Reads the family names (name IDs 1 and 16) from one sfnt font's
 * `name` table: the families libass/fontconfig resolve the face by.
 * Handles TTF/OTF and the first face of a TTC; anything else (or a
 * truncated table) yields no families, and the caller falls back to
 * the file name.
 *
 * @param fontBytes - Whole font file bytes.
 * @returns Family names found in the name table.
 */
function familiesFromNameTable(fontBytes: Uint8Array): string[] {
  const bytes = Buffer.from(fontBytes.buffer, fontBytes.byteOffset, fontBytes.byteLength);
  if (bytes.length < 12) {
    return [];
  }
  let offset = 0;
  if (bytes.toString('latin1', 0, 4) === 'ttcf') {
    if (bytes.length < 16) {
      return [];
    }
    offset = bytes.readUInt32BE(12);
  }
  if (offset + 12 > bytes.length) {
    return [];
  }
  const version = bytes.readUInt32BE(offset);
  const knownVersions = [0x0001_0000, 0x4f54_544f, 0x7472_7565, 0x7479_7031];
  if (!knownVersions.includes(version)) {
    return [];
  }
  const numTables = bytes.readUInt16BE(offset + 4);
  let nameTableOffset = -1;
  for (let tableIndex = 0; tableIndex < numTables; tableIndex += 1) {
    const recordOffset = offset + 12 + tableIndex * 16;
    if (recordOffset + 16 > bytes.length) {
      return [];
    }
    if (bytes.toString('latin1', recordOffset, recordOffset + 4) === 'name') {
      nameTableOffset = bytes.readUInt32BE(recordOffset + 8);
      break;
    }
  }
  if (nameTableOffset < 0 || nameTableOffset + 6 > bytes.length) {
    return [];
  }
  const recordCount = bytes.readUInt16BE(nameTableOffset + 2);
  const stringStorageOffset = nameTableOffset + bytes.readUInt16BE(nameTableOffset + 4);
  const families: string[] = [];
  for (let recordIndex = 0; recordIndex < recordCount; recordIndex += 1) {
    const recordOffset = nameTableOffset + 6 + recordIndex * 12;
    if (recordOffset + 12 > bytes.length) {
      break;
    }
    const platformId = bytes.readUInt16BE(recordOffset);
    const nameId = bytes.readUInt16BE(recordOffset + 6);
    if (nameId !== 1 && nameId !== 16) {
      continue;
    }
    const length = bytes.readUInt16BE(recordOffset + 8);
    const start = stringStorageOffset + bytes.readUInt16BE(recordOffset + 10);
    const end = start + length;
    if (end > bytes.length) {
      continue;
    }
    let decoded: string;
    if (platformId === 3) {
      // Windows strings are UTF-16BE; swap a copy to LE to decode.
      decoded =
        length % 2 === 0
          ? Buffer.from(bytes.subarray(start, end)).swap16().toString('utf16le')
          : '';
    } else if (platformId === 1) {
      decoded = bytes.toString('latin1', start, end);
    } else {
      continue;
    }
    const family = decoded.trim();
    if (family !== '' && !families.includes(family)) {
      families.push(family);
    }
  }
  return families;
}

/**
 * The family names one font file provides evidence for: its `name`
 * table families when parseable, else the family stem of the shipped
 * file name (`Vazirmatn-ExtraBold.ttf` provides `Vazirmatn`).
 *
 * @param fontBytes - Whole font file bytes (may be empty/unparseable).
 * @param fileName - Font file name the bytes came from.
 * @returns Family names the file can satisfy.
 */
export function fontFileFamilies(fontBytes: Uint8Array, fileName: string): string[] {
  const fromTable = familiesFromNameTable(fontBytes);
  if (fromTable.length > 0) {
    return fromTable;
  }
  const stem = basename(fileName).replace(/\.[^.]*$/, '');
  const dashIndex = stem.indexOf('-');
  const family = (dashIndex > 0 ? stem.slice(0, dashIndex) : stem).trim();
  return family === '' ? [] : [family];
}

/**
 * Normalizes a font family for matching: case, spacing and weight
 * suffixes never change the family a burn resolves (`Vazirmatn Bold`
 * and `Vazirmatn` are one family at two weights).
 *
 * @param family - Family name from an ASS style or a font file.
 * @returns The normalized family key.
 */
function normalizeFontFamily(family: string): string {
  const squashed = family.toLowerCase().replace(/[^a-z0-9]/g, '');
  const styleSuffixes = [
    'extrabold',
    'semibold',
    'bold',
    'italic',
    'oblique',
    'medium',
    'regular',
    'light',
    'black',
    'book',
  ];
  for (const suffix of styleSuffixes) {
    if (squashed.length > suffix.length + 2 && squashed.endsWith(suffix)) {
      return squashed.slice(0, -suffix.length);
    }
  }
  return squashed;
}

/**
 * Verifies that every font family the ASS script requires exists in
 * the fonts directory (finding 9), returning the resolved font file
 * paths (one per satisfied requirement pass). A missing or empty
 * folder, an unreadable script, or a missing family refuses instead
 * of burning with a substituted system font (C3 determinism, C8
 * Persian glyph coverage). A script declaring no families keeps the
 * older any-font rule.
 *
 * @param assPath - ASS script path from the captionsAss input.
 * @param fontsDir - Folder the burn resolves caption fonts from.
 * @returns Resolved font file paths satisfying the script.
 * @throws {CutroomError} CR-E3003 for an empty folder or a missing
 *   family; CR-E4303 when the script cannot be read.
 */
async function resolveAssFontFiles(assPath: string, fontsDir: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(fontsDir);
  } catch {
    entries = [];
  }
  const fontEntries = entries.filter((entry) => FONT_FILE_PATTERN.test(entry)).sort();
  if (fontEntries.length === 0) {
    throw encodeFinalFailure(
      'CR-E3003',
      `Caption burn-in fonts directory holds no font files: ${fontsDir}.`,
      'Run bash setup.sh in the Cutroom checkout to fetch the pinned caption fonts into assets/fonts, or pass a fontsDir holding font files.',
      { field: 'fontsDir', fontsDir, reason: 'fonts-dir-empty' },
    );
  }
  let assText: string;
  try {
    assText = await readFile(assPath, 'utf8');
  } catch (error) {
    throw new CutroomError(
      finding('CR-E4303', {
        message: `Could not read the ASS caption script: ${assPath}.`,
        hint: 'Check that the captionsAss asset exists and is readable, then run again.',
        location: { file: assPath },
        data: { path: assPath, reason: 'ass-unreadable' },
      }),
      { cause: error },
    );
  }
  const requiredFamilies = assFontFamilies(assText);
  const resolvedPaths = fontEntries.map((entry) => join(fontsDir, entry));
  if (requiredFamilies.length === 0) {
    return resolvedPaths;
  }
  const familiesByPath = new Map<string, string[]>();
  const available = new Set<string>();
  for (const entry of fontEntries) {
    const fontPath = join(fontsDir, entry);
    const fontBytes = await readFile(fontPath).catch(() => new Uint8Array(0));
    const families = fontFileFamilies(fontBytes, entry);
    familiesByPath.set(fontPath, families);
    for (const family of families) {
      available.add(normalizeFontFamily(family));
    }
  }
  const missingFamilies = requiredFamilies.filter(
    (family) => !available.has(normalizeFontFamily(family)),
  );
  if (missingFamilies.length > 0) {
    throw encodeFinalFailure(
      'CR-E3003',
      `Caption burn-in fonts directory ${fontsDir} has no font for required family ${missingFamilies.join(', ')} (required: ${requiredFamilies.join(', ')}).`,
      'Run bash setup.sh in the Cutroom checkout to fetch the pinned caption fonts into assets/fonts, or pass a fontsDir holding the ASS script font family.',
      {
        field: 'fontsDir',
        fontsDir,
        requiredFamilies,
        missingFamilies,
        reason: 'font-family-missing',
      },
    );
  }
  const requiredKeys = new Set(requiredFamilies.map(normalizeFontFamily));
  return resolvedPaths.filter((fontPath) =>
    (familiesByPath.get(fontPath) ?? []).some((family) =>
      requiredKeys.has(normalizeFontFamily(family)),
    ),
  );
}

/** Options for {@link videoFrameHashes}. */
export interface VideoFrameHashesOptions {
  /** Memory cap in megabytes for the hashing ffmpeg child. */
  memoryMb: number;
  /** Cancels the hashing ffmpeg run. */
  signal?: AbortSignal | undefined;
}

/**
 * Hashes every decoded video frame of one file, in presentation
 * order, with ffmpeg's `framemd5` muxer (one small checksum line per
 * frame on stdout, so a reel hashes without holding raw frames in
 * memory). Each MD5 line becomes the frame's SHA-256 content hash
 * (`video-frame:<index>:<md5>`), the per-layer frame hashes the
 * chunked encode keys its chunks by (task P8.13, F-97): two frames
 * with identical decoded pixels always hash alike, and any pixel
 * change moves exactly that frame's hash. The pass costs one decode
 * of the input; in exchange a fix rerun re-encodes only the chunks
 * whose ranges changed instead of the whole timeline.
 *
 * @param inputPath - Video file to hash, frame by frame.
 * @param expectedFrameCount - Exact frames the file must hold.
 * @param options - Memory cap and cancellation signal.
 * @returns One lowercase hex SHA-256 per frame, in order.
 * @throws {CutroomError} CR-E3101 when the hashed frame count (or a
 *   truncated metre) disagrees with `expectedFrameCount`; the media
 *   runner's codes (CR-E2001, CR-E9101) when ffmpeg fails.
 */
export async function videoFrameHashes(
  inputPath: string,
  expectedFrameCount: number,
  options: VideoFrameHashesOptions,
): Promise<string[]> {
  const result = await run(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      inputPath,
      '-map',
      '0:v:0',
      '-an',
      '-f',
      'framemd5',
      '-',
    ],
    {
      memoryMb: options.memoryMb,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    },
  );
  const hashes: string[] = [];
  for (const rawLine of result.stdout.split('\n')) {
    const line = rawLine.trim();
    // Comment lines (`#format:`, `#version:`) and blanks carry no frame.
    if (line === '' || line.startsWith('#')) {
      continue;
    }
    const fields = line.split(',').map((field) => field.trim());
    const frameMd5 = fields[5];
    if (fields.length !== 6 || frameMd5 === undefined || !/^[0-9a-f]{32}$/.test(frameMd5)) {
      throw encodeFinalFailure(
        'CR-E3101',
        `Frame hash metre line for ${inputPath} did not parse: ${line}.`,
        'Re-run the chunked encode so the frame hashes are measured again.',
        { path: inputPath, reason: 'framemd5-unparsed', line },
      );
    }
    // Include the frame index so identical neighbour frames (a frozen
    // passage) still hash distinctly per position, like a layer render
    // keying its own frames in order.
    hashes.push(
      createHash('sha256')
        .update(`video-frame:${String(hashes.length)}:${frameMd5}`)
        .digest('hex'),
    );
  }
  if (result.stdoutTruncated || hashes.length !== expectedFrameCount) {
    throw encodeFinalFailure(
      'CR-E3101',
      `Frame hash count mismatch for ${inputPath}: expected ${String(expectedFrameCount)} frames, got ${String(hashes.length)}.`,
      'Re-run the chunked encode so the frame hashes are measured again.',
      {
        path: inputPath,
        reason: 'frame-hash-count',
        expectedFrameCount,
        actualFrameCount: hashes.length,
      },
    );
  }
  return hashes;
}

/**
 * Reads the tool versions a chunk key must fold in (task P8.13): the
 * ffmpeg banner line plus the `x264 core` build line a one-frame
 * libx264 encode prints, so an encoder upgrade never reuses chunks
 * encoded by the previous build (F-04). The probe frames ride the
 * same capped runner as every other ffmpeg child.
 *
 * @param signal - Cancellation signal for both probe runs.
 * @returns The ffmpeg and x264 version strings for chunk keys.
 * @throws {CutroomError} The media runner's codes when a probe fails.
 */
async function chunkToolVersions(signal: AbortSignal): Promise<ChunkToolVersions> {
  const versionRun = await run('ffmpeg', ['-version'], {
    memoryMb: ENCODE_FINAL_MEMORY_MB,
    signal,
  });
  const ffmpegLine = versionRun.stdout.split('\n')[0]?.trim() ?? '';
  const probeRun = await run(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'info',
      '-f',
      'lavfi',
      '-i',
      'color=c=black:s=16x16:r=1:d=0.04',
      '-frames:v',
      '1',
      '-c:v',
      'libx264',
      '-f',
      'null',
      '-',
    ],
    { memoryMb: ENCODE_FINAL_MEMORY_MB, signal },
  );
  const x264Line = /x264 core \d+ r\d+/.exec(probeRun.stderrTail.join('\n'))?.[0];
  return {
    ffmpeg: ffmpegLine === '' ? 'ffmpeg (version unreadable)' : ffmpegLine,
    // A build that prints no x264 core line still keys on its ffmpeg
    // banner; the fallback keeps the key stable, never silently shared
    // with a different ffmpeg build.
    x264: x264Line ?? ffmpegLine,
  };
}

/**
 * Creates the `encode-final` node kind.
 *
 * @returns The `encode-final` node kind.
 */
export function createEncodeFinalNode(): NodeKind<EncodeFinalParams, { video: 'video' }> {
  return {
    kind: 'encode-final',
    version: ENCODE_FINAL_NODE_VERSION,
    params: EncodeFinalParamsSchema,
    // `captionsAss` is always wired (a dummy asset when the engine
    // does not burn) because core requires every declared input; see
    // the module doc. Its hash enters the cache key either way.
    inputs: { video: 'video', captionsAss: 'captions' },
    outputs: { video: 'video' },
    resources: { heavy: true, memoryMb: ENCODE_FINAL_MEMORY_MB, decoders4k: 1 },
    deterministic: true,
    paramFilePaths: encodeFinalParamFilePaths,
    async execute(ctx: NodeContext<EncodeFinalParams>): Promise<Record<'video', Asset>> {
      const video = ctx.inputs.video;
      if (video === undefined) {
        throw encodeFinalFailure(
          'CR-E2001',
          'The encode-final node has no video input.',
          'Connect a video asset to the video input of the encode-final node.',
          { reason: 'missing-input', input: 'video' },
        );
      }
      // A libass burn without its script asset can never caption;
      // refuse before probing so the wiring error names the port.
      const captionsAss = ctx.inputs.captionsAss;
      if (ctx.params.captionsEngine === 'libass' && captionsAss === undefined) {
        throw encodeFinalFailure(
          'CR-E2001',
          'The encode-final node has a libass caption engine but no captionsAss input.',
          'Connect the ASS script asset to the captionsAss input of the encode-final node, or switch the caption engine away from libass.',
          { reason: 'missing-input', input: 'captionsAss' },
        );
      }
      const probe = await probeMedia(video.path, { signal: ctx.signal });
      for (const item of probe.findings) {
        ctx.findings.add(item);
      }
      const rate: Rate = ctx.params.rate ?? ctx.rate;
      if (probe.video === null || probe.frameRate === null) {
        throw encodeFinalFailure(
          'CR-E3002',
          `Media file has no usable video stream to encode finally: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          {
            path: video.path,
            reason: probe.video === null ? 'no-video-stream' : 'no-frame-rate',
          },
        );
      }
      // The frame count is measured at the timeline rate, so a video at
      // any other rate would encode a different number of frames than
      // the timeline holds. Cross-multiplication compares speeds, so
      // an unreduced spelling such as 60/2 still matches 30/1.
      if (probe.frameRate.num * rate.den !== rate.num * probe.frameRate.den) {
        throw encodeFinalFailure(
          'CR-E3002',
          `Video frame rate ${String(probe.frameRate.num)}/${String(probe.frameRate.den)} fps (${video.path}) does not match the timeline rate ${String(rate.num)}/${String(rate.den)} fps.`,
          'Re-export the video at the timeline frame rate, or set the timeline rate to the video frame rate.',
          {
            path: video.path,
            reason: 'frame-rate-mismatch',
            actualRate: probe.frameRate,
            expectedRate: rate,
          },
        );
      }
      if (probe.durationFrames < 1) {
        throw encodeFinalFailure(
          'CR-E3002',
          `Media file has no frames to encode finally: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          { path: video.path, reason: 'no-frames' },
        );
      }
      const displayed = displayedSize(probe.width, probe.height, probe.rotation);
      if (displayed === null) {
        throw encodeFinalFailure(
          'CR-E3002',
          `Media file reports no picture size to encode finally: ${video.path}.`,
          'Check that the file is a complete media file, or re-export it and try again.',
          { path: video.path, reason: 'no-picture-size' },
        );
      }
      // The story profile size is a contract on the punch output, not a
      // resize step: a mismatch means the framing steps upstream
      // produced the wrong canvas and must be fixed there.
      const { width, height } = ctx.params;
      if ((width === undefined) !== (height === undefined)) {
        throw encodeFinalFailure(
          'CR-E3003',
          'Final encode profile size needs both width and height, or neither.',
          'Pass the story profile width and height together, or omit both.',
          { field: 'width/height', width: width ?? null, height: height ?? null },
        );
      }
      if (
        width !== undefined &&
        height !== undefined &&
        (displayed.width !== width || displayed.height !== height)
      ) {
        throw encodeFinalFailure(
          'CR-E3003',
          `Final encode profile ${String(width)}x${String(height)} does not match the input picture ${String(displayed.width)}x${String(displayed.height)} (${video.path}).`,
          'Fix the framing steps upstream so the picture already has the story profile size, or set the profile size to the picture size.',
          {
            path: video.path,
            expectedWidth: width,
            expectedHeight: height,
            actualWidth: displayed.width,
            actualHeight: displayed.height,
          },
        );
      }
      // Chunked mode muxes the once-encoded audio in the splice, so
      // a silent input has nothing to mux (task P8.13): refuse here,
      // before any burn or encode work, naming the chunked reason.
      if (ctx.params.chunked === true && probe.audio === null) {
        throw encodeFinalFailure(
          'CR-E3003',
          `Chunked final encode needs an audio stream to mux, but ${video.path} has none.`,
          'Turn chunked off for silent inputs, or supply the mixed audio on the input video.',
          { reason: 'chunked-needs-audio', path: video.path },
        );
      }
      if (ctx.params.captionsEngine === 'libass') {
        // The builder re-checks the fonts dir so a hand-built params
        // object that bypassed the schema still fails before any
        // encode runs. The ASS path itself comes from the captionsAss
        // input checked above, never from params.
        if (ctx.params.fontsDir === undefined || ctx.params.fontsDir === '') {
          throw encodeFinalFailure(
            'CR-E3003',
            'Caption burn-in needs the fonts directory, but none was given.',
            'Pass fontsDir naming the folder holding the caption fonts (assets/fonts).',
            { field: 'fontsDir', captionsEngine: ctx.params.captionsEngine },
          );
        }
        // Verify the ASS script's required font family actually
        // exists in fontsDir (finding 9): an empty folder or a
        // wrong-family font burns with a substituted system font
        // instead of the pinned Vazirmatn (C3 determinism, C8
        // Persian glyphs), so refuse before any burn runs.
        await resolveAssFontFiles(captionsAss?.path ?? '', ctx.params.fontsDir);
      }

      const outputPath = join(ctx.tmpDir, 'encode-final.mp4');
      const tempPath = tempSiblingPath(outputPath);
      const captionedPath = join(ctx.tmpDir, 'captioned.mp4');
      try {
        await mkdir(ctx.tmpDir, { recursive: true });
        let encodeInputPath = video.path;
        if (ctx.params.captionsEngine === 'libass') {
          const burnTempPath = tempSiblingPath(captionedPath);
          await run(
            'ffmpeg',
            buildCaptionBurnArgs({
              inputPath: video.path,
              outputPath: burnTempPath,
              assPath: captionsAss?.path ?? '',
              params: ctx.params,
              frameCount: probe.durationFrames,
              frameRate: rate,
              hasAudio: probe.audio !== null,
            }),
            { memoryMb: ENCODE_FINAL_MEMORY_MB, signal: ctx.signal },
          );
          await rename(burnTempPath, captionedPath);
          encodeInputPath = captionedPath;
        }
        if (ctx.params.chunked === true) {
          // Chunked production path (task P8.13, F-97): the render
          // engine encodes cached closed-GOP chunks and splices them
          // by stream copy, muxing this input's audio encoded once.
          // The schema refine guarantees chunkCacheDir when chunked
          // is on; the empty-string fallback keeps a hand-built
          // params object failing inside the chunk cache instead of
          // crashing here. `renderChunked` verifies the spliced temp
          // file's frame count and durations before renaming it onto
          // `tempPath`, and this node verifies codec, size and audio
          // on top before publishing under `ctx.tmpDir`.
          const frameHashes = await videoFrameHashes(
            encodeInputPath,
            Number(probe.durationFrames),
            { memoryMb: ENCODE_FINAL_MEMORY_MB, signal: ctx.signal },
          );
          const report = await renderChunked({
            sourcePath: encodeInputPath,
            audioPath: encodeInputPath,
            outputPath: tempPath,
            cacheDirectory: ctx.params.chunkCacheDir ?? '',
            profile: ctx.params.profile,
            settings: {
              width: width ?? displayed.width,
              height: height ?? displayed.height,
              crf: ctx.params.chunkCrf ?? 18,
              preset: ctx.params.chunkPreset ?? 'medium',
              pixelFormat: 'yuv420p',
            },
            frameRate: rate,
            frameCount: Number(probe.durationFrames),
            layers: { video: frameHashes },
            tools: await chunkToolVersions(ctx.signal),
            memoryMb: ENCODE_FINAL_MEMORY_MB,
            signal: ctx.signal,
          });
          ctx.log.info(
            `Chunked final encode rebuilt ${String(report.rebuiltChunks.length)} chunk(s), reused ${String(report.reusedChunks.length)} chunk(s): ${outputPath}.`,
          );
        } else {
          // All implemented profiles share the media
          // delivery encode today; the schema enum above refuses any
          // other profile before this point. `encodeMedia`
          // writes a temp sibling, verifies the exact frame count and
          // renames, and this node verifies codec, size and audio on
          // top before publishing under `ctx.tmpDir`.
          await encodeMedia({
            inputPath: encodeInputPath,
            outputPath: tempPath,
            preset: 'delivery',
            frameCount: probe.durationFrames,
            frameRate: rate,
            memoryMb: ENCODE_FINAL_MEMORY_MB,
            signal: ctx.signal,
          });
        }
        const outputProbe = await probeMedia(tempPath, { signal: ctx.signal });
        assertEncodeFinalOutput({
          outputPath,
          sourcePath: video.path,
          expectedFrameCount: Number(probe.durationFrames),
          ...(width === undefined ? {} : { expectedWidth: width }),
          ...(height === undefined ? {} : { expectedHeight: height }),
          hasAudio: probe.audio !== null,
          outputProbe,
        });
        await rename(tempPath, outputPath);
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => undefined);
        await rm(outputPath, { force: true }).catch(() => undefined);
        await rm(captionedPath, { force: true }).catch(() => undefined);
        await rm(tempSiblingPath(captionedPath), { force: true }).catch(() => undefined);
        if (error instanceof CutroomError) {
          throw error;
        }
        throw new CutroomError(
          finding('CR-E4303', {
            message: `Could not write the final encode output file: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath, sourcePath: video.path },
          }),
          { cause: error },
        );
      }
      // The captioned intermediate has served its purpose once the
      // delivery file is verified; remove it so the temp folder holds
      // only the published output.
      await rm(captionedPath, { force: true }).catch(() => undefined);

      let sha256: string;
      let bytes: number;
      try {
        ({ sha256, bytes } = await hashFileSha256(outputPath));
      } catch (error) {
        throw new CutroomError(
          finding('CR-E4303', {
            message: `Could not read the finished final encode output: ${outputPath}.`,
            hint: 'Check that the output directory exists, is writable and has enough free space.',
            location: { file: outputPath },
            data: { outputPath },
          }),
          { cause: error },
        );
      }
      ctx.log.info(
        `Encoded ${video.path} finally at ${String(displayed.width)}x${String(displayed.height)} (${ctx.params.profile}).`,
      );
      return {
        video: {
          key: sha256,
          type: 'video',
          path: outputPath,
          sha256,
          bytes,
          producedBy: {
            node: 'encode-final',
            kind: 'encode-final',
            kindVersion: ENCODE_FINAL_NODE_VERSION,
            // The ASS asset joins provenance only when it influenced
            // the encode (a libass burn); a dummy wire never does.
            inputs:
              ctx.params.captionsEngine === 'libass' && captionsAss !== undefined
                ? [video.key, captionsAss.key]
                : [video.key],
          },
        },
      };
    },
  };
}

/**
 * The `encode-final` node kind: the shared instance planners and
 * executors register.
 */
export const encodeFinalNode: NodeKind<EncodeFinalParams, { video: 'video' }> =
  createEncodeFinalNode();
