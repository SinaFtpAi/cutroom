import { useEffect, useState } from 'react';
import type { Note, NoteInput } from '@cutwright/schema';

import { formatNumber } from '../../i18n/messages.js';
import type { AppLanguage } from '../../i18n/messages.js';
import { Player } from '../../player/Player.js';
import type { EditRate, FrameSelection } from '../../player/types.js';
import { clampFrame } from '../../player/rate.js';
import { Timeline } from '../../timeline/Timeline.js';
import { RangeNoteForm } from '../../timeline/RangeNoteForm.js';
import type { TimelineItem } from '../../timeline/types.js';
import { translateLook } from './messages.js';
import type { LookMessageKey } from './messages.js';
import { normalizeStills, stillImageSrc, stillsAtCuts } from './look.js';
import type { GradeView, LookStill } from './types.js';

/**
 * The look station body (task P10.08, split b; `plan/factory.md`
 * section 3 station 4): the proxy player over the timeline, a
 * strip of stills at every cut, and the before and after grade
 * toggle on one large preview. Choosing a still seeks the player
 * to that frame, so the moving picture and the still agree.
 * The station frame (P10.03) owns holds, notes and approval
 * around this body; there is no frozen direct change for look, so
 * feedback rides the range note and the frame's request changes.
 */

/**
 * Props of {@link LookStation}.
 */
export interface LookStationProps {
  /** The interface language. */
  language: AppLanguage;
  /** The edit's rational frame rate. */
  rate: EditRate;
  /** Frames in the draft (end exclusive). */
  totalFrames: number;
  /** The draft's shots; stills derive from them when none are passed. */
  shots: readonly TimelineItem[];
  /** Stills already loaded, for renders and tests that skip derivation. */
  stills?: readonly LookStill[] | undefined;
  /** Proxy media URL; omitted renders the player's plain surface. */
  src?: string | undefined;
  /** Stored notes of the station; range and frame notes mark the timeline. */
  notes?: readonly Note[] | undefined;
  /** Saves a range note; the form renders only when this is given. */
  onSubmitNote?: ((input: NoteInput) => Promise<boolean>) | undefined;
  /** Called with the playhead frame after any seek. */
  onFrameChange?: ((frame: number) => void) | undefined;
}

/**
 * The look station component.
 *
 * @param props - Language, rate, shots, stills and callbacks.
 * @returns The player, timeline, stills strip and grade preview.
 */
export function LookStation(props: LookStationProps) {
  const { language, onFrameChange, onSubmitNote, rate, totalFrames } = props;
  const stills =
    props.stills === undefined
      ? stillsAtCuts(props.shots, totalFrames)
      : normalizeStills(props.stills, totalFrames);
  const [currentFrame, setCurrentFrame] = useState(0);
  const [selection, setSelection] = useState<FrameSelection | undefined>(undefined);
  const [gradeView, setGradeView] = useState<GradeView>('before');
  const [selectedStillId, setSelectedStillId] = useState<string | undefined>(stills[0]?.id);

  // A revised draft may carry new stills; keep the selection on a
  // still that still exists, else fall back to the first.
  const stillIdsKey = stills.map((still) => still.id).join(',');
  useEffect(() => {
    if (selectedStillId === undefined || !stills.some((still) => still.id === selectedStillId)) {
      setSelectedStillId(stills[0]?.id);
    }
    // stillIdsKey stands in for the stills list identity.
  }, [stillIdsKey]);

  const t = (key: LookMessageKey, slots?: Readonly<Record<string, string>>): string =>
    translateLook(language, key, slots);
  const selectedStill = stills.find((still) => still.id === selectedStillId) ?? stills[0];
  const previewSrc =
    selectedStill === undefined ? undefined : stillImageSrc(selectedStill, gradeView);

  /**
   * Seeks the player, keeping the frame inside the timeline.
   *
   * @param frame - The frame to show.
   */
  function seek(frame: number): void {
    const clamped = clampFrame(frame, totalFrames);
    setCurrentFrame(clamped);
    onFrameChange?.(clamped);
  }

  /**
   * Shows one still large and seeks the player to its frame.
   *
   * @param still - The still to show.
   */
  function onSelectStill(still: LookStill): void {
    setSelectedStillId(still.id);
    seek(still.frame);
  }

  return (
    <section data-testid="look-station" aria-label={t('look.title')}>
      <h2>{t('look.title')}</h2>
      <Player
        rate={rate}
        totalFrames={totalFrames}
        language={language}
        {...(props.src === undefined ? {} : { src: props.src })}
        currentFrame={currentFrame}
        selection={selection}
        onFrameChange={(frame) => {
          setCurrentFrame(frame);
          onFrameChange?.(frame);
        }}
        onSelectionChange={setSelection}
      />
      <Timeline
        totalFrames={totalFrames}
        currentFrame={currentFrame}
        selection={selection}
        language={language}
        shots={props.shots}
        notes={props.notes ?? []}
        onSeekFrame={seek}
        onSelectionChange={setSelection}
      />

      <section aria-label={t('look.gradePreview')}>
        <h3>{t('look.gradePreview')}</h3>
        <button
          type="button"
          data-testid="look-grade-before"
          aria-pressed={gradeView === 'before'}
          onClick={() => {
            setGradeView('before');
          }}
        >
          {t('look.before')}
        </button>
        <button
          type="button"
          data-testid="look-grade-after"
          aria-pressed={gradeView === 'after'}
          onClick={() => {
            setGradeView('after');
          }}
        >
          {t('look.after')}
        </button>
        {selectedStill === undefined ? (
          <p>{t('look.noStills')}</p>
        ) : previewSrc === undefined ? (
          <div data-testid="look-still-preview" data-frame={selectedStill.frame}>
            {selectedStill.label ??
              t('look.stillFrame', { frame: formatNumber(selectedStill.frame, language) })}
          </div>
        ) : (
          <img
            data-testid="look-still-preview"
            data-frame={selectedStill.frame}
            src={previewSrc}
            alt={
              selectedStill.label ??
              t('look.stillFrame', { frame: formatNumber(selectedStill.frame, language) })
            }
          />
        )}
        {selectedStill !== undefined ? (
          <p data-testid="look-still-frame-label">
            {t('look.stillFrame', { frame: formatNumber(selectedStill.frame, language) })}
          </p>
        ) : null}
      </section>

      <section aria-label={t('look.stillsTitle')}>
        <h3>{t('look.stillsTitle')}</h3>
        {stills.length === 0 ? (
          <p>{t('look.noStills')}</p>
        ) : (
          <ol>
            {stills.map((still) => {
              const imageSrc = stillImageSrc(still, gradeView);
              return (
                <li key={still.id}>
                  <button
                    type="button"
                    data-testid={`look-still-${still.id}`}
                    data-frame={still.frame}
                    aria-pressed={still.id === selectedStill?.id}
                    onClick={() => {
                      onSelectStill(still);
                    }}
                  >
                    {/* Derived stills carry no image; the one label below
                        names the still for both the image and text paths. */}
                    {imageSrc === undefined ? null : <img src={imageSrc} alt="" />}
                    <span>
                      {still.label ??
                        t('look.stillFrame', { frame: formatNumber(still.frame, language) })}
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
        )}
      </section>

      {onSubmitNote !== undefined ? (
        <RangeNoteForm language={language} selection={selection} onSubmitNote={onSubmitNote} />
      ) : null}
    </section>
  );
}
