import type { Clip, Timeline } from './model.js';
import { duration, flatten, rangeOf } from './ops.js';
import { assertValidTimeline } from './validate.js';
import { enabledTimelineTracks, interchangeWriteError } from './edl.js';

/**
 * Options for {@link writeFcpxml}: the sequence frame size and how a
 * clip source path becomes the asset URL Resolve resolves.
 */
export interface FcpxmlOptions {
  /** Sequence width in pixels; defaults to 1080. */
  width?: number;
  /** Sequence height in pixels; defaults to 1920. */
  height?: number;
  /** Maps a clip source path to its asset URL; defaults to the path as written. */
  mediaUrl?: (path: string) => string;
}

/**
 * One item of the FCPXML spine: a media clip or a gap, with its record
 * span in timeline frames. A gap keeps time where a transition, a
 * disabled clip or an adjustment clip carries no media.
 */
interface SpineEntry {
  /** First record frame on the timeline. */
  recordStart: number;
  /** Record frame after the last frame on the timeline. */
  recordEnd: number;
  /** Media clip the entry renders, absent for a gap. */
  clip?: Clip;
}

/**
 * One connected audio clip of an audio track, with its record span and
 * its FCPXML lane (the first audio track is lane -1).
 */
interface AudioPiece {
  /** Audio clip to connect. */
  clip: Clip;
  /** First record frame the clip occupies on the timeline. */
  recordStart: number;
  /** Record frame after the last frame the clip occupies. */
  recordEnd: number;
  /** FCPXML lane number, negative below the primary storyline. */
  lane: number;
}

/**
 * One audio piece cut to a spine entry: the child spans that fit under
 * one video parent, with source frames already shifted by the piece
 * offset inside the parent.
 */
interface AudioChild {
  /** Audio clip to connect. */
  clip: Clip;
  /** FCPXML lane number. */
  lane: number;
  /** Child offset from the parent start, in frames. */
  offsetFrames: number;
  /** First source frame the child plays. */
  sourceStart: number;
  /** Source frame after the last frame the child plays. */
  sourceEnd: number;
}

/**
 * One FCPXML resource asset: a unique media file or an offline clip the
 * project references.
 */
interface FcpxmlAsset {
  /** Resource id such as `r2` (`r1` is the format). */
  id: string;
  /** Display name in the media browser. */
  name: string;
  /** Asset URL, empty for an offline clip. */
  src: string;
  /** Longest source frame any clip uses, for the asset duration. */
  frames: number;
  /** Whether the asset carries video. */
  hasVideo: boolean;
  /** Whether the asset carries audio. */
  hasAudio: boolean;
}

/**
 * Escapes one value for an XML attribute (task P7.05): a file or clip
 * name must never close an attribute or start an element.
 *
 * @param value - Raw text.
 * @returns The escaped text.
 */
function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Formats a frame count as an exact rational number of seconds, the form
 * FCPXML timing attributes use, for example `1/30s`, `1001/30000s` or
 * `3s`. Integer frames never become rounded floats, so an NTSC cut stays
 * frame-exact after import.
 *
 * @param frames - Frame count at the timeline rate.
 * @param rate - Timeline rate.
 * @returns The rational seconds text with a trailing `s`.
 */
function secondsText(frames: number, rate: Timeline['rate']): string {
  let numerator = frames * rate.den;
  let denominator = rate.num;
  let first = Math.abs(numerator);
  let second = Math.abs(denominator);
  while (second !== 0) {
    const remainder = first % second;
    first = second;
    second = remainder;
  }
  // The denominator is a positive rate numerator, so the loop ends with
  // their greatest common divisor in `first`.
  const divisor = first;
  numerator /= divisor;
  denominator /= divisor;
  return denominator === 1
    ? `${String(numerator)}s`
    : `${String(numerator)}/${String(denominator)}s`;
}

/**
 * Builds the FCPXML format name of a sequence, for example
 * `FFVideoFormat1080p30` or `FFVideoFormat1080p2997`. Final Cut names a
 * format by its shorter side, so a vertical 1080x1920 reel is still
 * 1080p. The rate code is the frame rate in hundredths with trailing
 * hundredths removed, which is how Final Cut names NTSC formats.
 *
 * @param width - Sequence width in pixels.
 * @param height - Sequence height in pixels.
 * @param rate - Timeline rate.
 * @returns The format display name.
 */
function formatName(width: number, height: number, rate: Timeline['rate']): string {
  const hundredths = Math.round((rate.num / rate.den) * 100);
  const rateCode = hundredths % 100 === 0 ? String(hundredths / 100) : String(hundredths);
  return `FFVideoFormat${String(Math.min(width, height))}p${rateCode}`;
}

/**
 * Builds the media browser name of one clip's asset: the source file
 * stem, or the clip name for a clip without a source path. The stem is
 * what a user recognises in the browser and stays free of the container
 * extension that differs between cameras.
 *
 * @param clip - Clip the asset belongs to.
 * @returns The asset display name.
 */
function assetName(clip: Clip): string {
  const path = clip.sourcePath;
  if (path === undefined) {
    return clip.name;
  }
  const fileName = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
  return fileName.replace(/\.[^.]*$/, '');
}

/**
 * Collects the video spine of a timeline: the first enabled video track
 * flattened in play order. A media clip is a clip entry; a gap, a
 * transition, a disabled clip or an adjustment clip keeps its span as a
 * gap so later clips stay on their measured frames. Transitions
 * straddle a cut and are skipped because their neighbours already cover
 * the same frames.
 *
 * @param timeline - Validated timeline.
 * @returns Spine entries in play order, empty when there is no video track.
 */
function videoSpine(timeline: Timeline): SpineEntry[] {
  const videoTrack = enabledTimelineTracks(timeline).find((track) => track.kind === 'Video');
  if (videoTrack === undefined) {
    return [];
  }
  const flattened = flatten(videoTrack);
  const entries: SpineEntry[] = [];
  for (const child of flattened.children) {
    if (child.type === 'Transition') {
      continue;
    }
    const placed = rangeOf(flattened, child);
    const span = {
      recordStart: Number(placed.start),
      recordEnd: Number(placed.end),
    };
    if (child.type === 'Clip' && child.kind === 'media' && child.enabled) {
      entries.push({ ...span, clip: child });
    } else {
      entries.push(span);
    }
  }
  return entries;
}

/**
 * Collects every enabled media clip of every enabled audio track, with
 * its record span and lane, so the writer can attach it under the video
 * parents that cover the same frames.
 *
 * @param timeline - Validated timeline.
 * @returns Audio pieces in track and play order.
 */
function audioPieces(timeline: Timeline): AudioPiece[] {
  const pieces: AudioPiece[] = [];
  let lane = -1;
  for (const track of enabledTimelineTracks(timeline)) {
    if (track.kind !== 'Audio') {
      continue;
    }
    const flattened = flatten(track);
    for (const child of flattened.children) {
      if (child.type !== 'Clip' || child.kind !== 'media' || !child.enabled) {
        continue;
      }
      const placed = rangeOf(flattened, child);
      pieces.push({
        clip: child,
        recordStart: Number(placed.start),
        recordEnd: Number(placed.end),
        lane,
      });
    }
    lane -= 1;
  }
  return pieces;
}

/**
 * One spine entry with the audio children connected under it.
 */
interface SpineItem {
  /** Spine entry the project renders at this position. */
  entry: SpineEntry;
  /** Connected audio children in play order. */
  children: AudioChild[];
}

/**
 * Attaches every audio piece to the spine: the piece splits at the
 * start of each video clip it crosses, and each part hangs under that
 * video clip with its own source offset, so a split audio clip still
 * plays its own source frames. The last part may run past its parent
 * when the audio outlasts the last video clip, which FCPXML allows for
 * a connected item; an audio piece that crosses no video clip (an
 * audio-only cut or audio over a gap) attaches to the spine entry it
 * starts in. The spine always covers the audio end because the writer
 * appends a trailing gap first.
 *
 * @param pieces - Audio pieces in track and play order.
 * @param entries - Spine entries, including any trailing gap.
 * @returns Each spine entry with its connected audio children.
 */
function attachAudio(pieces: readonly AudioPiece[], entries: readonly SpineEntry[]): SpineItem[] {
  const children: AudioChild[][] = entries.map(() => []);
  for (const piece of pieces) {
    const starts = new Set<number>([piece.recordStart]);
    for (const entry of entries) {
      if (
        entry.clip !== undefined &&
        entry.recordStart > piece.recordStart &&
        entry.recordStart < piece.recordEnd
      ) {
        starts.add(entry.recordStart);
      }
    }
    const boundaries = [...starts].sort((first, second) => first - second);
    boundaries.forEach((partStart, boundaryIndex) => {
      const partEnd = boundaries[boundaryIndex + 1] ?? piece.recordEnd;
      // A part starts in the video clip it crosses; when no video clip
      // covers that frame the spine entry there (a gap) is its parent.
      let entryIndex = entries.findIndex(
        (entry) =>
          entry.clip !== undefined && entry.recordStart <= partStart && partStart < entry.recordEnd,
      );
      if (entryIndex === -1) {
        entryIndex = entries.findIndex(
          (entry) => entry.recordStart <= partStart && partStart < entry.recordEnd,
        );
      }
      const entry = entries[entryIndex];
      const entryChildren = children[entryIndex];
      // The spine covers every audio frame (the caller appends a trailing
      // gap first), so a missing entry would mean an internal invariant
      // broke; refuse the export instead of guessing a parent.
      if (entry === undefined || entryChildren === undefined) {
        throw interchangeWriteError(
          'An audio segment does not fit under any video segment in the FCPXML spine.',
          'Export the cut-only subset again after checking the audio track, or export OTIO instead.',
          { format: 'fcpxml', clip: piece.clip.name },
        );
      }
      const sourceStart = Number(piece.clip.sourceRange.start) + (partStart - piece.recordStart);
      entryChildren.push({
        clip: piece.clip,
        lane: piece.lane,
        offsetFrames: partStart - entry.recordStart,
        sourceStart,
        sourceEnd: sourceStart + (partEnd - partStart),
      });
    });
  }
  return entries.map((entry, index) => {
    const entryChildren = children[index];
    if (entryChildren === undefined) {
      throw interchangeWriteError(
        'An audio segment does not fit under any video segment in the FCPXML spine.',
        'Export the cut-only subset again after checking the audio track, or export OTIO instead.',
        { format: 'fcpxml' },
      );
    }
    return { entry, children: entryChildren };
  });
}

/**
 * Builds the dedupe key of one clip's asset: its source path, or its
 * clip name for a clip without a source path.
 *
 * @param clip - Clip to key.
 * @returns The asset key.
 */
function assetKey(clip: Clip): string {
  const path = clip.sourcePath;
  return path === undefined ? `offline:${clip.name}` : `path:${path}`;
}

/**
 * Collects the unique assets of a spine and its audio pieces in first
 * use order: one per source path, or one per offline clip name. Ids are
 * `r2`, `r3`, ... because `r1` is the sequence format.
 *
 * @param items - Spine items with their connected audio children.
 * @param mediaUrl - Maps a source path to its asset URL.
 * @returns Assets by media key, in id order.
 */
function collectAssets(
  items: readonly SpineItem[],
  mediaUrl: (path: string) => string,
): Map<string, FcpxmlAsset> {
  const assets = new Map<string, FcpxmlAsset>();
  const addClip = (clip: Clip, role: 'video' | 'audio'): void => {
    const path = clip.sourcePath;
    const key = assetKey(clip);
    const existing = assets.get(key);
    const frames = Number(clip.sourceRange.end);
    if (existing !== undefined) {
      existing.frames = Math.max(existing.frames, frames);
      if (role === 'video') {
        existing.hasVideo = true;
      } else {
        existing.hasAudio = true;
      }
      return;
    }
    assets.set(key, {
      id: `r${String(assets.size + 2)}`,
      name: assetName(clip),
      src: path === undefined ? '' : mediaUrl(path),
      frames,
      hasVideo: role === 'video',
      hasAudio: role === 'audio',
    });
  };
  for (const item of items) {
    if (item.entry.clip !== undefined) {
      addClip(item.entry.clip, 'video');
    }
    for (const child of item.children) {
      addClip(child.clip, 'audio');
    }
  }
  return assets;
}

/**
 * Writes a timeline as FCPXML 1.8 for the cut-only subset (task P7.05):
 * one video project with a spine of clips and gaps, exact rational times
 * in frames, connected audio under the video parents it plays with, and
 * resources for every source. Transitions, disabled clips, adjustment
 * clips, retiming, effects and generators are left out; callers warn
 * about them with the dropped-features list. The output is deterministic
 * for a given timeline and refuses an invalid timeline or an unusable
 * frame size instead of writing a file the DTD rejects.
 *
 * @param timeline - Timeline to write.
 * @param options - Frame size and media URL mapping.
 * @returns The FCPXML text, ending with a newline.
 * @throws {CutwrightError} CR-E4102 when the timeline is invalid.
 * @throws {CutwrightError} CR-E8301 when the frame size is not a positive
 *   whole pixel count.
 */
export function writeFcpxml(timeline: Timeline, options: FcpxmlOptions = {}): string {
  const width = options.width ?? 1080;
  const height = options.height ?? 1920;
  if (!Number.isInteger(width) || width <= 0) {
    throw interchangeWriteError(
      `FCPXML frame width must be a positive whole number of pixels; got ${String(width)}.`,
      'Pass the preset format width, such as 1080, and try again.',
      { format: 'fcpxml', width },
    );
  }
  if (!Number.isInteger(height) || height <= 0) {
    throw interchangeWriteError(
      `FCPXML frame height must be a positive whole number of pixels; got ${String(height)}.`,
      'Pass the preset format height, such as 1920, and try again.',
      { format: 'fcpxml', height },
    );
  }
  assertValidTimeline(timeline);
  const rate = timeline.rate;
  const time = (frames: number): string => secondsText(frames, rate);
  const entries = videoSpine(timeline);
  const pieces = audioPieces(timeline);
  const videoEnd = entries.at(-1)?.recordEnd ?? 0;
  const audioEnd = pieces.reduce((longest, piece) => Math.max(longest, piece.recordEnd), 0);
  // A cut-only FCPXML keeps every audio frame: audio past the last video
  // clip gets a trailing gap parent, and an audio-only timeline gets one
  // gap covering the whole cut.
  if (entries.length === 0 && audioEnd > 0) {
    entries.push({ recordStart: 0, recordEnd: audioEnd });
  } else if (audioEnd > videoEnd) {
    entries.push({ recordStart: videoEnd, recordEnd: audioEnd });
  }
  const items = attachAudio(pieces, entries);
  const mediaUrl = options.mediaUrl ?? ((path: string): string => path);
  const assets = collectAssets(items, mediaUrl);
  const assetIdFor = (clip: Clip): string => {
    // Every rendered clip was added to the asset list in pass one above, so
    // a missing asset would mean an internal invariant broke.
    const asset = assets.get(assetKey(clip));
    if (asset === undefined) {
      throw interchangeWriteError(
        `Segment "${clip.name}" has no FCPXML asset to reference.`,
        'Export the cut-only subset again, or export OTIO instead.',
        { format: 'fcpxml', clip: clip.name },
      );
    }
    return asset.id;
  };
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE fcpxml>',
    '<fcpxml version="1.8">',
    '  <resources>',
    `    <format id="r1" name="${formatName(width, height, rate)}" frameDuration="${time(1)}" width="${String(width)}" height="${String(height)}"/>`,
  ];
  for (const asset of assets.values()) {
    const hasVideo = asset.hasVideo ? '1' : '0';
    const hasAudio = asset.hasAudio ? '1' : '0';
    lines.push(
      `    <asset id="${asset.id}" name="${escapeXml(asset.name)}" src="${escapeXml(asset.src)}" start="0s" duration="${time(asset.frames)}" hasVideo="${hasVideo}" hasAudio="${hasAudio}" format="r1"/>`,
    );
  }
  lines.push('  </resources>', '  <library>');
  const title = escapeXml(timeline.name);
  lines.push(`    <event name="${title}">`, `      <project name="${title}">`);
  lines.push(
    `        <sequence format="r1" duration="${time(duration(timeline))}" tcStart="0s" tcFormat="NDF" audioLayout="stereo" audioRate="48k">`,
  );
  lines.push('          <spine>');
  for (const item of items) {
    const { entry, children } = item;
    const offset = time(entry.recordStart);
    const span = time(entry.recordEnd - entry.recordStart);
    if (entry.clip !== undefined) {
      const clip = entry.clip;
      const assetId = assetIdFor(clip);
      lines.push(
        `            <clip offset="${offset}" name="${escapeXml(clip.name)}" start="${time(Number(clip.sourceRange.start))}" duration="${span}" tcFormat="NDF" srcEnable="video" audioRole="dialogue">`,
      );
      lines.push(
        `              <video ref="${assetId}" offset="0s" duration="${span}" start="${time(Number(clip.sourceRange.start))}"/>`,
      );
      for (const child of children) {
        const childOffset = time(child.offsetFrames);
        const childSpan = time(child.sourceEnd - child.sourceStart);
        lines.push(
          `              <audio lane="${String(child.lane)}" offset="${childOffset}" name="${escapeXml(child.clip.name)}" ref="${assetIdFor(child.clip)}" start="${time(child.sourceStart)}" duration="${childSpan}" tcFormat="NDF" srcEnable="audio" audioRole="dialogue"/>`,
        );
      }
      lines.push('            </clip>');
      continue;
    }
    if (children.length === 0) {
      lines.push(
        `            <gap name="Gap" offset="${offset}" start="3600s" duration="${span}"/>`,
      );
      continue;
    }
    lines.push(`            <gap name="Gap" offset="${offset}" start="3600s" duration="${span}">`);
    for (const child of children) {
      lines.push(
        `              <audio lane="${String(child.lane)}" offset="${time(child.offsetFrames)}" name="${escapeXml(child.clip.name)}" ref="${assetIdFor(child.clip)}" start="${time(child.sourceStart)}" duration="${time(child.sourceEnd - child.sourceStart)}" tcFormat="NDF" srcEnable="audio" audioRole="dialogue"/>`,
      );
    }
    lines.push('            </gap>');
  }
  lines.push('          </spine>', '        </sequence>', '      </project>', '    </event>');
  lines.push('  </library>', '</fcpxml>');
  return `${lines.join('\n')}\n`;
}
