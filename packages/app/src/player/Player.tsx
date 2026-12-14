import { useEffect, useReducer, useRef, useState } from 'react';

import type { AppLanguage } from '../i18n/messages.js';
import { safeZoneMessageKey, translatePlayer } from './messages.js';
import type { PlayerMessageKey } from './messages.js';
import {
  createPlayerState,
  frameLabel,
  playerRangeLabel,
  playerReducer,
  playerShortcutForKey,
  resolvePlaybackFrame,
  secondsInputText,
  secondsLabel,
  SAFE_ZONE_GUIDES,
} from './player.js';
import type { PlayerAction, PlayerState } from './player.js';
import { frameToSeconds, rangeFromSeconds, secondsToFrame } from './rate.js';
import type { EditRate, FrameSelection } from './types.js';

/**
 * The frame-accurate proxy player (task P10.04, split a): a video
 * surface with safe-zone guides, transport controls that step one
 * frame at a time, play and pause, range start and end set from the
 * playhead or typed in seconds at the edge, and range playback that
 * loops or stops at the exclusive end. The video element clock is
 * the only seconds source; every state change converts it to an
 * integer frame at the edit rate before it can move anything.
 *
 * The component is controlled when the caller passes `currentFrame`,
 * `selection`, `loopSelection`, `showSafeZones` or `playing`: props
 * sync into the state, and user actions call the matching `on…`
 * callback after the state changes. With no `src` it renders a
 * plain surface, so tests and still-loading drafts step frames
 * without a media file.
 */

/**
 * Props of {@link Player}.
 */
export interface PlayerProps {
  /** The edit's rational frame rate. */
  rate: EditRate;
  /** Frames in the draft (end exclusive). */
  totalFrames: number;
  /** The interface language. */
  language: AppLanguage;
  /** Proxy media URL; omitted renders a plain surface. */
  src?: string | undefined;
  /** Controlled playhead frame. */
  currentFrame?: number;
  /** Controlled range selection, or null for none. */
  selection?: FrameSelection | null | undefined;
  /** Controlled range-loop flag. */
  loopSelection?: boolean;
  /** Controlled safe-zone visibility. */
  showSafeZones?: boolean;
  /** Controlled playing flag. */
  playing?: boolean;
  /** Called with the new frame after any playhead move. */
  onFrameChange?: ((frame: number) => void) | undefined;
  /** Called with the new selection after a range edit. */
  onSelectionChange?: ((selection: FrameSelection | undefined) => void) | undefined;
  /** Called when playback starts or stops. */
  onPlayingChange?: ((playing: boolean) => void) | undefined;
}

/**
 * Whether a keyboard event target is a field where typing must
 * never move the playhead.
 *
 * @param target - The event target.
 * @returns True for inputs, textareas, selects and editable elements.
 */
function isFieldTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable)
  );
}

/**
 * Whether two selections hold the same frames.
 *
 * @param first - One selection.
 * @param second - The other selection.
 * @returns True when both are undefined or cover the same frames.
 */
function selectionsEqual(
  first: FrameSelection | undefined,
  second: FrameSelection | undefined,
): boolean {
  if (first === undefined || second === undefined) {
    return first === second;
  }
  return first.start === second.start && first.end === second.end;
}

/**
 * The proxy player component.
 *
 * @param props - Rate, length, media and controlled transport state.
 * @returns The player with its transport and range controls.
 */
export function Player(props: PlayerProps) {
  const { language, onFrameChange, onPlayingChange, onSelectionChange, rate, totalFrames } = props;
  const [state, dispatch] = useReducer(
    playerReducer,
    {
      rate,
      totalFrames,
      currentFrame: props.currentFrame ?? 0,
      selection: props.selection ?? undefined,
      loopSelection: props.loopSelection ?? false,
      showSafeZones: props.showSafeZones ?? false,
      playing: props.playing ?? false,
    },
    (input) => createPlayerState(input),
  );
  const videoRef = useRef<HTMLVideoElement>(null);
  const startInputRef = useRef<HTMLInputElement>(null);
  const endInputRef = useRef<HTMLInputElement>(null);
  const [rangeSecondsInvalid, setRangeSecondsInvalid] = useState(false);
  const [surfaceReady, setSurfaceReady] = useState(0);
  const [startDraft, setStartDraft] = useState(() =>
    state.selection === undefined ? '' : secondsInputText(state.selection.start, rate),
  );
  const [endDraft, setEndDraft] = useState(() =>
    state.selection === undefined ? '' : secondsInputText(state.selection.end, rate),
  );

  const t = (key: PlayerMessageKey, slots?: Readonly<Record<string, string>>): string =>
    translatePlayer(language, key, slots);

  /**
   * Applies one action and reports whatever it changed, so a
   * controlled caller (the timeline harness, a station page) sees
   * the same frames the player shows.
   */
  function commit(action: PlayerAction): void {
    const next: PlayerState = playerReducer(state, action);
    if (next === state) {
      return;
    }
    dispatch(action);
    if (next.currentFrame !== state.currentFrame) {
      onFrameChange?.(next.currentFrame);
    }
    if (!selectionsEqual(next.selection, state.selection)) {
      onSelectionChange?.(next.selection === undefined ? undefined : { ...next.selection });
    }
    if (next.playing !== state.playing) {
      onPlayingChange?.(next.playing);
    }
  }

  // Caller-owned props sync in without echoing back out: dispatching
  // directly (not through commit) keeps a controlled parent from
  // being called with the value it just set.
  const controlledSelection = props.selection ?? undefined;
  useEffect(() => {
    if (props.currentFrame !== undefined && props.currentFrame !== state.currentFrame) {
      dispatch({ type: 'seek', frame: props.currentFrame });
    }
    // state.currentFrame is read only to compare; the prop drives.
  }, [props.currentFrame]);
  useEffect(() => {
    if (!selectionsEqual(controlledSelection, state.selection)) {
      dispatch({ type: 'setSelection', selection: controlledSelection });
    }
  }, [controlledSelection?.start, controlledSelection?.end]);
  useEffect(() => {
    dispatch({ type: 'setRate', rate });
  }, [rate]);
  useEffect(() => {
    dispatch({ type: 'setTotalFrames', totalFrames });
  }, [totalFrames]);
  useEffect(() => {
    if (props.loopSelection !== undefined) {
      dispatch({ type: 'setLoopSelection', loopSelection: props.loopSelection });
    }
  }, [props.loopSelection]);
  useEffect(() => {
    if (props.showSafeZones !== undefined) {
      dispatch({ type: 'setShowSafeZones', showSafeZones: props.showSafeZones });
    }
  }, [props.showSafeZones]);
  useEffect(() => {
    if (props.playing !== undefined && props.playing !== state.playing) {
      dispatch({ type: props.playing ? 'play' : 'pause' });
    }
  }, [props.playing]);

  // Keep the typed range drafts mirroring the selection, so a drag
  // on the timeline is visible in seconds at the edge. A selection
  // set elsewhere also replaces refused drafts, so its error goes.
  useEffect(() => {
    setStartDraft(
      state.selection === undefined ? '' : secondsInputText(state.selection.start, rate),
    );
    setEndDraft(state.selection === undefined ? '' : secondsInputText(state.selection.end, rate));
    setRangeSecondsInvalid(false);
  }, [state.selection?.start, state.selection?.end, rate]);

  // Sync the video clock to the playhead frame. Half a frame of
  // tolerance keeps a playing video from being seeked every tick:
  // the clock leads the frame by less than that while it plays.
  useEffect(() => {
    const video = videoRef.current;
    if (video === null) {
      return;
    }
    const targetSeconds = frameToSeconds(state.currentFrame, rate);
    if (targetSeconds === undefined) {
      return;
    }
    const halfFrameSeconds = rate.den / rate.num / 2;
    if (Math.abs(video.currentTime - targetSeconds) > halfFrameSeconds) {
      try {
        video.currentTime = targetSeconds;
      } catch {
        // Metadata is not ready yet; the loadedmetadata handler
        // re-runs this sync through surfaceReady.
      }
    }
  }, [rate, state.currentFrame, surfaceReady]);

  // Mirror the playing flag onto the element; a refused play (no
  // media data yet) falls back to paused instead of throwing.
  useEffect(() => {
    const video = videoRef.current;
    if (video === null) {
      return;
    }
    if (state.playing) {
      void video
        .play()
        .then(() => undefined)
        .catch(() => {
          commit({ type: 'pause' });
        });
    } else {
      video.pause();
    }
    // commit reads the render state; the flag is the only input.
  }, [state.playing, surfaceReady]);

  /**
   * Commits the typed seconds range, converting at the edge with a
   * floor start and a ceil end. A blur moving focus to the other
   * seconds field is not a commit: the pair is still being typed,
   * and refusing it there would wipe the just-typed first field.
   * Any other refused commit (empty, one field only, reversed or
   * equal) leaves the selection untouched, restores both drafts
   * from it here (the sync effect cannot: nothing it depends on
   * changed), and shows the catalogue message and hint. Passing
   * through two empty fields with no selection is not a typed
   * range, so it stays silent.
   *
   * @param event - The blur event, whose related target is the
   *   field gaining focus, if any.
   */
  function commitSecondsRange(event: React.FocusEvent<HTMLInputElement>): void {
    if (
      event.relatedTarget === startInputRef.current ||
      event.relatedTarget === endInputRef.current
    ) {
      return;
    }
    const startSeconds = Number(startDraft);
    const endSeconds = Number(endDraft);
    const selection =
      startDraft.trim() === '' || endDraft.trim() === ''
        ? undefined
        : rangeFromSeconds(startSeconds, endSeconds, rate, totalFrames);
    if (selection !== undefined) {
      setRangeSecondsInvalid(false);
      commit({ type: 'setSelection', selection });
      return;
    }
    const typedSomething = startDraft.trim() !== '' || endDraft.trim() !== '';
    setStartDraft(
      state.selection === undefined ? '' : secondsInputText(state.selection.start, rate),
    );
    setEndDraft(state.selection === undefined ? '' : secondsInputText(state.selection.end, rate));
    setRangeSecondsInvalid(typedSomething || state.selection !== undefined);
  }

  /**
   * Handles the video clock reaching a new position: converts to a
   * frame, applies range loop or stop, and seeks back when the
   * resolution wrapped or stopped early.
   */
  function onVideoTimeUpdate(): void {
    const video = videoRef.current;
    if (video === null) {
      return;
    }
    const frame = secondsToFrame(video.currentTime, rate, 'floor');
    if (frame === undefined) {
      return;
    }
    const resolved = resolvePlaybackFrame(state, frame);
    commit({ type: 'playbackFrame', frame: resolved.frame, playing: resolved.playing });
    if (resolved.frame !== frame) {
      const targetSeconds = frameToSeconds(resolved.frame, rate);
      if (targetSeconds !== undefined) {
        try {
          video.currentTime = targetSeconds;
        } catch {
          // A seek before metadata lands is retried by the sync effect.
        }
      }
    }
  }

  /**
   * Handles a keydown on the player region.
   */
  function onKeyDown(event: React.KeyboardEvent<HTMLElement>): void {
    const shortcut = playerShortcutForKey({
      key: event.key,
      shiftKey: event.shiftKey,
      ctrlKey: event.ctrlKey,
      metaKey: event.metaKey,
      altKey: event.altKey,
      repeat: event.repeat,
      targetIsField: isFieldTarget(event.target),
    });
    if (shortcut === undefined) {
      return;
    }
    event.preventDefault();
    switch (shortcut) {
      case 'togglePlay':
        commit({ type: 'togglePlay' });
        break;
      case 'stepBack':
        commit({ type: 'step', delta: -1 });
        break;
      case 'stepForward':
        commit({ type: 'step', delta: 1 });
        break;
      case 'stepBackLarge':
        commit({ type: 'step', delta: -10 });
        break;
      case 'stepForwardLarge':
        commit({ type: 'step', delta: 10 });
        break;
      case 'setIn':
        commit({ type: 'setIn' });
        break;
      case 'setOut':
        commit({ type: 'setOut' });
        break;
    }
  }

  const selectionText =
    state.selection === undefined
      ? t('player.rangeNone')
      : playerRangeLabel(state.selection, language);

  return (
    <section data-testid="player" aria-label={t('player.title')} tabIndex={0} onKeyDown={onKeyDown}>
      <div style={{ position: 'relative' }}>
        {props.src !== undefined ? (
          <video
            ref={videoRef}
            data-testid="player-video"
            src={props.src}
            onTimeUpdate={onVideoTimeUpdate}
            onLoadedMetadata={() => {
              setSurfaceReady((count) => count + 1);
            }}
            playsInline
            preload="metadata"
            style={{ width: '100%', display: 'block' }}
          />
        ) : (
          <div data-testid="player-surface" style={{ minHeight: '120px', background: '#000000' }} />
        )}
        {state.showSafeZones
          ? SAFE_ZONE_GUIDES.map((guide) => (
              <div
                key={guide.kind}
                data-testid={`safe-zone-${guide.kind}`}
                aria-hidden="true"
                title={t(safeZoneMessageKey(guide.kind))}
                style={{
                  position: 'absolute',
                  left: `${String(guide.insetPercent)}%`,
                  right: `${String(guide.insetPercent)}%`,
                  top: `${String(guide.insetPercent)}%`,
                  bottom: `${String(guide.insetPercent)}%`,
                  border: '1px dashed currentColor',
                  pointerEvents: 'none',
                }}
              />
            ))
          : null}
      </div>

      <p data-testid="player-frame">{frameLabel(state.currentFrame, language)}</p>
      <p data-testid="player-time">{secondsLabel(state.currentFrame, rate, language)}</p>
      <p data-testid="player-rate">
        {t('player.rate', { num: String(rate.num), den: String(rate.den) })}
      </p>

      <div>
        <button
          type="button"
          data-testid="player-step-back-large"
          onClick={() => {
            commit({ type: 'step', delta: -10 });
          }}
        >
          {t('player.stepBackLarge')}
        </button>
        <button
          type="button"
          data-testid="player-step-back"
          onClick={() => {
            commit({ type: 'step', delta: -1 });
          }}
        >
          {t('player.stepBack')}
        </button>
        <button
          type="button"
          data-testid="player-play-pause"
          aria-pressed={state.playing}
          onClick={() => {
            commit({ type: 'togglePlay' });
          }}
        >
          {state.playing ? t('player.pause') : t('player.play')}
        </button>
        <button
          type="button"
          data-testid="player-step-forward"
          onClick={() => {
            commit({ type: 'step', delta: 1 });
          }}
        >
          {t('player.stepForward')}
        </button>
        <button
          type="button"
          data-testid="player-step-forward-large"
          onClick={() => {
            commit({ type: 'step', delta: 10 });
          }}
        >
          {t('player.stepForwardLarge')}
        </button>
      </div>

      <div>
        <button
          type="button"
          data-testid="player-set-in"
          onClick={() => {
            commit({ type: 'setIn' });
          }}
        >
          {t('player.setIn')}
        </button>
        <button
          type="button"
          data-testid="player-set-out"
          onClick={() => {
            commit({ type: 'setOut' });
          }}
        >
          {t('player.setOut')}
        </button>
        <button
          type="button"
          data-testid="player-clear-range"
          disabled={state.selection === undefined}
          onClick={() => {
            commit({ type: 'clearSelection' });
          }}
        >
          {t('player.clearRange')}
        </button>
        <label>
          <input
            type="checkbox"
            data-testid="player-loop"
            checked={state.loopSelection}
            onChange={(event) => {
              commit({ type: 'setLoopSelection', loopSelection: event.target.checked });
            }}
          />{' '}
          {t('player.loopRange')}
        </label>
        <label>
          <input
            type="checkbox"
            data-testid="player-safe-zones"
            checked={state.showSafeZones}
            onChange={(event) => {
              commit({ type: 'setShowSafeZones', showSafeZones: event.target.checked });
            }}
          />{' '}
          {t('player.safeZones')}
        </label>
      </div>

      <div>
        <label>
          {t('player.rangeStartSeconds')}{' '}
          <input
            ref={startInputRef}
            type="number"
            min="0"
            step="0.001"
            data-testid="range-start-seconds"
            value={startDraft}
            onChange={(event) => {
              setStartDraft(event.target.value);
              setRangeSecondsInvalid(false);
            }}
            onBlur={commitSecondsRange}
          />
        </label>
        <label>
          {t('player.rangeEndSeconds')}{' '}
          <input
            ref={endInputRef}
            type="number"
            min="0"
            step="0.001"
            data-testid="range-end-seconds"
            value={endDraft}
            onChange={(event) => {
              setEndDraft(event.target.value);
              setRangeSecondsInvalid(false);
            }}
            onBlur={commitSecondsRange}
          />
        </label>
        {rangeSecondsInvalid ? (
          <div role="alert" data-testid="player-range-error">
            <p>{t('player.rangeSecondsInvalid')}</p>
            <p>{t('player.rangeSecondsInvalidHint')}</p>
          </div>
        ) : null}
        <p data-testid="player-range">{selectionText}</p>
      </div>

      <p>{t('player.shortcutsHint')}</p>
    </section>
  );
}
