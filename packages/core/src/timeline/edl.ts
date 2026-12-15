import { CutroomError, finding } from '../findings.js';
import { assertValidTimeline } from './validate.js';
import { flatten, rangeOf } from './ops.js';
import type { Clip, Stack, Timeline, Track, TrackChild } from './model.js';

/**
 * Finding code for a timeline the requested interchange format cannot
 * carry (task P7.05): an EDL with more than 999 events, an FCPXML frame
 * size that is not a positive whole pixel count, or no segments to
 * export. Registered by P7.05.
 */
export const INTERCHANGE_WRITE_CODE = 'CR-E8301' as const;

/**
 * The kinds of timeline content a cut-only interchange file drops (task
 * P7.05). The names are the user-facing feature words; each kind maps to
 * one warning code in the interchange command.
 */
export type DroppedFeatureKind = 'effects' | 'retiming' | 'adjustment-clips' | 'generators';

/**
 * One piece of timeline content a cut-only export leaves out (task
 * P7.05): what kind of feature it is, the clip or cue name a user can
 * find again, and the track and detail when the timeline carries them.
 */
export interface DroppedFeature {
  /** Feature kind the export cannot carry. */
  kind: DroppedFeatureKind;
  /** Clip, transition or cue name a user can find again. */
  name: string;
  /** Track name the content sits on, when the timeline names one. */
  track?: string;
  /** Extra detail such as the OTIO transition type. */
  detail?: string;
}

/**
 * Builds the registered error every interchange refusal throws.
 *
 * @param message - One sentence naming what the format cannot carry.
 * @param hint - One sentence saying what to do instead.
 * @param data - Machine-readable detail for the finding.
 * @returns The error to throw.
 */
export function interchangeWriteError(
  message: string,
  hint: string,
  data: Record<string, unknown>,
): CutroomError {
  return new CutroomError(
    finding(INTERCHANGE_WRITE_CODE, {
      message,
      hint,
      data,
    }),
  );
}

/**
 * Lists every enabled track of a timeline in document order, recursing
 * into nested stacks. Both cut-only writers (task P7.05) use this one
 * walk so EDL and FCPXML never disagree about which tracks play.
 *
 * @param timeline - Timeline to list tracks of.
 * @returns The enabled tracks, video and audio in document order.
 */
export function enabledTimelineTracks(timeline: Timeline): Track[] {
  const tracks: Track[] = [];
  const walkStack = (stack: Stack): void => {
    for (const child of stack.children) {
      if (child.type === 'Track') {
        if (child.enabled) {
          tracks.push(child);
        }
      } else {
        walkStack(child);
      }
    }
  };
  walkStack(timeline.tracks);
  return tracks;
}

/**
 * Reads one runtime field from a clip as unknown data, because guarded
 * access tests shapes a validated Cutroom timeline never carries yet
 * (rounded corners are not in the P7.05 model).
 *
 * @param clip - Clip to read.
 * @param key - Field name to read.
 * @returns The field value, or undefined when absent.
 */
function runtimeField(clip: Clip, key: string): unknown {
  return (clip as unknown as Record<string, unknown>)[key];
}

/**
 * Collects the features a cut-only interchange export drops from a
 * timeline (task P7.05): transitions are effects, adjustment clips are
 * adjustment clips, a runtime effect list or speed change is an effect
 * or retiming, and a generator clip is a generator. The collector never
 * validates or mutates the timeline: the exporters validate it first, so
 * a caller can inspect literal data without a throw here.
 *
 * @param timeline - Timeline to inspect.
 * @returns Every dropped feature in document order.
 */
export function collectDroppedFeatures(timeline: Timeline): DroppedFeature[] {
  const dropped: DroppedFeature[] = [];
  const inspectChild = (child: TrackChild, trackName: string): void => {
    if (child.type === 'Stack') {
      inspectStack(child);
      return;
    }
    if (child.type === 'Transition') {
      dropped.push({
        kind: 'effects',
        name: child.name,
        track: trackName,
        detail: child.transitionType,
      });
      return;
    }
    if (child.type !== 'Clip') {
      return;
    }
    if (child.kind === 'adjustment') {
      dropped.push({ kind: 'adjustment-clips', name: child.name, track: trackName });
      return;
    }
    if (runtimeField(child, 'kind') === 'generator') {
      dropped.push({ kind: 'generators', name: child.name, track: trackName });
      return;
    }
    const effects = runtimeField(child, 'effects');
    if (Array.isArray(effects) && effects.length > 0) {
      dropped.push({ kind: 'effects', name: child.name, track: trackName });
    }
    const speed = runtimeField(child, 'speed');
    const timeScalar = runtimeField(child, 'timeScalar');
    if (typeof speed === 'number' || typeof timeScalar === 'number') {
      dropped.push({ kind: 'retiming', name: child.name, track: trackName });
    }
  };
  const inspectTrack = (track: Track): void => {
    for (const child of track.children) {
      inspectChild(child, track.name);
    }
  };
  const inspectStack = (stack: Stack): void => {
    for (const child of stack.children) {
      if (child.type === 'Track') {
        inspectTrack(child);
      } else {
        inspectStack(child);
      }
    }
  };
  inspectStack(timeline.tracks);
  return dropped;
}

/**
 * One clip event of a CMX 3600 EDL: its source span and record span in
 * frames, the reel name, and the track position used to order it.
 */
interface EdlEvent {
  /** Clip the event came from. */
  clip: Clip;
  /** `V` for a video event, `AA` for an audio event. */
  label: 'V' | 'AA';
  /** First source frame the event uses. */
  sourceStart: number;
  /** Source frame after the last frame the event uses. */
  sourceEnd: number;
  /** First record frame on the timeline. */
  recordStart: number;
  /** Record frame after the last frame on the timeline. */
  recordEnd: number;
}

/**
 * Counts the nominal frames per second a non-drop timecode counts at:
 * the timeline rate rounded to whole frames, so NTSC 30000/1001 counts
 * 30 frames per timecode second (task P7.05).
 *
 * @param rate - Timeline rate.
 * @returns Nominal whole frames per second, at least 1.
 */
function nominalFps(rate: Timeline['rate']): number {
  return Math.max(1, Math.round(rate.num / rate.den));
}

/**
 * Formats one frame number as a non-drop `HH:MM:SS:FF` CMX timecode.
 *
 * @param frames - Frame number at the timeline rate.
 * @param fps - Nominal frames per second the timecode counts.
 * @returns The timecode text.
 */
function timecode(frames: number, fps: number): string {
  const totalSeconds = Math.floor(frames / fps);
  const framePart = frames % fps;
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}:${pad(framePart)}`;
}

/**
 * Builds the eight-character CMX reel name of a clip: the source file
 * stem uppercased and reduced to `A-Z`, `0-9` and `_`, or the clip name
 * when the clip has no media. `AX` is the CMX spelling for an unknown
 * reel, used when nothing usable survives.
 *
 * @param clip - Clip to name.
 * @returns The reel name, at most 8 characters.
 */
function reelName(clip: Clip): string {
  const path = clip.sourcePath;
  let source = clip.name;
  if (path !== undefined) {
    const fileName = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1);
    source = fileName.replace(/\.[^.]*$/, '');
  }
  const sanitised = source
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 8);
  return sanitised === '' ? 'AX' : sanitised;
}

/**
 * Builds the human title line of an EDL: whitespace collapsed to single
 * spaces so a multiline title cannot break the line-oriented format.
 *
 * @param name - Timeline name.
 * @returns The title text, or `Untitled` when blank.
 */
function edlTitle(name: string): string {
  const collapsed = name.replace(/\s+/g, ' ').trim();
  return collapsed === '' ? 'Untitled' : collapsed;
}

/**
 * Collects every video and audio clip event of a timeline in record
 * order, placing each child with the core timeline placement so EDL
 * timecodes agree with the OTIO and FCPXML writers. Transitions straddle
 * a cut instead of adding time, gaps and disabled clips emit no event,
 * and adjustment clips drop out of a cut-only EDL.
 *
 * @param timeline - Validated timeline to collect events from.
 * @returns The events sorted by record start, video before audio.
 */
function collectEdlEvents(timeline: Timeline): EdlEvent[] {
  const events: EdlEvent[] = [];
  for (const track of enabledTimelineTracks(timeline)) {
    const flattened = flatten(track);
    const label: EdlEvent['label'] = track.kind === 'Audio' ? 'AA' : 'V';
    for (const child of flattened.children) {
      if (child.type === 'Transition') {
        continue;
      }
      const placed = rangeOf(flattened, child);
      if (child.type !== 'Clip' || child.kind !== 'media' || !child.enabled) {
        continue;
      }
      events.push({
        clip: child,
        label,
        sourceStart: Number(child.sourceRange.start),
        sourceEnd: Number(child.sourceRange.end),
        recordStart: Number(placed.start),
        recordEnd: Number(placed.end),
      });
    }
  }
  const labelRank = (label: EdlEvent['label']): number => (label === 'V' ? 0 : 1);
  events.sort(
    (first, second) =>
      first.recordStart - second.recordStart || labelRank(first.label) - labelRank(second.label),
  );
  return events;
}

/**
 * Writes a timeline as a CMX 3600 EDL for the cut-only subset (task
 * P7.05): one video or audio event per media clip with frame-exact
 * non-drop source and record timecodes, a comment naming the clip, and
 * the source file when the clip carries one. Gaps, transitions, disabled
 * clips and adjustment clips emit no events. The output is deterministic
 * for a given timeline and refuses an invalid timeline with its first
 * validation finding instead of writing a half-valid file.
 *
 * @param timeline - Timeline to write.
 * @returns The EDL text, ending with a newline.
 * @throws {CutroomError} CR-E4102 when the timeline is invalid.
 * @throws {CutroomError} CR-E8301 when the timeline has more than 999
 *   events, because CMX 3600 numbers events with three digits.
 */
export function writeEdl(timeline: Timeline): string {
  assertValidTimeline(timeline);
  const events = collectEdlEvents(timeline);
  if (events.length > 999) {
    throw interchangeWriteError(
      `The timeline has ${String(events.length)} clip events, but a CMX 3600 EDL numbers at most 999.`,
      'Split the cut into reels, or export FCPXML or OTIO instead of EDL.',
      { format: 'edl', events: events.length, limit: 999 },
    );
  }
  const fps = nominalFps(timeline.rate);
  const lines: string[] = [`TITLE: ${edlTitle(timeline.name)}`, 'FCM: NON-DROP FRAME', ''];
  events.forEach((event, index) => {
    const number = String(index + 1).padStart(3, '0');
    const sourceIn = timecode(event.sourceStart, fps);
    const sourceOut = timecode(event.sourceEnd, fps);
    const recordIn = timecode(event.recordStart, fps);
    const recordOut = timecode(event.recordEnd, fps);
    lines.push(
      `${number}  ${reelName(event.clip).padEnd(8)} ${event.label.padEnd(5)} ${'C'.padEnd(8)} ${sourceIn} ${sourceOut} ${recordIn} ${recordOut}`,
    );
    lines.push(`* FROM CLIP NAME: ${event.clip.name}`);
    if (event.clip.sourcePath !== undefined) {
      lines.push(`* SOURCE FILE: ${event.clip.sourcePath}`);
    }
  });
  return `${lines.join('\n')}\n`;
}
