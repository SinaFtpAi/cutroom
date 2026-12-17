import { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { Note, NoteInput } from '@cutwright/schema';

import { createStationApiClient } from '../src/station/api.js';
import { Player } from '../src/player/Player.js';
import type { FrameSelection } from '../src/player/types.js';
import { Timeline } from '../src/timeline/Timeline.js';
import { RangeNoteForm } from '../src/timeline/RangeNoteForm.js';
import type { TimelineItem } from '../src/timeline/types.js';

/**
 * Browser harness for the player and timeline journeys (task
 * P10.04): mounts the real `Player`, `Timeline` and
 * `RangeNoteForm` wired together, reading language, station, total
 * frames and rate from the query string. Notes load and save
 * through the real station API client, which the Playwright spec
 * intercepts at the network layer with a fake backend that keeps
 * stored notes across a page reload, exactly as the station
 * harness does. This file is test-only; the app entry point never
 * imports it.
 */

const params = new URLSearchParams(window.location.search);
const language = params.get('lang') === 'fa' ? 'fa' : 'en';
const stationId = params.get('station') ?? 'station-captions';
const totalFrames = Number(params.get('total') ?? '480');
const rate = {
  num: Number(params.get('rateNum') ?? '30'),
  den: Number(params.get('rateDen') ?? '1'),
};

/**
 * Fixture lanes of one 480 frame draft at 30 fps: a segment and a
 * shot boundary at 4 seconds, a caption chunk and a cue over the
 * range the journeys select.
 */
const SEGMENTS: TimelineItem[] = [
  { id: 'seg-opening', label: 'Opening', startFrame: 0, endFrame: 120 },
  { id: 'seg-body', label: 'Body', startFrame: 120, endFrame: 480 },
];
const SHOTS: TimelineItem[] = [
  { id: 'shot-wide', label: 'Wide', startFrame: 0, endFrame: 240 },
  { id: 'shot-close', label: 'Close-up', startFrame: 240, endFrame: 480 },
];
const CAPTIONS: TimelineItem[] = [
  { id: 'cap-1', label: 'First line', startFrame: 120, endFrame: 180 },
  { id: 'cap-2', label: 'Second line', startFrame: 180, endFrame: 240 },
];
const CUES: TimelineItem[] = [
  { id: 'cue-title', label: 'Title card', startFrame: 96, endFrame: 192 },
];

/**
 * The harness root: player, timeline and range note form sharing
 * one playhead and one selection, with notes persisted through the
 * station API.
 *
 * @returns The harness element.
 */
function HarnessRoot() {
  const api = useMemo(() => createStationApiClient({ baseUrl: '', language }), []);
  const [notes, setNotes] = useState<Note[]>([]);
  const [currentFrame, setCurrentFrame] = useState(0);
  const [selection, setSelection] = useState<FrameSelection | undefined>(undefined);
  // The note mark the timeline last reported through onNoteSelect,
  // shown so a journey can prove a keyboard open reached the callback
  // and not only the seek (task P10.10 fix round).
  const [selectedNoteId, setSelectedNoteId] = useState<string | undefined>(undefined);
  const [loadFailed, setLoadFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void api
      .notes(stationId)
      .then((loadedNotes) => {
        if (!cancelled) {
          setNotes(loadedNotes);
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
  }, [api]);

  /**
   * Saves one range note through the API and shows its mark at the
   * frames it was stored with.
   */
  async function onSubmitNote(input: NoteInput): Promise<boolean> {
    try {
      const note = await api.addNote(stationId, input);
      setNotes((previous) => [...previous, note]);
      return true;
    } catch {
      return false;
    }
  }

  if (loadFailed) {
    return <p data-testid="harness-error">The harness could not load.</p>;
  }

  return (
    <>
      <Player
        rate={rate}
        totalFrames={totalFrames}
        language={language}
        currentFrame={currentFrame}
        selection={selection}
        onFrameChange={setCurrentFrame}
        onSelectionChange={setSelection}
      />
      <Timeline
        totalFrames={totalFrames}
        currentFrame={currentFrame}
        selection={selection}
        language={language}
        segments={SEGMENTS}
        shots={SHOTS}
        captions={CAPTIONS}
        cues={CUES}
        notes={notes}
        onSeekFrame={setCurrentFrame}
        onSelectionChange={setSelection}
        onNoteSelect={(noteId) => {
          setSelectedNoteId(noteId);
        }}
      />
      <RangeNoteForm language={language} selection={selection} onSubmitNote={onSubmitNote} />
      <p data-testid="harness-frame">{`frame:${String(currentFrame)}`}</p>
      <p data-testid="harness-selection">
        {selection === undefined
          ? 'range:none'
          : `range:${String(selection.start)}-${String(selection.end)}`}
      </p>
      <p data-testid="harness-note-selected">{`note:${selectedNoteId ?? 'none'}`}</p>
    </>
  );
}

const rootElement = document.getElementById('root');
if (rootElement === null) {
  throw new Error('The player harness page has no #root element.');
}
createRoot(rootElement).render(<HarnessRoot />);
