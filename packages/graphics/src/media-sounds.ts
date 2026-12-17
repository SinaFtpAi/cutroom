import { finding, frameToSeconds, toFrame } from '@cutwright/core';
import type { Finding, Rate } from '@cutwright/core';
import type { BlockManifest } from '@cutwright/schema';

import { INVALID_VALUE_CODE, UNKNOWN_BLOCK_CODE, lineAtOffset } from './media-shared.js';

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
          hint: `Run cutwright blocks list and use a block name it prints in cues[${String(cueIndex)}].block.`,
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
