import { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';

import {
  ActionCenterProvider,
  AgentActionButton,
  NEW_PROJECT_ACTION,
  createActionApiClient,
} from '../src/actions/index.js';
import { CommandBox, commandEditsForProject } from '../src/command/index.js';
import type { CommandPageContext } from '../src/actions/index.js';
import { createEventStreamClient } from '../src/events/stream.js';

/**
 * Browser harness for the command box and agent buttons (task P12.09):
 * mounts the real `ActionCenterProvider`, `CommandBox` and
 * `AgentActionButton` with the real action API client and the real
 * resuming event stream client, so Playwright drives the components the
 * pages mount and intercepts only the network. Test-only; the app entry
 * point never imports this file.
 */

const params = new URLSearchParams(window.location.search);
const language = params.get('lang') === 'fa' ? 'fa' : 'en';
const page = params.get('page') ?? 'projects';

/**
 * The loaded project fixture whose edits the page sends with command
 * text, matching the reel titles the parser resolves.
 */
const LOADED_PROJECT = {
  id: 'project-16',
  edits: [
    { id: 'edit-16', title: 'reel 16', projectId: 'project-16' },
    { id: 'edit-17', title: 'reel 17', projectId: 'project-16' },
  ],
};

/**
 * The harness root: one persistent command box in the shell position,
 * a page label that changes with the page query, and the new-project
 * agent button on the projects page.
 *
 * @returns The harness element.
 */
function HarnessRoot() {
  const api = useMemo(() => createActionApiClient({ baseUrl: '', language }), []);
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

  const edits = commandEditsForProject(LOADED_PROJECT);
  const context: CommandPageContext =
    page === 'edit' ? { editId: 'edit-16', edits } : { projectId: 'project-16', edits };

  return (
    <ActionCenterProvider api={api} streamEvents={streamEvents}>
      <main>
        <p data-testid="harness-page">{page}</p>
        <CommandBox language={language} context={context} />
        {page === 'projects' ? (
          <AgentActionButton spec={NEW_PROJECT_ACTION} language={language} />
        ) : null}
      </main>
    </ActionCenterProvider>
  );
}

const rootElement = document.getElementById('root');
if (rootElement === null) {
  throw new Error('The command harness page has no #root element.');
}
createRoot(rootElement).render(<HarnessRoot />);
