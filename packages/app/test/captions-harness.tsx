import { useMemo } from 'react';
import { createRoot } from 'react-dom/client';

import { createCaptionsApiClient } from '../src/stations/captions/api.js';
import { CaptionsStation } from '../src/stations/captions/CaptionsStation.js';
import type { CaptionChunkView } from '../src/stations/captions/types.js';

/**
 * Browser harness for the captions station journey (task P10.07):
 * mounts the real `CaptionsStation` with the real captions API
 * client, reading the language from the query string. The
 * Playwright spec serves this file at `/captions-harness` and
 * intercepts the direct-change route at the network layer with a
 * fake backend, exactly as `e2e/player.spec.ts` does for notes.
 * This file is test-only; the app entry point never imports it.
 */

const params = new URLSearchParams(window.location.search);
const language = params.get('lang') === 'fa' ? 'fa' : 'en';

/**
 * Fixture chunks of one 480 frame draft at 30 fps: a Persian line
 * with a highlighted Latin phrase, a ZWNJ line, and the ranges the
 * journey fixes.
 */
const CHUNKS: CaptionChunkView[] = [
  {
    id: 'cap-1',
    segmentId: 'L01',
    startFrame: 120,
    endFrame: 180,
    text: 'سلام دنیا hard code',
    highlights: [{ text: 'hard code', tone: 'blue' }],
    style: 'band',
  },
  {
    id: 'cap-2',
    segmentId: 'L01',
    startFrame: 180,
    endFrame: 240,
    text: 'من skill Superpowers را دوست دارم',
    highlights: [{ text: 'Superpowers', tone: 'blue' }],
    style: 'band',
  },
  {
    id: 'cap-3',
    segmentId: 'L02',
    startFrame: 240,
    endFrame: 300,
    text: 'می\u200Cخواهم نسخه\u200Cی جدید را ببینم',
    highlights: [],
    style: 'band',
  },
];

/**
 * The harness root: the captions station with the preset styles.
 *
 * @returns The harness element.
 */
function HarnessRoot() {
  const api = useMemo(() => createCaptionsApiClient({ baseUrl: '', language }), []);
  return (
    <CaptionsStation
      stationId="station-captions"
      language={language}
      chunks={CHUNKS}
      styles={['band', 'lower-third']}
      api={api}
      rate={{ num: 30, den: 1 }}
      totalFrames={480}
    />
  );
}

const rootElement = document.getElementById('root');
if (rootElement === null) {
  throw new Error('The captions harness page has no #root element.');
}
createRoot(rootElement).render(<HarnessRoot />);
