import { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Note, NoteInput } from '@cutwright/schema';

import { createEventStreamClient } from '../src/events/stream.js';
import { createStationApiClient } from '../src/station/api.js';
import { StationFrame } from '../src/station/StationFrame.js';
import { parseStationStreamText } from '../src/station/stream.js';
import type { StationFrameRange, StationSummary } from '../src/station/types.js';
import { createStationDirectChangeClient } from '../src/stations/rough-cut/api.js';
import { RoughCutStation } from '../src/stations/rough-cut/RoughCutStation.js';
import { LookStation } from '../src/stations/look/LookStation.js';
import { GraphicsSoundStation } from '../src/stations/graphics-sound/GraphicsSoundStation.js';
import type { CueView } from '../src/stations/graphics-sound/types.js';

/**
 * Browser harness for the rough-cut, look and graphics-sound
 * journeys (task P10.08): mounts the real `StationFrame` with the
 * station body the query names, reading the viewer, language and
 * station from the query string. Notes, direct changes and the
 * event stream run through the real API clients, which the
 * Playwright spec intercepts at the network layer with a fake
 * backend holding the revised draft between requests, exactly as
 * the station and player harnesses do. This file is test-only;
 * the app entry point never imports it.
 */

const params = new URLSearchParams(window.location.search);
const viewerId = params.get('user') ?? 'user-sara';
const language = params.get('lang') === 'fa' ? 'fa' : 'en';
const requestedStationId = params.get('station') ?? 'station-graphics-sound';

const RATE = { num: 30, den: 1 } as const;
const TOTAL = 480;

const SEGMENTS = [
  { id: 'seg-opening', label: 'Opening', startFrame: 0, endFrame: 240 },
  { id: 'seg-body', label: 'Body', startFrame: 240, endFrame: 480 },
];
const SHOTS = [
  { id: 'shot-wide', label: 'Wide', startFrame: 0, endFrame: 240 },
  { id: 'shot-close', label: 'Close-up', startFrame: 240, endFrame: 480 },
];
const STILLS = [
  { id: 'still-shot-wide', frame: 0, beforeSrc: '/before-0.png', afterSrc: '/after-0.png' },
  { id: 'still-shot-close', frame: 240, beforeSrc: '/before-240.png', afterSrc: '/after-240.png' },
];
const CUES: CueView[] = [
  { id: 'cue-title', label: 'Title card', startFrame: 96, endFrame: 192, enabled: true },
  { id: 'cue-lower', label: 'Name lower', startFrame: 240, endFrame: 300, enabled: true },
];
const REVISED_CUES: CueView[] = [
  { id: 'cue-title', label: 'Title card revised', startFrame: 96, endFrame: 192, enabled: true },
  { id: 'cue-lower', label: 'Name lower', startFrame: 240, endFrame: 300, enabled: true },
];
const MUSIC = [{ id: 'music-bed', label: 'Music bed', startFrame: 0, endFrame: 480 }];
const SFX = [{ id: 'sfx-whoosh', label: 'Whoosh', startFrame: 96, endFrame: 120 }];

/**
 * The harness root: loads the stations and notes through the real
 * API client, feeds every live stream payload into the frame, and
 * on an invalidation swaps in the revised draft and its changed
 * ranges for the station body, as a wired page would.
 *
 * @returns The harness element.
 */
function HarnessRoot() {
  const api = useMemo(() => createStationApiClient({ baseUrl: '', language }), [language]);
  const directChangeApi = useMemo(
    () => createStationDirectChangeClient({ baseUrl: '', language }),
    [language],
  );
  const [stations, setStations] = useState<StationSummary[]>([]);
  const [notes, setNotes] = useState<Note[]>([]);
  const [cues, setCues] = useState<CueView[]>(CUES);
  const [changedRanges, setChangedRanges] = useState<StationFrameRange[]>([]);
  const [streamEvents, setStreamEvents] = useState<unknown[]>([]);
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
  // every payload is appended for the frame to apply in order, and
  // an invalidation also revises the draft this page shows.
  useEffect(() => {
    const controller = new AbortController();
    const client = createEventStreamClient({
      url: '/api/events',
      onEvent: (event) => {
        setStreamEvents((previous) => [...previous, event.data]);
        const parsed = parseStationStreamText(event.data);
        if (parsed?.type === 'station.invalidated' && parsed.station === requestedStationId) {
          setChangedRanges(parsed.changedRanges);
          setCues(REVISED_CUES);
        }
      },
      onState: () => undefined,
    });
    void client.run(controller.signal);
    return () => {
      controller.abort();
    };
  }, []);

  const station = stations.find((candidate) => candidate.id === requestedStationId) ?? stations[0];

  /**
   * Saves one range note through the station API and shows its
   * mark on the timeline at the stored frames.
   *
   * @param input - The note fields the range form built.
   * @returns True when the note is stored.
   */
  async function onSubmitNote(input: NoteInput): Promise<boolean> {
    try {
      const note = await api.addNote(requestedStationId, input);
      setNotes((previous) => [...previous, note]);
      return true;
    } catch {
      return false;
    }
  }

  if (loadFailed) {
    return <p data-testid="harness-error">The harness could not load.</p>;
  }
  if (station === undefined) {
    return <p data-testid="harness-loading">Loading.</p>;
  }

  return (
    <StationFrame
      station={station}
      viewerId={viewerId}
      language={language}
      api={api}
      initialNotes={notes}
      streamEvents={streamEvents}
    >
      {station.name === 'rough-cut' ? (
        <RoughCutStation
          language={language}
          rate={RATE}
          totalFrames={TOTAL}
          segments={SEGMENTS}
          shots={SHOTS}
          stationId={station.id}
          api={directChangeApi}
          notes={notes}
          changedRanges={changedRanges}
          onSubmitNote={onSubmitNote}
        />
      ) : station.name === 'look' ? (
        <LookStation
          language={language}
          rate={RATE}
          totalFrames={TOTAL}
          shots={SHOTS}
          stills={STILLS}
          notes={notes}
          onSubmitNote={onSubmitNote}
        />
      ) : (
        <GraphicsSoundStation
          language={language}
          rate={RATE}
          totalFrames={TOTAL}
          cues={cues}
          music={MUSIC}
          sfx={SFX}
          stationId={station.id}
          api={directChangeApi}
          notes={notes}
          changedRanges={changedRanges}
          onSubmitNote={onSubmitNote}
        />
      )}
    </StationFrame>
  );
}

const rootElement = document.getElementById('root');
if (rootElement === null) {
  throw new Error('The stations harness page has no #root element.');
}
createRoot(rootElement).render(<HarnessRoot />);
