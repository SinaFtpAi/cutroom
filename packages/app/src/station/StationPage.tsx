import { useEffect, useState } from 'react';
import type { Note } from '@cutwright/schema';

import { FindingList, displayFindingsForError } from '../app/findings-view.js';
import type { DisplayFinding } from '../api/findings.js';
import { translate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';
import { stationPath } from '../router/router.js';

import type { StationApi } from './api.js';
import { nextStationAfter } from './frame.js';
import { StationFrame } from './StationFrame.js';
import type { StationSummary } from './types.js';

/**
 * The station page of the shell (task P10.03): loads one station row
 * and its notes, then mounts the shared {@link StationFrame} with the
 * shell's station stream payloads, so approving, holding and notes
 * work from the app and not only from the test harness. Approving
 * moves to the next station, or back to the edit when none is next.
 */

/**
 * Props of {@link StationPage}.
 */
export interface StationPageProps {
  /** The station API the frame calls. */
  api: StationApi;
  /** The interface language. */
  language: AppLanguage;
  /** The station to show (from `/stations/:id`). */
  stationId: string;
  /** The edit the station belongs to (from the `edit` query value). */
  editId: string | undefined;
  /** The signed-in viewer's user id. */
  viewerId: string;
  /** The signed-in viewer's display name. */
  viewerName: string;
  /** Station stream payloads from the shell's one event stream. */
  streamEvents: readonly unknown[];
  /** Moves the shell to another path. */
  navigate: (path: string) => void;
}

/**
 * What the page loaded: the edit's stations and this station's notes.
 */
interface LoadedStation {
  stations: StationSummary[];
  station: StationSummary;
  notes: Note[];
}

/**
 * The station page: loading, a failure with retry, or the frame.
 *
 * @param props - API, language, station and edit ids, viewer, stream and navigation.
 * @returns The station page.
 */
export function StationPage(props: StationPageProps) {
  const { api, language, stationId, editId, viewerId, viewerName, streamEvents, navigate } = props;
  const t = (key: Parameters<typeof translate>[1]): string => translate(language, key);
  const [loaded, setLoaded] = useState<LoadedStation | undefined>(undefined);
  const [findings, setFindings] = useState<DisplayFinding[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoaded(undefined);
    if (editId === undefined) {
      // A station address without its edit cannot be loaded: the
      // server only lists stations per edit.
      setLoadFailed(true);
      setFindings([]);
      return undefined;
    }
    setLoadFailed(false);
    void Promise.all([api.listStations(editId), api.notes(stationId)])
      .then(([stations, notes]) => {
        if (cancelled) {
          return;
        }
        const station = stations.find((candidate) => candidate.id === stationId);
        if (station === undefined) {
          setLoadFailed(true);
          setFindings([]);
          return;
        }
        setLoaded({ stations, station, notes });
        setFindings([]);
      })
      .catch((caught: unknown) => {
        if (cancelled) {
          return;
        }
        setLoadFailed(true);
        setFindings(
          displayFindingsForError(
            caught,
            language,
            'error.requestFailed.message',
            'error.requestFailed.hint',
          ),
        );
      });
    return () => {
      cancelled = true;
    };
  }, [api, attempt, editId, language, stationId]);

  if (loadFailed || editId === undefined) {
    return (
      <section>
        <h1>{t('station.title')}</h1>
        <FindingList findings={findings} />
        <div data-testid="station-page-error">
          <h2>{t('edits.stationLoadFailedTitle')}</h2>
          {editId === undefined ? null : (
            <button
              type="button"
              data-testid="station-page-retry"
              onClick={() => {
                setAttempt((count) => count + 1);
              }}
            >
              {t('common.retry')}
            </button>
          )}
        </div>
      </section>
    );
  }
  if (loaded === undefined) {
    return (
      <section>
        <h1>{t('station.title')}</h1>
        <p className="loading-state" data-testid="station-page-loading" role="status">
          {t('common.loading')}
        </p>
      </section>
    );
  }

  const nextStation = nextStationAfter(loaded.stations, loaded.station.id);
  const editPath = `/edits/${encodeURIComponent(editId)}`;

  return (
    <StationFrame
      key={loaded.station.id}
      station={loaded.station}
      viewerId={viewerId}
      language={language}
      api={api}
      initialNotes={loaded.notes}
      userNames={{ [viewerId]: viewerName }}
      streamEvents={streamEvents}
      hasNextStation={nextStation !== undefined}
      onNavigateNext={(nextStationId) => {
        navigate(stationPath(nextStationId, editId));
      }}
      onNextStation={() => {
        if (nextStation !== undefined) {
          navigate(stationPath(nextStation.id, editId));
        }
      }}
      onApproved={() => {
        navigate(editPath);
      }}
    />
  );
}
