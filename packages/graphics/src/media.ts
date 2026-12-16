import { createHash } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

import { CutroomError, finding, frameToSeconds, toFrame } from '@cutroom/core';
import type { Finding, Rate } from '@cutroom/core';
import type { BlockManifest } from '@cutroom/schema';

import { maskHtmlComments } from './manifest.js';

/**
 * Block media, block sounds, and font localization (task P5.13):
 *
 * - a variable of type `media` takes a media-store hash (a lowercase
 *   SHA-256 hex digest) and is resolved to a root-relative asset path
 *   (`media/<hash>/<file name>`) the composition generator stages
 *   beside the layer page, so a b-roll `<video>` never names a path
 *   outside the project;
 * - the block's `<audio>` elements are listed in the manifest
 *   `sounds`, validated against the composition here, and placed in
 *   the mix at the cue's exact frame with their gain (the mix itself
 *   is task P6.04; this module owns the placement facts it consumes);
 * - fonts are localised into the workspace before a render through
 *   the pinned `hyperframes-localize-fonts` runner (injected here,
 *   supplied by the CLI like every HyperFrames process in this
 *   package), so no render fetches a font from the network.
 *
 * Finding codes reuse the registered ranges: cue-variable problems
 * use `CR-E6101`, invalid manifest or composition values `CR-E1104`,
 * missing store objects and paths `CR-E8002`, unreadable files
 * `CR-E8004`, and a failed localizer process `CR-E2001`.
 */

/** Finding code for a cue media variable that is not a usable store hash. */
const MEDIA_VARIABLE_FINDING_CODE = 'CR-E6101';
/** Finding code for an invalid manifest or composition value. */
const INVALID_VALUE_CODE = 'CR-E1104';
/** Finding code for a media-store object or path that does not exist. */
const PATH_NOT_FOUND_CODE = 'CR-E8002';
/** Finding code for a file that cannot be read or written. */
const FILE_IO_CODE = 'CR-E8004';
/** Finding code for a failed HyperFrames process. */
const PROCESS_FAILED_CODE = 'CR-E2001';
/** Finding code for a cue naming a block no manifest declares. */
const UNKNOWN_BLOCK_CODE = 'CR-E6110';

/** A media-store hash: 64 lowercase hex characters (a SHA-256 digest). */
const MEDIA_STORE_HASH_PATTERN = /^[0-9a-f]{64}$/;

/**
 * Tells whether one value is a media-store hash: a 64-character
 * lowercase hex SHA-256 digest, the key a cue sets on a `media`
 * variable and the name a store object is filed under.
 *
 * @param value - Value to test.
 * @returns True when the value is a store hash.
 */
export function isMediaStoreHash(value: unknown): value is string {
  return typeof value === 'string' && MEDIA_STORE_HASH_PATTERN.test(value);
}

/**
 * One object of the media store: its path relative to the store root,
 * such as `broll/clip.mp4`. The store index keys objects by hash, so
 * a cue names content and the index supplies the file.
 */
export interface MediaStoreObject {
  /** Object path relative to the media-store root. */
  path: string;
}

/**
 * The media store as the generator sees it: store hash to object.
 * The server media store (task P9.06) and a workspace folder both
 * produce this shape; resolution never reads the store itself.
 */
export type MediaStoreIndex = Readonly<Record<string, MediaStoreObject>>;

/**
 * One media variable resolved against the store: the variable id, the
 * hash the cue set, the object path in the store, and the
 * root-relative asset path the composition reads.
 */
export interface ResolvedMediaAsset {
  /** Manifest variable id the cue set. */
  variableId: string;
  /** Media-store hash the cue set. */
  hash: string;
  /** Object path relative to the store root. */
  storePath: string;
  /** Root-relative asset path staged beside the layer page. */
  assetPath: string;
}

/**
 * Outcome of {@link resolveMediaVariables}: the cue values with every
 * media hash replaced by its asset path, the resolved assets to
 * stage, and every finding (a malformed hash, a hash the store does
 * not hold, or no store at all), in manifest order.
 */
export interface ResolveMediaVariablesResult {
  /** Cue values with media hashes replaced by asset paths. */
  values: Record<string, unknown>;
  /** Assets to stage for the resolved media variables. */
  assets: ResolvedMediaAsset[];
  /** Every problem found, in manifest order. */
  findings: Finding[];
}

/**
 * Builds one media finding with its location and machine detail.
 *
 * @param code - Registered finding code.
 * @param message - What is wrong, naming the value.
 * @param hint - The exact fix.
 * @param keyPath - Key path of the cue variable, when known.
 * @param data - Machine-readable detail for tooling.
 * @returns The finding.
 */
function mediaFinding(
  code: string,
  message: string,
  hint: string,
  keyPath: string,
  data: Record<string, unknown>,
): Finding {
  return finding(code, { message, hint, location: { keyPath }, data });
}

/**
 * The staged asset path for one store object: `media/<hash>/<file
 * name>`, where the file name is the last segment of the store path.
 * Hashing the folder by content keeps two different clips that share
 * a file name from ever overwriting each other in one stage folder.
 *
 * @param hash - Media-store hash of the object.
 * @param storePath - Object path relative to the store root.
 * @returns The root-relative asset path, or undefined when the store
 *   path names no usable file.
 */
function mediaAssetPathFor(hash: string, storePath: string): string | undefined {
  const segments = storePath.split(/[\\/]/);
  const fileName = segments.at(-1) ?? '';
  if (
    storePath.startsWith('/') ||
    /^[A-Za-z]:/.test(storePath) ||
    segments.includes('..') ||
    fileName === '' ||
    fileName === '.' ||
    /\s/.test(fileName)
  ) {
    return undefined;
  }
  return `media/${hash}/${fileName}`;
}

/**
 * Resolves the media variables of one cue against the media store:
 * each hash becomes its root-relative asset path in the returned
 * values, and each resolved asset is listed for staging. A malformed
 * value, an unknown hash, an unusable store path, or a missing store
 * index is a finding, never a guessed path, because a wrong guess
 * would render the wrong clip silently.
 *
 * @param manifest - Block manifest declaring the variables.
 * @param vars - Cue variable values as written.
 * @param storeIndex - Store objects by hash, or undefined when the
 *   caller wired no store.
 * @param cueIndex - Cue position in the edit list, for key paths.
 * @returns Resolved values, assets to stage, and every finding.
 */
export function resolveMediaVariables(
  manifest: BlockManifest,
  vars: Readonly<Record<string, unknown>>,
  storeIndex: MediaStoreIndex | undefined,
  cueIndex = 0,
): ResolveMediaVariablesResult {
  const values: Record<string, unknown> = { ...vars };
  const assets: ResolvedMediaAsset[] = [];
  const findings: Finding[] = [];
  for (const variable of manifest.variables) {
    if (variable.type !== 'media') {
      continue;
    }
    const rawValue = Object.hasOwn(vars, variable.id)
      ? vars[variable.id]
      : Object.hasOwn(variable, 'default')
        ? variable.default
        : undefined;
    if (rawValue === undefined) {
      // A missing required media variable is the cue validator's
      // finding (CR-E6101 in cues.ts); resolution has nothing to stage.
      continue;
    }
    const keyPath = `cues[${String(cueIndex)}].vars.${variable.id}`;
    const data = { block: manifest.name, variable: variable.id, cueIndex };
    if (!isMediaStoreHash(rawValue)) {
      findings.push(
        mediaFinding(
          MEDIA_VARIABLE_FINDING_CODE,
          `Cue variable '${variable.id}' of block '${manifest.name}' must be a media-store hash; got ${JSON.stringify(rawValue)}.`,
          `Set cues[${String(cueIndex)}].vars.${variable.id} to the 64-character lowercase hex hash of the object in the media store.`,
          keyPath,
          data,
        ),
      );
      continue;
    }
    if (storeIndex === undefined) {
      findings.push(
        mediaFinding(
          PATH_NOT_FOUND_CODE,
          `Cue variable '${variable.id}' of block '${manifest.name}' names media-store hash ${rawValue}, but no media store index was supplied.`,
          'Supply the media store index (hash to object path) to the generator so the hash can become a staged asset.',
          keyPath,
          { ...data, hash: rawValue },
        ),
      );
      continue;
    }
    const object = storeIndex[rawValue];
    if (object === undefined) {
      findings.push(
        mediaFinding(
          PATH_NOT_FOUND_CODE,
          `Media-store hash ${rawValue} for variable '${variable.id}' of block '${manifest.name}' was not found in the media store.`,
          `Add the object with hash ${rawValue} to the media store, or set cues[${String(cueIndex)}].vars.${variable.id} to a hash the store holds.`,
          keyPath,
          { ...data, hash: rawValue },
        ),
      );
      continue;
    }
    const assetPath = mediaAssetPathFor(rawValue, object.path);
    if (assetPath === undefined) {
      findings.push(
        mediaFinding(
          INVALID_VALUE_CODE,
          `Media-store object '${object.path}' for hash ${rawValue} names no usable file.`,
          'Store the object under a plain file name such as broll/clip.mp4, without .. segments or an absolute path.',
          keyPath,
          { ...data, hash: rawValue, storePath: object.path },
        ),
      );
      continue;
    }
    values[variable.id] = assetPath;
    assets.push({
      variableId: variable.id,
      hash: rawValue,
      storePath: object.path,
      assetPath,
    });
  }
  return { values, assets, findings };
}

/**
 * Hashes one file in chunks, so staging a multi-gigabyte b-roll clip
 * never loads it whole into memory to prove its store hash.
 *
 * @param filePath - Absolute file to hash.
 * @returns The lowercase hex SHA-256 digest of the file bytes.
 */
function sha256OfFile(filePath: string): string {
  const hash = createHash('sha256');
  const handle = openSync(filePath, 'r');
  try {
    const buffer = Buffer.alloc(64 * 1024);
    let bytesRead = readSync(handle, buffer, 0, buffer.length, null);
    while (bytesRead > 0) {
      hash.update(buffer.subarray(0, bytesRead));
      bytesRead = readSync(handle, buffer, 0, buffer.length, null);
    }
  } finally {
    closeSync(handle);
  }
  return hash.digest('hex');
}

/** Options for {@link copyMediaAssets}. */
export interface CopyMediaAssetsOptions {
  /** Folder the layer project is staged into. */
  stageDir: string;
  /** Media-store root holding the objects by their store paths. */
  mediaRoot: string;
  /** Resolved assets to stage, from {@link resolveMediaVariables}. */
  assets: readonly ResolvedMediaAsset[];
}

/**
 * Stages resolved media assets into a layer project: each store
 * object is verified against its content hash and copied to its
 * root-relative asset path under the stage folder. Verification runs
 * before the copy, so a store whose bytes no longer match the hash a
 * cue named fails loudly instead of staging the wrong clip.
 *
 * @param options - Stage folder, store root, and assets to stage.
 * @throws {CutroomError} `CR-E8002` when a store file is missing;
 *   `CR-E1104` when its bytes no longer hash to the store hash;
 *   `CR-E8004` when a file cannot be read or copied.
 */
export function copyMediaAssets(options: CopyMediaAssetsOptions): void {
  for (const asset of options.assets) {
    const sourceFile = join(options.mediaRoot, ...asset.storePath.split('/'));
    if (!existsSync(sourceFile)) {
      throw new CutroomError(
        finding(PATH_NOT_FOUND_CODE, {
          message: `Media-store object '${asset.storePath}' (hash ${asset.hash}) was not found under ${options.mediaRoot}.`,
          hint: `Copy the object into the media store at ${sourceFile}, or remove hash ${asset.hash} from the cue.`,
          location: { file: sourceFile },
          data: { hash: asset.hash, storePath: asset.storePath, variable: asset.variableId },
        }),
      );
    }
    let actualHash: string;
    try {
      actualHash = sha256OfFile(sourceFile);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new CutroomError(
        finding(FILE_IO_CODE, {
          message: `Media-store object ${sourceFile} could not be read: ${detail}`,
          hint: `Check that ${sourceFile} exists and is readable, then run the command again.`,
          location: { file: sourceFile },
          data: { hash: asset.hash, storePath: asset.storePath },
        }),
        { cause: error },
      );
    }
    if (actualHash !== asset.hash) {
      throw new CutroomError(
        finding(INVALID_VALUE_CODE, {
          message: `Media-store object '${asset.storePath}' hashes to ${actualHash}, not to its store hash ${asset.hash}.`,
          hint: `Re-add the object so its bytes match hash ${asset.hash}, or update the cue variable to the hash of the bytes in the store.`,
          location: { file: sourceFile },
          data: { hash: asset.hash, actualHash, storePath: asset.storePath },
        }),
      );
    }
    const destinationFile = join(options.stageDir, ...asset.assetPath.split('/'));
    try {
      mkdirSync(dirname(destinationFile), { recursive: true });
      copyFileSync(sourceFile, destinationFile);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new CutroomError(
        finding(FILE_IO_CODE, {
          message: `Media asset ${destinationFile} could not be written: ${detail}`,
          hint: 'Check that the stage folder is writable, then run the command again.',
          location: { file: destinationFile },
          data: { hash: asset.hash, storePath: asset.storePath },
        }),
        { cause: error },
      );
    }
  }
}

/** One `<audio>` element of a composition, as written. */
export interface CompositionAudioElement {
  /** Element `id`, when the composition gives one. */
  id?: string;
  /** Element `src`, when the composition gives one. */
  src?: string;
  /** 1-based line of the element in the composition. */
  line: number;
}

/** One `<audio ...>` tag, for attribute scanning. */
const AUDIO_TAG_PATTERN = /<audio\b([^>]*)>/gi;
/** One attribute inside a tag: name, then a quoted or bare value. */
const ATTRIBUTE_PATTERN = /([A-Za-z-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;

/**
 * Converts a character offset to its 1-based line number.
 *
 * @param text - Composition source text.
 * @param offset - Character offset of the element.
 * @returns The 1-based line number.
 */
function lineAtOffset(text: string, offset: number): number {
  let line = 1;
  for (let index = 0; index < offset; index += 1) {
    if (text.charAt(index) === '\n') {
      line += 1;
    }
  }
  return line;
}

/**
 * Extracts every `<audio>` element of a composition with its `id`,
 * `src`, and 1-based line, in document order. Sound placement and
 * manifest validation both read this one extraction, so the two can
 * never disagree about which elements a block declares.
 *
 * @param compositionText - Composition source text.
 * @returns The audio elements in document order.
 */
export function extractCompositionAudio(compositionText: string): CompositionAudioElement[] {
  const elements: CompositionAudioElement[] = [];
  for (const tagMatch of compositionText.matchAll(AUDIO_TAG_PATTERN)) {
    const attributes = new Map<string, string>();
    for (const attributeMatch of (tagMatch[1] ?? '').matchAll(ATTRIBUTE_PATTERN)) {
      attributes.set(
        (attributeMatch[1] ?? '').toLowerCase(),
        attributeMatch[2] ?? attributeMatch[3] ?? attributeMatch[4] ?? '',
      );
    }
    const id = attributes.get('id');
    const src = attributes.get('src');
    elements.push({
      line: lineAtOffset(compositionText, tagMatch.index),
      ...(id !== undefined && id !== '' ? { id } : {}),
      ...(src !== undefined && src !== '' ? { src } : {}),
    });
  }
  return elements;
}

/** Locations {@link validateBlockSounds} points its findings at. */
export interface BlockSoundLocations {
  /** Absolute manifest path, for manifest sound findings. */
  manifestFile?: string;
  /** Absolute composition path (or its display name), for audio findings. */
  compositionFile?: string;
}

/** Options for {@link validateBlockSounds}. */
export interface ValidateBlockSoundsOptions {
  /**
   * Report duplicate manifest sound ids. Block lint passes false
   * because manifest semantics already reported them, so one id never
   * draws the same finding twice.
   */
  includeManifestDuplicates?: boolean;
}

/**
 * Tells whether one audio `src` would fetch from the network:
 * absolute http(s) URLs and protocol-relative URLs. A render must
 * stay offline (constitution C3), so a remote src is a finding, not
 * a download.
 *
 * @param src - Audio source as written.
 * @returns True when the source is remote.
 */
function isRemoteSource(src: string): boolean {
  return /^(?:https?:)?\/\//i.test(src);
}

/**
 * Validates a block's sounds end to end: every `<audio>` element
 * carries an id, every element id is listed in the manifest
 * `sounds`, every listed sound has an element, no id repeats on
 * either side, and no source is remote. Any mismatch is a finding,
 * because an unlisted element would be dropped from the mix and a
 * listed-but-missing sound would be promised and never played.
 *
 * @param manifest - Block manifest listing the sounds.
 * @param compositionText - Composition source text.
 * @param locations - Files the findings point at.
 * @param options - Whether duplicate manifest ids are reported here.
 * @returns Every sound finding, in manifest then document order.
 */
export function validateBlockSounds(
  manifest: BlockManifest,
  compositionText: string,
  locations: BlockSoundLocations = {},
  options: ValidateBlockSoundsOptions = {},
): Finding[] {
  const findings: Finding[] = [];
  const manifestFile = locations.manifestFile ?? 'block.yaml';
  const compositionFile = locations.compositionFile ?? 'composition';
  const listedSounds = manifest.sounds ?? [];

  if (options.includeManifestDuplicates !== false) {
    const seenSoundIds = new Set<string>();
    listedSounds.forEach((sound, index) => {
      if (seenSoundIds.has(sound.id)) {
        findings.push(
          finding(INVALID_VALUE_CODE, {
            message: `Duplicate sound id '${sound.id}' in the manifest of block '${manifest.name}'.`,
            hint: `List the '${sound.id}' sound once for block '${manifest.name}'.`,
            location: { file: manifestFile, keyPath: `sounds[${String(index)}].id` },
            data: { block: manifest.name, sound: sound.id },
          }),
        );
      }
      seenSoundIds.add(sound.id);
    });
  }

  const listedIds = new Set(listedSounds.map((sound) => sound.id));
  const elementIds = new Set<string>();
  for (const element of extractCompositionAudio(compositionText)) {
    if (element.id === undefined) {
      findings.push(
        finding(INVALID_VALUE_CODE, {
          message: `An <audio> element in block '${manifest.name}' has no id, so the mix cannot place it.`,
          hint: `Give the audio element an id and list it under sounds in the manifest of '${manifest.name}'.`,
          location: { file: compositionFile, line: element.line },
          data: { block: manifest.name },
        }),
      );
      continue;
    }
    if (elementIds.has(element.id)) {
      findings.push(
        finding(INVALID_VALUE_CODE, {
          message: `Duplicate audio id '${element.id}' in block '${manifest.name}'.`,
          hint: `Give each <audio> element of '${manifest.name}' a unique id.`,
          location: { file: compositionFile, line: element.line },
          data: { block: manifest.name, sound: element.id },
        }),
      );
    }
    elementIds.add(element.id);
    if (!listedIds.has(element.id)) {
      findings.push(
        finding(INVALID_VALUE_CODE, {
          message: `Audio element '${element.id}' of block '${manifest.name}' is not listed in its manifest sounds, so the mix would drop it.`,
          hint: `Add {id: ${element.id}} under sounds in the manifest of '${manifest.name}', or remove the element.`,
          location: { file: compositionFile, line: element.line },
          data: { block: manifest.name, sound: element.id },
        }),
      );
    }
    if (element.src !== undefined && isRemoteSource(element.src)) {
      findings.push(
        finding(INVALID_VALUE_CODE, {
          message: `Audio element '${element.id}' of block '${manifest.name}' loads a remote source ('${element.src}'), which makes rendering depend on the network.`,
          hint: `Copy the sound inside the block folder of '${manifest.name}' and reference it by a relative path.`,
          location: { file: compositionFile, line: element.line },
          data: { block: manifest.name, sound: element.id, src: element.src },
        }),
      );
    }
  }
  for (const sound of listedSounds) {
    if (!elementIds.has(sound.id)) {
      findings.push(
        finding(INVALID_VALUE_CODE, {
          message: `Manifest sound '${sound.id}' of block '${manifest.name}' has no <audio> element, so it can never play.`,
          hint: `Add <audio id="${sound.id}"> to the composition of '${manifest.name}', or remove '${sound.id}' from its manifest sounds.`,
          location: { file: manifestFile, keyPath: 'sounds' },
          data: { block: manifest.name, sound: sound.id },
        }),
      );
    }
  }
  return findings;
}

/** One cue handed to {@link placeBlockSounds} in frame space. */
export interface BlockSoundCueInput {
  /** Block manifest name, such as `series/broll-card`. */
  block: string;
  /** First frame of the cue, inclusive. */
  startFrame: number;
  /** Position of the cue in the edit cue list (defaults to list order). */
  cueIndex?: number;
}

/**
 * One block sound placed in the mix: the sound id, the cue it rides
 * on, its exact frame and seconds, its gain, and the root-relative
 * audio file the mix reads. The mix (task P6.04) consumes these
 * facts and places each file at `startSeconds`; nothing is dropped
 * silently, because a sound with no placement returns a finding
 * instead (see {@link placeBlockSounds}).
 */
export interface BlockSoundPlacement {
  /** Manifest sound id, such as `whoosh`. */
  soundId: string;
  /** Block manifest name the sound belongs to. */
  block: string;
  /** Position of the cue in the edit cue list. */
  cueIndex: number;
  /** First frame of the cue, inclusive. */
  startFrame: number;
  /** Placement time in seconds, converted from the cue frame at the timeline rate. */
  startSeconds: number;
  /** Mix gain in decibels; 0 when the manifest sets none. */
  gainDb: number;
  /** Root-relative audio file path from the project root. */
  src: string;
}

/**
 * Outcome of {@link placeBlockSounds}: every placement, in cue
 * order, plus a finding for every manifest sound that could not be
 * placed (no element, no local src, or a src escaping the block).
 */
export interface PlaceBlockSoundsResult {
  /** Sound placements in cue order. */
  placements: BlockSoundPlacement[];
  /** Every sound that could not be placed, in cue order. */
  findings: Finding[];
}

/**
 * Resolves one audio `src` to its root-relative path inside the
 * staged project: the block folder, then the composition folder
 * inside it, then the normalized source path. Backslashes count as
 * separators because compositions are authored on every platform.
 *
 * @param blockName - Block manifest name, such as `series/broll-card`.
 * @param manifest - Block manifest naming the composition.
 * @param src - Audio source as written in the composition.
 * @returns The root-relative path, or undefined when the source is
 *   remote or escapes the block folder.
 */
function rootRelativeAudioSrc(
  blockName: string,
  manifest: BlockManifest,
  src: string,
): string | undefined {
  if (isRemoteSource(src)) {
    return undefined;
  }
  const blockSegments = blockName.split('/');
  const compositionDir = manifest.composition
    .split(/[\\/]/)
    .slice(0, -1)
    .filter((segment) => segment !== '' && segment !== '.');
  const resolved: string[] = ['blocks', ...blockSegments, ...compositionDir];
  // The floor is the block folder itself, so a `..` may climb out of the
  // composition subfolder but never out of the block folder.
  const floorLength = 1 + blockSegments.length;
  for (const segment of src.replaceAll('\\', '/').split('/')) {
    if (segment === '' || segment === '.') {
      continue;
    }
    if (segment === '..') {
      if (resolved.length <= floorLength) {
        return undefined;
      }
      resolved.pop();
      continue;
    }
    resolved.push(segment);
  }
  return resolved.length > floorLength ? resolved.join('/') : undefined;
}

/**
 * Places every manifest sound of every cue in the mix timeline: each
 * sound lands at its cue's first frame with its manifest gain, at
 * the exact seconds that frame converts to at the timeline rate (no
 * rounding drift: at 30 fps frame 210 is exactly 7 s, and a rational
 * rate such as 30000/1001 converts the same way). A sound that
 * cannot be placed returns a finding beside the placements that
 * succeeded, so the mix never silently drops a whoosh.
 *
 * @param cues - Cues in frame space.
 * @param manifests - Block manifests by name.
 * @param audioByBlock - Extracted audio elements by block name.
 * @param rate - Rational timeline rate the frames convert at.
 * @returns The placements and the unplaceable-sound findings.
 */
export function placeBlockSounds(
  cues: readonly BlockSoundCueInput[],
  manifests: ReadonlyMap<string, BlockManifest>,
  audioByBlock: ReadonlyMap<string, readonly CompositionAudioElement[]>,
  rate: Rate,
): PlaceBlockSoundsResult {
  const placements: BlockSoundPlacement[] = [];
  const findings: Finding[] = [];
  cues.forEach((cue, listIndex) => {
    const cueIndex = cue.cueIndex ?? listIndex;
    const manifest = manifests.get(cue.block);
    if (manifest === undefined) {
      findings.push(
        finding(UNKNOWN_BLOCK_CODE, {
          message: `Cue ${String(cueIndex)} names unknown block '${cue.block}', so its sounds cannot be placed.`,
          hint: `Run cutroom blocks list and use a block name it prints in cues[${String(cueIndex)}].block.`,
          location: { keyPath: `cues[${String(cueIndex)}].block` },
          data: { block: cue.block, cueIndex },
        }),
      );
      return;
    }
    const audioElements = audioByBlock.get(cue.block) ?? [];
    const startSeconds = frameToSeconds(toFrame(cue.startFrame), rate);
    for (const sound of manifest.sounds ?? []) {
      const unplaced = (message: string, hint: string): void => {
        findings.push(
          finding(INVALID_VALUE_CODE, {
            message,
            hint,
            location: { keyPath: `cues[${String(cueIndex)}]`, frame: toFrame(cue.startFrame) },
            data: { block: cue.block, cueIndex, sound: sound.id },
          }),
        );
      };
      const element = audioElements.find((candidate) => candidate.id === sound.id);
      if (element === undefined) {
        unplaced(
          `Sound '${sound.id}' of block '${cue.block}' has no <audio> element, so cue ${String(cueIndex)} cannot place it in the mix.`,
          `Add <audio id="${sound.id}"> to the composition of '${cue.block}', or remove '${sound.id}' from its manifest sounds.`,
        );
        continue;
      }
      if (element.src === undefined) {
        unplaced(
          `Audio element '${sound.id}' of block '${cue.block}' has no src, so the mix has no file to place.`,
          `Point the src of <audio id="${sound.id}"> at a sound file inside the block folder.`,
        );
        continue;
      }
      const src = rootRelativeAudioSrc(cue.block, manifest, element.src);
      if (src === undefined) {
        unplaced(
          `Audio source '${element.src}' of sound '${sound.id}' in block '${cue.block}' is remote or escapes the block folder.`,
          `Copy the sound inside the block folder of '${cue.block}' and reference it by a relative path inside that folder.`,
        );
        continue;
      }
      placements.push({
        soundId: sound.id,
        block: cue.block,
        cueIndex,
        startFrame: cue.startFrame,
        startSeconds,
        gainDb: sound.gain_db ?? 0,
        src,
      });
    }
  });
  return { placements, findings };
}

/** One remote font reference found in a page, with its 1-based line. */
export interface RemoteFontReference {
  /** The remote URL as written. */
  url: string;
  /** 1-based line of the reference. */
  line: number;
}

/** Absolute http(s) or protocol-relative URL body. */
const REMOTE_URL_BODY = String.raw`(?:https?:)?//[^\s"'()<>]+`;
/** A URL that names a font or stylesheet, so fetching it is a font fetch. */
const FONT_URL_PATTERN = /font|googleapis|gstatic|\.(?:woff2?|ttf|otf|css)(?:[?#]|$)/i;

/**
 * Blanks every CSS block comment (`/* ... *\/`, plus an unterminated
 * comment running to end of text) with spaces, preserving offsets
 * and newlines, so a commented-out `url(...)` never counts as a font
 * fetch while line numbers stay aligned with the original text.
 *
 * @param text - Source text to mask.
 * @returns The masked text, the same length as the input.
 */
function maskCssComments(text: string): string {
  const masked: string[] = [];
  for (let index = 0; index < text.length; index += 1) {
    masked.push(text.charAt(index));
  }
  const blankRange = (start: number, end: number): void => {
    for (let index = start; index < end && index < masked.length; index += 1) {
      if (masked[index] !== '\n') {
        masked[index] = ' ';
      }
    }
  };
  let searchFrom = 0;
  for (;;) {
    const commentStart = text.indexOf('/*', searchFrom);
    if (commentStart === -1) {
      break;
    }
    const commentEnd = text.indexOf('*/', commentStart + 2);
    if (commentEnd === -1) {
      blankRange(commentStart, text.length);
      break;
    }
    blankRange(commentStart, commentEnd + 2);
    searchFrom = commentEnd + 2;
  }
  return masked.join('');
}

/**
 * Finds the remote font references of one HTML page: absolute
 * http(s) or protocol-relative URLs in `href`/`src` attributes
 * (quoted or unquoted), `url(...)` values, and `@import`s that name
 * a font or stylesheet. References inside HTML or CSS comments are
 * inert and never count, and a `url(...)` counts only when it names
 * a font or stylesheet, so a remote image is not a font fetch. A
 * render may only use fonts localised into the workspace, so every
 * such reference must be gone before HyperFrames opens the page.
 *
 * @param html - Page or composition source text.
 * @returns The references in document order, de-duplicated by line.
 */
export function findRemoteFontReferences(html: string): RemoteFontReference[] {
  // Comment masking reuses the manifest module's HTML mask (offsets
  // preserved) and adds the CSS block-comment mask, so commented-out
  // references never count while match offsets still index `html`.
  const maskedHtml = maskCssComments(maskHtmlComments(html));
  const found: RemoteFontReference[] = [];
  const seen = new Set<string>();
  const record = (url: string, offset: number, force: boolean): void => {
    if (!force && !FONT_URL_PATTERN.test(url)) {
      return;
    }
    const line = lineAtOffset(html, offset);
    const key = `${String(line)}|${url}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    found.push({ url, line });
  };
  const attributePattern = new RegExp(
    String.raw`\b(?:href|src)\s*=\s*(?:"(${REMOTE_URL_BODY})"|'(${REMOTE_URL_BODY})'|(${REMOTE_URL_BODY}))`,
    'gi',
  );
  for (const match of maskedHtml.matchAll(attributePattern)) {
    record(match[1] ?? match[2] ?? match[3] ?? '', match.index, false);
  }
  const urlPattern = new RegExp(String.raw`url\(\s*["']?(${REMOTE_URL_BODY})`, 'gi');
  for (const match of maskedHtml.matchAll(urlPattern)) {
    // A `url(...)` is a font fetch only when it names a font or
    // stylesheet; a remote image must not be refused as a font.
    record(match[1] ?? '', match.index, false);
  }
  const importPattern = new RegExp(
    String.raw`@import\s+(?:url\(\s*)?["'](${REMOTE_URL_BODY})`,
    'gi',
  );
  for (const match of maskedHtml.matchAll(importPattern)) {
    record(match[1] ?? '', match.index, true);
  }
  return found.sort((left, right) => left.line - right.line || left.url.localeCompare(right.url));
}

/**
 * Outcome of one `hyperframes-localize-fonts` run by an injected
 * runner: either it ran (and returned the localised HTML) or it
 * could not run at all. The CLI supplies the real runner; tests
 * inject a canned one, so this package never spawns a process.
 */
export type FontLocalizeOutcome =
  { status: 'ran'; html: string } | { status: 'failed'; detail: string };

/**
 * Localises the fonts of one HTML page: reads the page on stdin,
 * writes the localised page on stdout (`hyperframes-localize-fonts`).
 * The CLI supplies the real implementation.
 */
export type FontLocalizeRunner = (html: string) => Promise<FontLocalizeOutcome>;

/**
 * Localises the remote fonts of one page through the injected
 * runner and verifies the result: a page with no remote font
 * reference is returned untouched (the runner is not even called),
 * and a localised page that still references a remote font is
 * refused, because a render must never fetch from the network.
 *
 * @param html - Page source text, possibly with remote fonts.
 * @param runner - `hyperframes-localize-fonts` runner.
 * @returns The page with local fonts only.
 * @throws {CutroomError} `CR-E2001` when the runner fails or throws;
 *   `CR-E1104` when the localised page still fetches a remote font.
 */
export async function localizeHtmlFonts(html: string, runner: FontLocalizeRunner): Promise<string> {
  if (findRemoteFontReferences(html).length === 0) {
    return html;
  }
  let outcome: FontLocalizeOutcome;
  try {
    outcome = await runner(html);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CutroomError(
      finding(PROCESS_FAILED_CODE, {
        message: `hyperframes-localize-fonts could not run: ${detail}`,
        hint: 'Run cutroom doctor to fix the local setup, then run the command again.',
        data: { detail },
      }),
      { cause: error },
    );
  }
  if (outcome.status === 'failed') {
    throw new CutroomError(
      finding(PROCESS_FAILED_CODE, {
        message: `hyperframes-localize-fonts could not localise the page fonts: ${outcome.detail}`,
        hint: 'Run cutroom doctor to fix the local setup, then run the command again.',
        data: { detail: outcome.detail },
      }),
    );
  }
  const remaining = findRemoteFontReferences(outcome.html);
  const firstRemaining = remaining[0];
  if (firstRemaining !== undefined) {
    throw new CutroomError(
      finding(INVALID_VALUE_CODE, {
        message: `Localised page still fetches a remote font ('${firstRemaining.url}' at line ${String(firstRemaining.line)}).`,
        hint: 'Localise the font into the workspace assets/fonts folder (cutroom doctor names the pinned font location) so no render fetches from the network.',
        location: { line: firstRemaining.line },
        data: { url: firstRemaining.url },
      }),
    );
  }
  return outcome.html;
}

/** What {@link localizeStageFonts} reports for one staged project. */
export interface LocalizedStageFonts {
  /** Project-relative HTML files checked, sorted. */
  filesChecked: string[];
  /** Project-relative HTML files whose fonts were localised, sorted. */
  filesLocalized: string[];
}

/**
 * Lists every HTML file below one folder as absolute paths, sorted.
 * A symlink is listed as one entry and never walked, so a link cycle
 * cannot loop the walk.
 *
 * @param folder - Absolute folder to walk.
 * @returns Absolute HTML file paths, sorted.
 */
function listHtmlFiles(folder: string): string[] {
  const files: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const entryPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(entryPath);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.html')) {
        files.push(entryPath);
      }
    }
  };
  walk(folder);
  return files.sort();
}

/**
 * Localises fonts across one staged layer project before a render:
 * the page and every staged block composition are checked, remote
 * font references are rewritten through the runner in place, and a
 * page that cannot be localised fails before HyperFrames opens it.
 * Files without remote fonts are left byte-identical.
 *
 * @param stageDir - Absolute stage folder holding `index.html`.
 * @param runner - `hyperframes-localize-fonts` runner.
 * @returns The checked and localised project-relative files.
 * @throws {CutroomError} `CR-E8002` when the stage folder is missing;
 *   `CR-E8004` when a file cannot be read or written; plus every
 *   error {@link localizeHtmlFonts} raises.
 */
export async function localizeStageFonts(
  stageDir: string,
  runner: FontLocalizeRunner,
): Promise<LocalizedStageFonts> {
  let stats: ReturnType<typeof statSync>;
  try {
    stats = statSync(stageDir);
  } catch {
    throw new CutroomError(
      finding(PATH_NOT_FOUND_CODE, {
        message: `Stage folder ${stageDir} was not found.`,
        hint: 'Generate the layer page into the stage folder first, then localise its fonts.',
        location: { file: stageDir },
        data: { path: stageDir },
      }),
    );
  }
  if (!stats.isDirectory()) {
    throw new CutroomError(
      finding(PATH_NOT_FOUND_CODE, {
        message: `Stage path ${stageDir} is not a folder.`,
        hint: 'Point font localization at the stage folder holding the generated index.html.',
        location: { file: stageDir },
        data: { path: stageDir },
      }),
    );
  }
  const filesChecked: string[] = [];
  const filesLocalized: string[] = [];
  for (const filePath of listHtmlFiles(stageDir)) {
    const relativePath = relative(stageDir, filePath).split(sep).join('/');
    filesChecked.push(relativePath);
    let text: string;
    try {
      text = readFileSync(filePath, 'utf8');
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new CutroomError(
        finding(FILE_IO_CODE, {
          message: `Staged page ${filePath} could not be read: ${detail}`,
          hint: 'Check that the stage folder is readable, then run the command again.',
          location: { file: filePath },
          data: { path: filePath },
        }),
        { cause: error },
      );
    }
    if (findRemoteFontReferences(text).length === 0) {
      continue;
    }
    const localized = await localizeHtmlFonts(text, runner);
    try {
      writeFileSync(filePath, localized, 'utf8');
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new CutroomError(
        finding(FILE_IO_CODE, {
          message: `Localised page ${filePath} could not be written: ${detail}`,
          hint: 'Check that the stage folder is writable, then run the command again.',
          location: { file: filePath },
          data: { path: filePath },
        }),
        { cause: error },
      );
    }
    filesLocalized.push(relativePath);
  }
  return { filesChecked: filesChecked.sort(), filesLocalized: filesLocalized.sort() };
}
