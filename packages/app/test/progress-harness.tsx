import { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';

import { createEventStreamClient } from '../src/events/stream.js';
import { LayerProgressPanel } from '../src/progress/DraftProgress.js';
import { createQueueApiClient } from '../src/queue/api.js';
import { QueuePage } from '../src/queue/QueuePage.js';

/**
 * Browser harness for the progress and queue journeys (task
 * P10.11): mounts the real layer panel or the real Queue page
 * with the real resuming event-stream client and the real queue
 * API client, reading the view and language from the query
 * string. The Playwright spec intercepts the API at the network
 * layer with a fake backend, exactly as the station harness
 * does. This file is test-only; the app entry point never
 * imports it.
 */

const params = new URLSearchParams(window.location.search);
const language = params.get('lang') === 'fa' ? 'fa' : 'en';
const view = params.get('view') === 'queue' ? 'queue' : 'draft';
const role = params.get('role') === 'viewer' ? 'viewer' : 'operator';

/**
 * The harness root: one stream feeding the mounted view, as the
 * shell owns one stream per browser.
 *
 * @returns The harness element.
 */
function HarnessRoot() {
  const queueApi = useMemo(() => createQueueApiClient({ baseUrl: '', language }), []);
  const [streamEvents, setStreamEvents] = useState<unknown[]>([]);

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

  if (view === 'queue') {
    return <QueuePage api={queueApi} language={language} role={role} streamEvents={streamEvents} />;
  }
  return (
    <LayerProgressPanel
      language={language}
      editId="edit-1"
      stationId="station-captions"
      streamEvents={streamEvents}
    />
  );
}

const rootElement = document.getElementById('root');
if (rootElement === null) {
  throw new Error('The progress harness page has no #root element.');
}
createRoot(rootElement).render(<HarnessRoot />);
