import { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';

import { createFinalStationApiClient } from '../src/stations/final/api.js';
import type { FinalApprovalOutcome } from '../src/stations/final/api.js';
import { FinalStation } from '../src/stations/final/FinalStation.js';
import type { FinalStationTarget } from '../src/stations/final/types.js';
import { StationFrame } from '../src/station/StationFrame.js';
import type { StationApi } from '../src/station/api.js';
import type { StationSummary } from '../src/station/types.js';

/**
 * Browser harness for the final station journeys (task P10.09):
 * mounts the real `StationFrame` with the real `FinalStation` and
 * the real final station API client, reading the language from the
 * query string. The Playwright spec serves this file at
 * `/final-harness` and intercepts the API at the network layer
 * with a fake backend. This file is test-only; the app entry point
 * never imports it.
 */

const params = new URLSearchParams(window.location.search);
const language = params.get('lang') === 'fa' ? 'fa' : 'en';

const RATE = { num: 30, den: 1 } as const;
const TOTAL = 2700;

const SHOTS = [
  { id: 'shot-wide', label: 'Wide', startFrame: 0, endFrame: 900 },
  { id: 'shot-close', label: 'Close-up', startFrame: 900, endFrame: 1800 },
];

const STILLS = [
  { id: 'still-wide', frame: 0, label: 'Wide', src: '/still-0.png' },
  { id: 'still-close', frame: 900, label: 'Close-up', src: '/still-900.png' },
];

/**
 * The harness root: loads the edit's stations through the real
 * final API client, wraps approve so the final approval reads back
 * the edit done and its final version, and shows the outcome as
 * testable text.
 *
 * @returns The harness element.
 */
function HarnessRoot() {
  const [stations, setStations] = useState<StationSummary[]>([]);
  const [finalOutcome, setFinalOutcome] = useState<FinalApprovalOutcome | undefined>(undefined);
  const [moved, setMoved] = useState('');
  const [loadFailed, setLoadFailed] = useState(false);
  const stationApi = useMemo<StationApi>(() => {
    const client = createFinalStationApiClient({ baseUrl: '', language });
    return {
      ...client,
      async approve(stationId) {
        const outcome: FinalApprovalOutcome = await client.approveFinal(stationId, 'edit-1');
        setFinalOutcome(outcome);
        return outcome;
      },
    };
  }, [language]);

  useEffect(() => {
    let cancelled = false;
    void stationApi
      .listStations('edit-1')
      .then((loaded) => {
        if (!cancelled) {
          setStations(loaded);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setLoadFailed(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [stationApi]);

  const station = stations.find((candidate) => candidate.id === 'station-final');
  if (loadFailed) {
    return <p data-testid="harness-error">The harness could not load.</p>;
  }
  if (station === undefined) {
    return <p data-testid="harness-loading">Loading.</p>;
  }

  const targets: FinalStationTarget[] = stations.map((entry) => ({
    id: entry.id,
    name: entry.name,
    ...(entry.ordinal === undefined ? {} : { ordinal: entry.ordinal }),
  }));

  return (
    <>
      <StationFrame
        station={station}
        viewerId="user-sara"
        language={language}
        api={stationApi}
        initialNotes={[]}
        hasNextStation={false}
        onApproved={() => {
          setMoved('approved');
        }}
      >
        <FinalStation
          language={language}
          rate={RATE}
          totalFrames={TOTAL}
          src="/final-2700p.mp4"
          shots={SHOTS}
          stills={STILLS}
          stations={targets}
          api={stationApi}
          exportQa={{
            status: 'fail',
            findings: [
              {
                code: 'CR-E7001',
                message: 'Head of the video is black.',
                hint: 'Trim the first frames.',
                frame: 30,
              },
            ],
          }}
          cueQa={{
            status: 'fail',
            loudnessLufs: -16.2,
            findings: [
              {
                code: 'CR-E6107',
                message: 'Two cues overlap.',
                hint: 'Move one cue.',
                startFrame: 96,
                endFrame: 192,
              },
            ],
          }}
          judge={{
            score: 8.5,
            problems: [
              {
                message: 'Card covers the face.',
                startFrame: 1200,
                endFrame: 1290,
              },
            ],
          }}
          cover={{ frame: 0, label: 'Cover still', src: '/cover.png' }}
        />
      </StationFrame>
      {moved !== '' ? <p data-testid="harness-moved">{moved}</p> : null}
      {finalOutcome !== undefined ? (
        <p data-testid="harness-final-outcome">
          {`edit:${finalOutcome.editState ?? 'unknown'}:version:${finalOutcome.finalVersion?.id ?? 'none'}`}
        </p>
      ) : null}
    </>
  );
}

const rootElement = document.getElementById('root');
if (rootElement === null) {
  throw new Error('The final harness page has no #root element.');
}
createRoot(rootElement).render(<HarnessRoot />);
