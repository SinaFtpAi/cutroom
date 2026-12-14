import { useMemo } from 'react';
import { createRoot } from 'react-dom/client';

import { createScriptApiClient } from '../src/stations/script/api.js';
import { ScriptStation } from '../src/stations/script/ScriptStation.js';
import type { KeyValueStorage } from '../src/session/session.js';

/**
 * Browser harness for the script station journey (task P10.05):
 * mounts the real `ScriptStation` with the real script API client,
 * reading the edit id and language from the query string. The
 * Playwright spec serves this file at `/script-harness` and
 * intercepts the API at the network layer with one fake backend,
 * exactly as `e2e/station.spec.ts` does for the station frame.
 * This file is test-only; the app entry point never imports it.
 */

const params = new URLSearchParams(window.location.search);
const editId = params.get('edit') ?? 'edit-1';
const language = params.get('lang') === 'fa' ? 'fa' : 'en';

const browserStorage: KeyValueStorage = {
  getItem: (key) => window.localStorage.getItem(key),
  setItem: (key, value) => {
    window.localStorage.setItem(key, value);
  },
  removeItem: (key) => {
    window.localStorage.removeItem(key);
  },
};

/**
 * The harness root: the script station for the queried edit.
 *
 * @returns The harness element.
 */
function HarnessRoot() {
  const api = useMemo(() => createScriptApiClient({ baseUrl: '', language }), [language]);
  return (
    <ScriptStation editId={editId} language={language} api={api} storage={browserStorage} />
  );
}

const rootElement = document.getElementById('root');
if (rootElement === null) {
  throw new Error('The script harness page has no #root element.');
}
createRoot(rootElement).render(<HarnessRoot />);
