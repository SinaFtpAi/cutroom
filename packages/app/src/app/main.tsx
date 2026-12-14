import { createRoot } from 'react-dom/client';

import './app.css';

import type { KeyValueStorage } from '../session/session.js';
import { App, browserApiClient } from './App.js';

/**
 * Browser entry point of the factory app (task P10.01): mounts the
 * shell on `#root` with the same-origin API client and
 * `localStorage`. The server serves the built bundle this produces.
 */

const browserStorage: KeyValueStorage = {
  getItem: (key) => window.localStorage.getItem(key),
  setItem: (key, value) => {
    window.localStorage.setItem(key, value);
  },
  removeItem: (key) => {
    window.localStorage.removeItem(key);
  },
};

const rootElement = document.getElementById('root');
if (rootElement === null) {
  throw new Error('The app page has no #root element.');
}

// No StrictMode: its dev-only double mount would open the event
// stream twice, and the shell's effects are written to mount once.
createRoot(rootElement).render(<App api={browserApiClient()} storage={browserStorage} />);
