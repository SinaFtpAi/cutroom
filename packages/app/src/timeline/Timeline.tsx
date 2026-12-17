import { useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import type { Note } from '@cutwright/schema';

import { formatNumber } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';
import { clampFrame } from '../player/rate.js';
import type { FrameSelection } from '../player/types.js';
import { timelineLaneMessageKey, translateTimeline } from './messages.js';
import type { TimelineMessageKey } from './messages.js';
import {
  dragSelection,
  frameToPercent,
  noteMarksForTimeline,
  normalizeTimelineItems,
  spanPercent,
  timelineSelectionForKey,
  toggleTimelineLane,
} from './timeline.js';
import { DEFAULT_TIMELINE_VISIBLE_LANES, TIMELINE_LANE_KINDS } from './types.js';
import type { TimelineItem, TimelineLaneKind, TimelineVisibleLanes } from './types.js';

/**
 * The timeline (task P10.04, split b): lanes of segments, shots,
 * captions and cues at the edit rate, layer toggles that hide a row
 * without touching its data, the playhead, the range selection,
 * and the notes lane whose marks seek the player on click. A press
 * and drag on the track selects a frame range (the pointer move
 * past a few pixels is a drag, not a click); a plain click seeks.
 *
 * Positions are percents of the frame count, so lanes stay exact
 * at any width, and drag edges convert through integer frames in
 * `./timeline.js`, never through stored seconds.
 */

/**
 * Props of {@link Timeline}.
 */
export interface TimelineProps {
  /** Frames in the timeline (end exclusive). */
  totalFrames: number;
  /** Controlled playhead frame. */
  currentFrame: number;
  /** Controlled range selection, or null for none. */
  selection?: FrameSelection | null | undefined;
  /** The interface language. */
  language: AppLanguage;
  segments?: readonly TimelineItem[] | undefined;
  shots?: readonly TimelineItem[] | undefined;
  captions?: readonly TimelineItem[] | undefined;
  cues?: readonly TimelineItem[] | undefined;
  /** Stored notes of the station; range and frame notes mark the lanes. */
  notes?: readonly Note[] | undefined;
  /** Controlled lane visibility. */
  visibleLanes?: TimelineVisibleLanes | undefined;
  /** Called with the frame to seek to (click, note mark, drag start). */
  onSeekFrame: (frame: number) => void;
  /** Called with the committed selection after a drag. */
  onSelectionChange: (selection: FrameSelection | undefined) => void;
  /** Called when a lane toggle flips. */
  onVisibleLanesChange?: ((visible: TimelineVisibleLanes) => void) | undefined;
  /** Called when a note mark is activated, with its frames. */
  onNoteSelect?: ((noteId: string, range: FrameSelection | undefined) => void) | undefined;
}

/**
 * Whether a keyboard event target is a field where I and O belong to
 * the field, not the timeline.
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
 * One in-progress pointer drag on the track, in float frame
 * positions plus the pixel start, so a click can be told from a
 * drag once the pointer lifts.
 */
interface DragState {
  anchorPosition: number;
  currentPosition: number;
  startClientX: number;
}

/**
 * The cue lanes in display order, excluding the notes lane, which
 * renders marks instead of items.
 */
const ITEM_LANES: readonly Exclude<TimelineLaneKind, 'notes'>[] = [
  'segments',
  'shots',
  'captions',
  'cues',
];

/**
 * The timeline component.
 *
 * @param props - Length, playhead, lanes, notes and callbacks.
 * @returns The timeline with its lane toggles and track.
 */
export function Timeline(props: TimelineProps) {
  const { language, onSeekFrame, onSelectionChange, totalFrames } = props;
  const [internalVisible, setInternalVisible] = useState<TimelineVisibleLanes>(
    DEFAULT_TIMELINE_VISIBLE_LANES,
  );
  const [drag, setDrag] = useState<DragState | null>(null);

  const visible = props.visibleLanes ?? internalVisible;
  const t = (key: TimelineMessageKey, slots?: Readonly<Record<string, string>>): string =>
    translateTimeline(language, key, slots);

  /**
   * Flips one lane toggle, keeping internal state and telling a
   * controlled caller, so either ownership style works.
   */
  function onToggleLane(lane: TimelineLaneKind): void {
    const next = toggleTimelineLane(visible, lane);
    if (props.visibleLanes === undefined) {
      setInternalVisible(next);
    }
    props.onVisibleLanesChange?.(next);
  }

  /**
   * The float frame position under a pointer x on the track.
   */
  function pointerPosition(clientX: number, rectLeft: number, rectWidth: number): number {
    if (rectWidth <= 0 || totalFrames <= 0) {
      return 0;
    }
    const percent = Math.min(Math.max(0, ((clientX - rectLeft) / rectWidth) * 100), 100);
    return (percent / 100) * totalFrames;
  }

  /**
   * Starts a track drag (or a click-to-seek) and captures the
   * pointer so the drag survives leaving the row.
   */
  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>): void {
    if (event.pointerType === 'mouse' && event.button !== 0) {
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const position = pointerPosition(event.clientX, rect.left, rect.width);
    setDrag({ anchorPosition: position, currentPosition: position, startClientX: event.clientX });
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Capture is a nicety; the drag still tracks inside the track.
    }
  }

  /**
   * Extends the drag with the current pointer position.
   */
  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>): void {
    if (drag === null) {
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    setDrag({
      ...drag,
      currentPosition: pointerPosition(event.clientX, rect.left, rect.width),
    });
  }

  /**
   * Ends the drag: under a few pixels it was a click (seek only),
   * otherwise it commits the dragged frame range and seeks to its
   * start so the player shows the selection beginning.
   */
  function onPointerUp(event: ReactPointerEvent<HTMLDivElement>): void {
    if (drag === null) {
      return;
    }
    const travelled = Math.abs(event.clientX - drag.startClientX);
    setDrag(null);
    if (travelled < 4) {
      onSeekFrame(clampFrame(Math.floor(drag.anchorPosition), totalFrames));
      return;
    }
    const selection = dragSelection(drag.anchorPosition, drag.currentPosition, totalFrames);
    if (selection !== undefined) {
      onSelectionChange(selection);
      onSeekFrame(selection.start);
    }
  }

  const marks = noteMarksForTimeline(props.notes ?? [], totalFrames);
  const dragSelectionNow =
    drag === null
      ? undefined
      : dragSelection(drag.anchorPosition, drag.currentPosition, totalFrames);
  const shownSelection = dragSelectionNow ?? props.selection ?? undefined;
  const selectionSpan =
    shownSelection === undefined ? undefined : spanPercent(shownSelection, totalFrames);
  const playheadPercent = frameToPercent(props.currentFrame, totalFrames);

  /**
   * Renders one data lane row at the timeline length.
   */
  function laneRow(lane: Exclude<TimelineLaneKind, 'notes'>) {
    const items = normalizeTimelineItems(
      lane === 'segments'
        ? (props.segments ?? [])
        : lane === 'shots'
          ? (props.shots ?? [])
          : lane === 'captions'
            ? (props.captions ?? [])
            : (props.cues ?? []),
      totalFrames,
    );
    return (
      <div
        key={lane}
        data-testid={`timeline-lane-${lane}`}
        style={{ position: 'relative', height: '20px' }}
      >
        {items.map((item) => {
          const span = spanPercent({ start: item.startFrame, end: item.endFrame }, totalFrames);
          return (
            <span
              key={item.id}
              data-testid={`timeline-item-${lane}`}
              data-item-id={item.id}
              title={item.label ?? item.id}
              style={{
                position: 'absolute',
                left: `${String(span.left)}%`,
                width: `${String(span.width)}%`,
                top: '2px',
                bottom: '2px',
                overflow: 'hidden',
                pointerEvents: 'none',
              }}
            >
              {item.label ?? ''}
            </span>
          );
        })}
      </div>
    );
  }

  return (
    <section data-testid="timeline" aria-label={t('timeline.title')}>
      <div>
        {TIMELINE_LANE_KINDS.map((lane) => (
          <label key={lane}>
            <input
              type="checkbox"
              data-testid={`lane-toggle-${lane}`}
              checked={visible[lane]}
              onChange={() => {
                onToggleLane(lane);
              }}
            />{' '}
            {t('timeline.showLane', { lane: t(timelineLaneMessageKey(lane)) })}
          </label>
        ))}
      </div>

      <div
        data-testid="timeline-track"
        role="group"
        tabIndex={0}
        aria-label={t('timeline.track')}
        style={{ position: 'relative', touchAction: 'none' }}
        onKeyDown={(event) => {
          const result = timelineSelectionForKey(
            {
              key: event.key,
              altKey: event.altKey,
              ctrlKey: event.ctrlKey,
              metaKey: event.metaKey,
              repeat: event.repeat,
              targetIsField: isFieldTarget(event.target),
            },
            {
              currentFrame: props.currentFrame,
              totalFrames,
              selection: props.selection ?? undefined,
            },
          );
          if (!result.handled) {
            return;
          }
          event.preventDefault();
          onSelectionChange(result.selection);
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={() => {
          setDrag(null);
        }}
      >
        {ITEM_LANES.filter((lane) => visible[lane]).map((lane) => laneRow(lane))}

        {visible.notes ? (
          <div data-testid="timeline-lane-notes" style={{ position: 'relative', height: '20px' }}>
            {marks.map((mark) => {
              const span = spanPercent({ start: mark.startFrame, end: mark.endFrame }, totalFrames);
              return (
                <button
                  key={mark.noteId}
                  type="button"
                  data-testid="note-mark"
                  data-note-id={mark.noteId}
                  data-start-frame={mark.startFrame}
                  data-end-frame={mark.endFrame}
                  data-resolved={mark.resolved}
                  aria-label={t('timeline.noteMark', { text: mark.text })}
                  title={mark.text}
                  style={{
                    position: 'absolute',
                    left: `${String(span.left)}%`,
                    width: `${String(Math.max(span.width, 0.5))}%`,
                    minWidth: '8px',
                    top: '2px',
                    bottom: '2px',
                    opacity: mark.resolved ? 0.45 : 1,
                  }}
                  onPointerDown={(event) => {
                    event.stopPropagation();
                  }}
                  onClick={() => {
                    onSeekFrame(mark.startFrame);
                    onSelectionChange({ start: mark.startFrame, end: mark.endFrame });
                    props.onNoteSelect?.(mark.noteId, {
                      start: mark.startFrame,
                      end: mark.endFrame,
                    });
                  }}
                >
                  {mark.text}
                </button>
              );
            })}
          </div>
        ) : null}

        {selectionSpan !== undefined ? (
          <div
            data-testid="timeline-selection"
            aria-label={t('timeline.selection')}
            style={{
              position: 'absolute',
              left: `${String(selectionSpan.left)}%`,
              width: `${String(selectionSpan.width)}%`,
              top: 0,
              bottom: 0,
              pointerEvents: 'none',
            }}
          />
        ) : null}

        <div
          data-testid="timeline-playhead"
          aria-label={t('timeline.playhead', {
            frame: formatNumber(props.currentFrame, language),
          })}
          style={{
            position: 'absolute',
            left: `${String(playheadPercent)}%`,
            top: 0,
            bottom: 0,
            width: '2px',
            marginLeft: '-1px',
            pointerEvents: 'none',
          }}
        />
      </div>
    </section>
  );
}
