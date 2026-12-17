import { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';

import { createEventStreamClient } from '../src/events/stream.js';
import { createStationApiClient } from '../src/station/api.js';
import { nextStationAfter } from '../src/station/frame.js';
import { StationFrame } from '../src/station/StationFrame.js';
import type { StationSummary } from '../src/station/types.js';
import type { Note } from '@cutwright/schema';

/**
 * Browser harness for the station frame journeys (task P10.03):
 * mounts the real `StationFrame` with the real station API client
 * and the real resuming event-stream client, reading the viewer,
 * language and station from the query string. The Playwright spec
 * serves this file at `/station-harness` and intercepts the API at
 * the network layer with one shared fake backend for both browsers,
 * exactly as `e2e/shell.spec.ts` does for the shell. This file is
 * test-only; the app entry point never imports it.
 */

const params = new URLSearchParams(window.location.search);
const viewerId = params.get('user') ?? 'user-a';
const viewerName = params.get('name') ?? 'Sara';
const language = params.get('lang') === 'fa' ? 'fa' : 'en';
const requestedStationId = params.get('station') ?? 'station-captions';

/**
 * The harness root: loads the edit stations and notes through the
 * real API client, feeds every live stream payload into the frame,
 * and shows navigation and seek outcomes as testable text.
 *
 * @returns The harness element.
 */
function HarnessRoot() {
  const api = useMemo(() => createStationApiClient({ baseUrl: '', language }), [language]);
  const [stations, setStations] = useState<StationSummary[]>([]);
  const [notes, setNotes] = useState<Note[]>([]);
  const [streamEvents, setStreamEvents] = useState<unknown[]>([]);
  const [movedTo, setMovedTo] = useState('');
  const [seekedFrame, setSeekedFrame] = useState<number | undefined>(undefined);
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([api.listStations('edit-1'), api.notes(requestedStationId)])
      .then(([loadedStations, loadedNotes]) => {
        if (cancelled) {
          return;
        }
        setStations(loadedStations);
        setNotes(loadedNotes);
      })
      .catch(() => {
        if (!cancelled) {
          setLoadFailed(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [api]);

  // One stream per harness page, as the shell owns one per browser:
  // every payload is appended for the frame to apply in order.
  useEffect(() => {
    const controller = new AbortController();
    const client = createEventStreamClient({
      url: '/api/events',
      onEvent: (event) => {
        setStreamEvents((previous) => [...previous, event.data]);
      },
      onState: () => undefined,
    });
    void client.run(controller.signal);
    return () => {
      controller.abort();
    };
  }, []);

  const station = stations.find((candidate) => candidate.id === requestedStationId) ?? stations[0];
  const nextStation = station === undefined ? undefined : nextStationAfter(stations, station.id);

  if (loadFailed) {
    return <p data-testid="harness-error">The harness could not load.</p>;
  }
  if (station === undefined) {
    return <p data-testid="harness-loading">Loading.</p>;
  }

  return (
    <>
      <StationFrame
        station={station}
        viewerId={viewerId}
        language={language}
        api={api}
        initialNotes={notes}
        findings={[
          {
            code: 'CR-E0101',
            message: 'Caption overlaps the card.',
            hint: 'Move the card.',
            startFrame: 96,
            endFrame: 192,
          },
        ]}
        userNames={{ [viewerId]: viewerName }}
        streamEvents={streamEvents}
        hasNextStation={nextStation !== undefined}
        onNavigateNext={(nextStationId) => {
          setMovedTo(`next:${nextStationId}`);
        }}
        onNextStation={() => {
          if (nextStation !== undefined) {
            setMovedTo(`next:${nextStation.id}`);
          }
        }}
        onApproved={() => {
          setMovedTo('approved');
        }}
        onSeekFrame={(frame) => {
          setSeekedFrame(frame);
        }}
      >
        <p>station work</p>
      </StationFrame>
      {movedTo !== '' ? <p data-testid="harness-moved">{movedTo}</p> : null}
      {seekedFrame !== undefined ? (
        <p data-testid="harness-seek">{`frame:${String(seekedFrame)}`}</p>
      ) : null}
    </>
  );
}

const rootElement = document.getElementById('root');
if (rootElement === null) {
  throw new Error('The station harness page has no #root element.');
}
createRoot(rootElement).render(<HarnessRoot />);
