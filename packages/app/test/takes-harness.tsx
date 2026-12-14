import { useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';

import { createTakesStationApiClient } from '../src/stations/takes/api.js';
import { TakesStation } from '../src/stations/takes/TakesStation.js';
import type { TakeChangeOutcome, TakeLineView } from '../src/stations/takes/types.js';

/**
 * Browser harness for the takes station journey (task P10.06):
 * mounts the real `TakesStation` with the real takes station API
 * client, reading language and station from the query string. The
 * Playwright spec intercepts the API at the network layer with a
 * fake backend, exactly as the player harness does, because the P9
 * server routes are not built yet. This file is test-only; the app
 * entry point never imports it.
 */

const params = new URLSearchParams(window.location.search);
const language = params.get('lang') === 'fa' ? 'fa' : 'en';
const stationId = params.get('station') ?? 'station-takes';

/**
 * Fixture draft of one edit at 30 fps: line 3a with the agent pick
 * on take 1 but take 2 in the cut, and an optional line with no
 * matched take.
 */
const LINES: TakeLineView[] = [
  {
    id: '3a',
    script: 'Say the next line clearly.',
    optional: false,
    selectedTakeId: 'take-2',
    takes: [
      {
        id: 'take-1',
        number: 1,
        startFrame: 120,
        endFrame: 180,
        agentPick: true,
        reason: 'Cleanest wording, no false start.',
        transcript: 'Say the next line clearly.',
      },
      {
        id: 'take-2',
        number: 2,
        startFrame: 210,
        endFrame: 285,
        agentPick: false,
        reason: 'Slightly rushed ending.',
        transcript: 'Say the next line clearly now.',
      },
      {
        id: 'take-3',
        number: 3,
        startFrame: 300,
        endFrame: 330,
        agentPick: false,
        reason: '',
        transcript: '',
      },
    ],
  },
  {
    id: '4',
    script: 'An optional line with nothing matched.',
    optional: true,
    takes: [],
  },
];

/**
 * The harness root: the takes station wired to the real API client,
 * showing the last take-change outcome as testable text.
 *
 * @returns The harness element.
 */
function HarnessRoot() {
  const api = useMemo(() => createTakesStationApiClient({ baseUrl: '', language }), []);
  const [outcome, setOutcome] = useState<TakeChangeOutcome | undefined>(undefined);

  /**
   * Records one take change so the journey can assert what the
   * rough-cut station would be told.
   *
   * @param next - The change outcome.
   */
  function onTakeChanged(next: TakeChangeOutcome): void {
    setOutcome(next);
  }

  const ranges =
    outcome === undefined || outcome.changedRanges.length === 0
      ? 'none'
      : outcome.changedRanges
          .map((range) => `${String(range.start)}-${String(range.end)}`)
          .join(',');

  return (
    <>
      <TakesStation
        stationId={stationId}
        language={language}
        lines={LINES}
        api={api}
        onTakeChanged={onTakeChanged}
      />
      <p data-testid="harness-outcome">
        {outcome === undefined
          ? 'outcome:none'
          : `outcome:${outcome.lineId}:${outcome.previousTakeId ?? 'none'}->${outcome.takeId}:${ranges}`}
      </p>
    </>
  );
}

const rootElement = document.getElementById('root');
if (rootElement === null) {
  throw new Error('The takes harness page has no #root element.');
}
createRoot(rootElement).render(<HarnessRoot />);
