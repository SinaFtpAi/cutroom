import { useState } from 'react';
import type { Note } from '@cutwright/schema';

import { ApiError } from '../../api/client.js';
import { CLIENT_FAILURE_CODE, displayFindings } from '../../api/findings.js';
import type { DisplayFinding } from '../../api/findings.js';
import type { AppLanguage } from '../../i18n/messages.js';
import { stationNameMessageKey, translateStation } from '../../station/messages.js';
import type { FinalReopenNoteApi } from './api.js';
import { buildFinalReopenNoteInput, reopenStationTargets } from './final.js';
import { translateFinal } from './messages.js';
import type { FinalMessageKey } from './messages.js';
import type { FinalStationTarget } from './types.js';

/**
 * The reopen note form of the final station (task P10.09, F-116):
 * asks which earlier station the note reopens, in words (Captions,
 * Look), never a code, and posts a whole-station note to that
 * station's frozen notes route so the server reopens the station
 * the note names. The final station frame owns the notes panel for
 * final itself; this form is the explicit cross-station reopen
 * path.
 */

/**
 * Props of {@link ReopenNoteForm}.
 */
export interface ReopenNoteFormProps {
  /** The interface language. */
  language: AppLanguage;
  /** The edit's stations; final itself is left out of the list. */
  stations?: readonly FinalStationTarget[] | undefined;
  /** The API that adds the note to the selected station. */
  api?: FinalReopenNoteApi | undefined;
  /** Called after the note is stored, with the station it reopened. */
  onNoteAdded?: ((station: FinalStationTarget, note: Note) => void) | undefined;
}

/**
 * Turns one caught failure into display findings: an API error keeps
 * its findings and any other throwable becomes the catalogue's
 * message and hint, so a stack trace never reaches the page.
 *
 * @param caught - The caught value.
 * @param language - The language to show.
 * @returns Findings for the alert region.
 */
function errorFindingsFor(caught: unknown, language: AppLanguage): DisplayFinding[] {
  if (caught instanceof ApiError) {
    return displayFindings(caught.findings, language);
  }
  return [
    {
      code: CLIENT_FAILURE_CODE,
      message: translateFinal(language, 'final.note.failedTitle'),
      hint: translateFinal(language, 'final.note.failedHint'),
    },
  ];
}

/**
 * The reopen note form component.
 *
 * @param props - Language, station targets and note API.
 * @returns The station picker, note field and add button.
 */
export function ReopenNoteForm(props: ReopenNoteFormProps) {
  const { api, language, onNoteAdded } = props;
  const t = (key: FinalMessageKey, slots?: Readonly<Record<string, string>>): string =>
    translateFinal(language, key, slots);
  const targets = reopenStationTargets(props.stations ?? []);
  const [selectedStationId, setSelectedStationId] = useState('');
  const [noteText, setNoteText] = useState('');
  const [busy, setBusy] = useState(false);
  const [findings, setFindings] = useState<DisplayFinding[]>([]);
  const [addedStation, setAddedStation] = useState<FinalStationTarget | undefined>(undefined);
  const selectedStation = targets.find((station) => station.id === selectedStationId);

  /**
   * Submits the note to the station the picker names, keeping the
   * text on failure and showing the server's findings.
   */
  async function submitNote(): Promise<void> {
    if (busy || api === undefined || selectedStation === undefined) {
      return;
    }
    const input = buildFinalReopenNoteInput(noteText);
    if (input === undefined) {
      return;
    }
    setBusy(true);
    setFindings([]);
    try {
      const note = await api.addNote(selectedStation.id, input);
      setNoteText('');
      setAddedStation(selectedStation);
      onNoteAdded?.(selectedStation, note);
    } catch (caught) {
      setFindings(errorFindingsFor(caught, language));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      data-testid="final-reopen-note"
      aria-label={t('final.reopenNote')}
      aria-describedby="final-note-hint"
    >
      <h4>{t('final.reopenNote')}</h4>
      <p id="final-note-hint">{t('final.note.hint')}</p>
      {targets.length === 0 ? (
        <p data-testid="final-note-no-stations">{t('final.note.noStations')}</p>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submitNote();
          }}
        >
          <label>
            {t('final.note.stationLabel')}{' '}
            <select
              data-testid="final-note-station"
              value={selectedStationId}
              onChange={(event) => {
                setSelectedStationId(event.target.value);
                setAddedStation(undefined);
                setFindings([]);
              }}
            >
              <option value="">{t('final.note.chooseStation')}</option>
              {targets.map((station) => (
                <option key={station.id} value={station.id}>
                  {translateStation(language, stationNameMessageKey(station.name))}
                </option>
              ))}
            </select>
          </label>{' '}
          <label>
            {t('final.note.textLabel')}{' '}
            <textarea
              data-testid="final-note-text"
              value={noteText}
              onChange={(event) => {
                setNoteText(event.target.value);
                setFindings([]);
              }}
            />
          </label>{' '}
          <button
            type="submit"
            data-testid="final-note-submit"
            disabled={
              busy || api === undefined || selectedStation === undefined || noteText.trim() === ''
            }
          >
            {t('final.note.submit')}
          </button>
        </form>
      )}
      {addedStation === undefined ? null : (
        <p role="status" data-testid="final-note-added">
          {t('final.note.added', {
            station: translateStation(language, stationNameMessageKey(addedStation.name)),
          })}
        </p>
      )}
      {findings.length > 0 ? (
        <div role="alert" data-testid="final-note-error">
          <p>{t('final.note.failedTitle')}</p>
          {findings.map((finding) => (
            <p key={`${finding.code}-${finding.message}`}>
              <strong>{finding.code}:</strong> {finding.message} {finding.hint}
            </p>
          ))}
        </div>
      ) : null}
    </section>
  );
}
