import { useState } from 'react';
import type { Note } from '@cutwright/schema';

import { formatNumber } from '../../i18n/messages.js';
import type { AppLanguage } from '../../i18n/messages.js';
import { Player } from '../../player/Player.js';
import type { EditRate, FrameSelection } from '../../player/types.js';
import { clampFrame } from '../../player/rate.js';
import type { TimelineItem } from '../../timeline/types.js';
import type { FinalReopenNoteApi } from './api.js';
import { finalStillsAtCuts, normalizeFinalStills } from './final.js';
import { translateFinal } from './messages.js';
import type { FinalMessageKey } from './messages.js';
import { ReopenNoteForm } from './ReopenNoteForm.js';
import { ReviewChecks } from './ReviewChecks.js';
import type {
  FinalCover,
  FinalJudgeReport,
  FinalQaReport,
  FinalStationTarget,
  FinalStill,
} from './types.js';

/**
 * The final station body (task P10.09, F-116; `plan/factory.md`
 * section 3 station 7, design spec section 8): the full-resolution
 * player with frame stepping, the stills strip at cuts, export QA,
 * cue QA and judge results linked to their frames, the cover, and
 * the reopen note form that names the earlier station it reopens.
 * The station frame (P10.03) owns holds, notes on final itself, and
 * the single confirmation before approving final.
 */

/**
 * Props of {@link FinalStation}.
 */
export interface FinalStationProps {
  /** The interface language. */
  language: AppLanguage;
  /** The edit's rational frame rate. */
  rate: EditRate;
  /** Frames in the final render (end exclusive). */
  totalFrames: number;
  /** Full-resolution render URL; omitted renders a plain surface. */
  src?: string | undefined;
  /** The draft's shots; stills derive from them when none are passed. */
  shots?: readonly TimelineItem[] | undefined;
  /** Full-resolution stills at cuts, for renders and tests that skip derivation. */
  stills?: readonly FinalStill[] | undefined;
  /** Export QA report with findings linked to frames. */
  exportQa?: FinalQaReport | undefined;
  /** Cue QA report with findings linked to frames. */
  cueQa?: FinalQaReport | undefined;
  /** Judge report with problems linked to frames. */
  judge?: FinalJudgeReport | undefined;
  /** The cover frame and rendered image, when one exists. */
  cover?: FinalCover | undefined;
  /** The edit's stations, offered by the reopen note form (final excluded). */
  stations?: readonly FinalStationTarget[] | undefined;
  /** The API that adds the reopen note to the station it names. */
  api?: FinalReopenNoteApi | undefined;
  /** Called with the playhead frame after any seek. */
  onFrameChange?: ((frame: number) => void) | undefined;
  /** Called after a reopen note is stored, with the station it reopened. */
  onNoteAdded?: ((station: FinalStationTarget, note: Note) => void) | undefined;
}

/**
 * The final station component.
 *
 * @param props - Language, rate, review pack data and callbacks.
 * @returns The final station body.
 */
export function FinalStation(props: FinalStationProps) {
  const { language, onFrameChange, onNoteAdded, rate, totalFrames } = props;
  const [currentFrame, setCurrentFrame] = useState(0);
  const [selection, setSelection] = useState<FrameSelection | undefined>(undefined);
  const t = (key: FinalMessageKey, slots?: Readonly<Record<string, string>>): string =>
    translateFinal(language, key, slots);
  const stills =
    props.stills === undefined
      ? finalStillsAtCuts(props.shots ?? [], totalFrames)
      : normalizeFinalStills(props.stills, totalFrames);
  const coverFrame =
    props.cover === undefined ? undefined : clampFrame(props.cover.frame, totalFrames);

  /**
   * Seeks the player to a frame, clamping it into the timeline and
   * reporting it to the caller.
   *
   * @param frame - The frame to show.
   */
  function seek(frame: number): void {
    const clamped = clampFrame(frame, totalFrames);
    setCurrentFrame(clamped);
    onFrameChange?.(clamped);
  }

  return (
    <section data-testid="final-station" aria-label={t('final.title')}>
      <h3>{t('final.title')}</h3>
      <p>{t('final.subtitle')}</p>

      <section
        data-testid="final-player"
        data-resolution="full"
        aria-label={t('final.playerTitle')}
      >
        <h4>{t('final.playerTitle')}</h4>
        <p data-testid="final-resolution">{t('final.fullResolution')}</p>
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
      </section>

      <section data-testid="final-stills" aria-label={t('final.stillsTitle')}>
        <h4>{t('final.stillsTitle')}</h4>
        {stills.length === 0 ? (
          <p data-testid="final-stills-empty">{t('final.noStills')}</p>
        ) : (
          <ol>
            {stills.map((still) => {
              const label =
                still.label ??
                t('final.stillFrame', { frame: formatNumber(still.frame, language) });
              return (
                <li key={still.id}>
                  <button
                    type="button"
                    data-testid={`final-still-${still.id}`}
                    data-frame={still.frame}
                    aria-pressed={still.frame === currentFrame}
                    onClick={() => {
                      seek(still.frame);
                    }}
                  >
                    {still.src === undefined ? null : <img src={still.src} alt="" />}
                    <span>{label}</span>
                  </button>
                </li>
              );
            })}
          </ol>
        )}
      </section>

      <ReviewChecks
        language={language}
        exportQa={props.exportQa}
        cueQa={props.cueQa}
        judge={props.judge}
        onSeekFrame={seek}
      />

      <section data-testid="final-cover" aria-label={t('final.coverTitle')}>
        <h4>{t('final.coverTitle')}</h4>
        {props.cover === undefined || coverFrame === undefined ? (
          <p data-testid="final-cover-empty">{t('final.coverEmpty')}</p>
        ) : (
          <button
            type="button"
            data-testid="final-cover-open"
            data-frame={coverFrame}
            onClick={() => {
              seek(coverFrame);
            }}
          >
            {props.cover.src === undefined ? null : (
              <img src={props.cover.src} alt={t('final.coverAlt')} />
            )}
            <span data-testid="final-cover-label">
              {props.cover.label ??
                t('final.coverFrame', { frame: formatNumber(coverFrame, language) })}
            </span>
          </button>
        )}
      </section>

      <ReopenNoteForm
        language={language}
        stations={props.stations}
        api={props.api}
        onNoteAdded={onNoteAdded}
      />
    </section>
  );
}
