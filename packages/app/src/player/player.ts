import { formatNumber, languageLocale } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';
import { translatePlayer } from './messages.js';
import { clampFrame, frameToSeconds, normalizeFrameRange } from './rate.js';
import type { EditRate, FrameSelection } from './types.js';

/**
 * The pure proxy player state (task P10.04, split a): the current
 * frame at the edit rate, play and pause, one-frame stepping, the
 * range selection with its start and end set from the playhead, and
 * range playback that loops or stops at the exclusive end. The
 * React player (`./Player.tsx`) renders this state and syncs it
 * with the video element clock; seconds never enter the state.
 */

/**
 * One safe-zone guide overlaid on the picture: action-safe keeps
 * motion inside 93% of the frame and title-safe keeps text inside
 * 90%, so captions and cards never sit where overscan crops them.
 */
export interface SafeZoneGuide {
  /** Which guide this is. */
  kind: 'action-safe' | 'title-safe';
  /** Inset from each frame edge, as a percentage of the frame size. */
  insetPercent: number;
}

/**
 * The two safe-zone guides, outermost (action) first.
 */
export const SAFE_ZONE_GUIDES: readonly SafeZoneGuide[] = [
  { kind: 'action-safe', insetPercent: 3.5 },
  { kind: 'title-safe', insetPercent: 5 },
];

/**
 * The player state one viewer sees for one edit draft.
 */
export interface PlayerState {
  rate: EditRate;
  totalFrames: number;
  currentFrame: number;
  playing: boolean;
  selection: FrameSelection | undefined;
  loopSelection: boolean;
  showSafeZones: boolean;
}

/**
 * Input for {@link createPlayerState}.
 */
export interface CreatePlayerStateInput {
  rate: EditRate;
  totalFrames: number;
  currentFrame?: number;
  selection?: FrameSelection | undefined;
  loopSelection?: boolean;
  showSafeZones?: boolean;
  playing?: boolean;
}

/**
 * Builds the initial player state, clamping the frame and the
 * selection into the timeline so a stale caller value can never put
 * the playhead outside the edit.
 *
 * @param input - Rate, length and initial position.
 * @returns The initial state.
 */
export function createPlayerState(input: CreatePlayerStateInput): PlayerState {
  const totalFrames = Number.isFinite(input.totalFrames)
    ? Math.max(0, Math.trunc(input.totalFrames))
    : 0;
  return {
    rate: input.rate,
    totalFrames,
    currentFrame: clampFrame(input.currentFrame ?? 0, totalFrames),
    playing: input.playing ?? false,
    selection:
      input.selection === undefined
        ? undefined
        : normalizeFrameRange(input.selection.start, input.selection.end, totalFrames),
    loopSelection: input.loopSelection ?? false,
    showSafeZones: input.showSafeZones ?? false,
  };
}

/**
 * What can happen to the player state: transport moves, range edits
 * and property syncs from the caller.
 */
export type PlayerAction =
  | { type: 'seek'; frame: number }
  | { type: 'step'; delta: number }
  | { type: 'play' }
  | { type: 'pause' }
  | { type: 'togglePlay' }
  | { type: 'playbackFrame'; frame: number; playing: boolean }
  | { type: 'setIn' }
  | { type: 'setOut' }
  | { type: 'setSelection'; selection: FrameSelection | undefined }
  | { type: 'clearSelection' }
  | { type: 'setLoopSelection'; loopSelection: boolean }
  | { type: 'setShowSafeZones'; showSafeZones: boolean }
  | { type: 'setRate'; rate: EditRate }
  | { type: 'setTotalFrames'; totalFrames: number };

/**
 * The selection after setting its start at the playhead. Without a
 * selection the start alone makes a one-frame range; a start at or
 * past the current end widens the end by one frame instead of
 * inverting the range, so the selection is never empty. Exported so
 * the timeline keyboard handler reuses this one rule (task P10.10
 * fix round) instead of keeping a copy that can drift from it.
 *
 * @param state - Playhead, length and current selection.
 * @returns The next selection, or undefined on an empty timeline.
 */
export function selectionWithStartAtPlayhead(
  state: Pick<PlayerState, 'currentFrame' | 'selection' | 'totalFrames'>,
): FrameSelection | undefined {
  if (state.totalFrames <= 0) {
    return undefined;
  }
  const { currentFrame, selection, totalFrames } = state;
  if (selection === undefined || currentFrame >= selection.end) {
    return normalizeFrameRange(currentFrame, currentFrame + 1, totalFrames);
  }
  return { start: currentFrame, end: selection.end };
}

/**
 * The selection after setting its end (exclusive) just after the
 * playhead frame, mirroring {@link selectionWithStartAtPlayhead}.
 *
 * @param state - Playhead, length and current selection.
 * @returns The next selection, or undefined on an empty timeline.
 */
export function selectionWithEndAtPlayhead(
  state: Pick<PlayerState, 'currentFrame' | 'selection' | 'totalFrames'>,
): FrameSelection | undefined {
  if (state.totalFrames <= 0) {
    return undefined;
  }
  const { currentFrame, selection, totalFrames } = state;
  const end = currentFrame + 1;
  if (selection === undefined || end <= selection.start) {
    return normalizeFrameRange(currentFrame, end, totalFrames);
  }
  return normalizeFrameRange(selection.start, end, totalFrames);
}

/**
 * Advances the player state. No-op actions return the same state
 * reference, so React effects syncing caller props cannot loop.
 *
 * @param state - The current state.
 * @param action - The action to apply.
 * @returns The next state.
 */
export function playerReducer(state: PlayerState, action: PlayerAction): PlayerState {
  switch (action.type) {
    case 'seek': {
      const frame = clampFrame(action.frame, state.totalFrames);
      return frame === state.currentFrame ? state : { ...state, currentFrame: frame };
    }
    case 'step': {
      if (!Number.isFinite(action.delta)) {
        return state;
      }
      const frame = clampFrame(state.currentFrame + Math.trunc(action.delta), state.totalFrames);
      // Stepping pauses: the one point of a step is to hold the exact
      // frame still for inspection.
      return frame === state.currentFrame && !state.playing
        ? state
        : { ...state, currentFrame: frame, playing: false };
    }
    case 'play':
      return state.playing || state.totalFrames <= 0 ? state : { ...state, playing: true };
    case 'pause':
      return state.playing ? { ...state, playing: false } : state;
    case 'togglePlay':
      return state.totalFrames <= 0 ? state : { ...state, playing: !state.playing };
    case 'playbackFrame': {
      const frame = clampFrame(action.frame, state.totalFrames);
      return frame === state.currentFrame && action.playing === state.playing
        ? state
        : { ...state, currentFrame: frame, playing: action.playing };
    }
    case 'setIn': {
      const selection = selectionWithStartAtPlayhead(state);
      return selectionMatches(state.selection, selection) ? state : { ...state, selection };
    }
    case 'setOut': {
      const selection = selectionWithEndAtPlayhead(state);
      return selectionMatches(state.selection, selection) ? state : { ...state, selection };
    }
    case 'setSelection': {
      const selection =
        action.selection === undefined
          ? undefined
          : normalizeFrameRange(action.selection.start, action.selection.end, state.totalFrames);
      return selectionMatches(state.selection, selection) ? state : { ...state, selection };
    }
    case 'clearSelection':
      return state.selection === undefined ? state : { ...state, selection: undefined };
    case 'setLoopSelection':
      return action.loopSelection === state.loopSelection
        ? state
        : { ...state, loopSelection: action.loopSelection };
    case 'setShowSafeZones':
      return action.showSafeZones === state.showSafeZones
        ? state
        : { ...state, showSafeZones: action.showSafeZones };
    case 'setRate':
      return action.rate.num === state.rate.num && action.rate.den === state.rate.den
        ? state
        : { ...state, rate: action.rate };
    case 'setTotalFrames': {
      const totalFrames = Number.isFinite(action.totalFrames)
        ? Math.max(0, Math.trunc(action.totalFrames))
        : 0;
      const selection =
        state.selection === undefined
          ? undefined
          : normalizeFrameRange(state.selection.start, state.selection.end, totalFrames);
      const currentFrame = clampFrame(state.currentFrame, totalFrames);
      return totalFrames === state.totalFrames &&
        currentFrame === state.currentFrame &&
        selectionMatches(state.selection, selection)
        ? state
        : {
            ...state,
            totalFrames,
            currentFrame,
            selection,
            playing: totalFrames > 0 && state.playing,
          };
    }
  }
}

/**
 * Whether two selections hold the same frames.
 *
 * @param first - One selection.
 * @param second - The other selection.
 * @returns True when both are undefined or cover the same frames.
 */
function selectionMatches(
  first: FrameSelection | undefined,
  second: FrameSelection | undefined,
): boolean {
  if (first === undefined || second === undefined) {
    return first === second;
  }
  return first.start === second.start && first.end === second.end;
}

/**
 * Resolves where range playback goes when the video clock arrives
 * at `frame`: inside the span it keeps playing; at the exclusive
 * end it loops to the start when looping, else stops on the last
 * selected frame; with no span it stops on the last timeline frame.
 * Paused playback is left alone. A span ending at the timeline end
 * resolves at the last frame: clamping hides arrival at the
 * exclusive end (frame `totalFrames` reads as the last frame), so
 * that case loops or stops there instead of falling through to the
 * last-frame stop and never looping.
 *
 * @param state - The player state, including its playing flag.
 * @param frame - The frame the clock reached.
 * @returns The frame to show and whether playback continues.
 */
export function resolvePlaybackFrame(
  state: PlayerState,
  frame: number,
): { frame: number; playing: boolean } {
  const clamped = clampFrame(frame, state.totalFrames);
  if (!state.playing || state.totalFrames <= 0) {
    return { frame: clamped, playing: false };
  }
  if (state.selection !== undefined) {
    const { selection } = state;
    // A selection ending at the timeline end reaches its exclusive
    // end on the clamped last frame, before the last-frame stop.
    const reachedSelectionEnd =
      clamped >= selection.end ||
      (selection.end === state.totalFrames && clamped >= state.totalFrames - 1);
    if (reachedSelectionEnd) {
      return state.loopSelection
        ? { frame: selection.start, playing: true }
        : { frame: Math.max(selection.start, selection.end - 1), playing: false };
    }
  }
  if (clamped >= state.totalFrames - 1) {
    return { frame: state.totalFrames - 1, playing: false };
  }
  return { frame: clamped, playing: true };
}

/**
 * The current frame in words for the language: `Frame 120` in
 * English, Persian digits for Persian (constitution C8).
 *
 * @param frame - The frame.
 * @param language - The language to write in.
 * @returns The label.
 */
export function frameLabel(frame: number, language: AppLanguage): string {
  return translatePlayer(language, 'player.frameNow', {
    frame: formatNumber(frame, language),
  });
}

/**
 * A selection in words for the language.
 *
 * @param selection - The selected frames.
 * @param language - The language to write in.
 * @returns The label.
 */
export function playerRangeLabel(selection: FrameSelection, language: AppLanguage): string {
  return translatePlayer(language, 'player.rangeSet', {
    start: formatNumber(selection.start, language),
    end: formatNumber(selection.end, language),
  });
}

/**
 * The playhead position in seconds for a human-facing readout, to
 * three decimals: seconds appear only here, at the edge.
 *
 * @param frame - The frame.
 * @param rate - The edit rate.
 * @param language - The language to write in.
 * @returns The label, or an empty string for an invalid frame.
 */
export function secondsLabel(frame: number, rate: EditRate, language: AppLanguage): string {
  const seconds = frameToSeconds(frame, rate);
  if (seconds === undefined) {
    return '';
  }
  const formatted = new Intl.NumberFormat(languageLocale(language), {
    minimumFractionDigits: 3,
    maximumFractionDigits: 3,
    useGrouping: false,
  }).format(seconds);
  return translatePlayer(language, 'player.seconds', { seconds: formatted });
}

/**
 * The fixed three-decimal seconds text an edge frame holds in the
 * range inputs (Latin digits, because the input is machine-edited):
 * frame 120 at 30 fps reads `4.000`.
 *
 * @param frame - The frame.
 * @param rate - The edit rate.
 * @returns The input text, or an empty string when invalid.
 */
export function secondsInputText(frame: number, rate: EditRate): string {
  const seconds = frameToSeconds(frame, rate);
  return seconds === undefined ? '' : seconds.toFixed(3);
}

/**
 * The fields of a keyboard event the player shortcut map reads,
 * structural so tests and the player handler share one shape.
 */
export interface PlayerKeyEventLike {
  key: string;
  shiftKey?: boolean | undefined;
  ctrlKey?: boolean | undefined;
  metaKey?: boolean | undefined;
  altKey?: boolean | undefined;
  repeat?: boolean | undefined;
  /** True when a text field, textarea, select or editable element has focus. */
  targetIsField?: boolean | undefined;
}

/**
 * One player shortcut the component acts on.
 */
export type PlayerShortcut =
  | 'togglePlay'
  | 'stepBack'
  | 'stepForward'
  | 'stepBackLarge'
  | 'stepForwardLarge'
  | 'setIn'
  | 'setOut';

/**
 * Maps a keyboard event to a player shortcut: Space toggles
 * playback, arrow keys step one frame (ten with Shift), and `I` and
 * `O` set the range start and end at the playhead. Nothing fires
 * while a field has focus, a key repeats, or a modifier is held, so
 * typing a note never moves the playhead by accident.
 *
 * @param event - The key event fields.
 * @returns The shortcut, or undefined when the key is not one.
 */
export function playerShortcutForKey(event: PlayerKeyEventLike): PlayerShortcut | undefined {
  if (
    event.targetIsField === true ||
    event.repeat === true ||
    event.ctrlKey === true ||
    event.metaKey === true ||
    event.altKey === true
  ) {
    return undefined;
  }
  if (event.key === ' ' || event.key === 'Spacebar') {
    return 'togglePlay';
  }
  if (event.key === 'ArrowRight') {
    return event.shiftKey === true ? 'stepForwardLarge' : 'stepForward';
  }
  if (event.key === 'ArrowLeft') {
    return event.shiftKey === true ? 'stepBackLarge' : 'stepBack';
  }
  const letter = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  if (letter === 'i') {
    return 'setIn';
  }
  if (letter === 'o') {
    return 'setOut';
  }
  return undefined;
}
