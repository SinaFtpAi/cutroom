import { useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { ProjectRole } from '@cutwright/schema';

import { CreatorPage, CreatorsPage } from '../src/creators/index.js';
import { FormatPage, FormatsPage, createFormatsApiClient } from '../src/formats/index.js';
import type { AppLanguage } from '../src/i18n/messages.js';

/**
 * Browser harness for the creators and formats journeys (task P10.14):
 * mounts the real pages with the real formats API client and a small
 * in-memory route between the creators list, one creator, the formats
 * list and one format. The Playwright spec intercepts `/api/formats`
 * at the network layer with a fake backend, as the other P10 journeys
 * do because the P9 server routes carry only the narrow row shape.
 * This file is test-only; the app entry point never imports it.
 */

const params = new URLSearchParams(window.location.search);
const initialLanguage: AppLanguage = params.get('lang') === 'fa' ? 'fa' : 'en';
const rawRole = params.get('role');
const role: ProjectRole =
  rawRole === 'owner' || rawRole === 'approver' || rawRole === 'operator' || rawRole === 'viewer'
    ? rawRole
    : 'owner';

/**
 * The harness path for the requested page.
 *
 * @param search - The page query string.
 * @returns A path such as `/formats/f-1`.
 */
function initialPath(search: URLSearchParams): string {
  switch (search.get('page')) {
    case 'creators':
      return '/creators';
    case 'creator':
      return `/creators/${encodeURIComponent(search.get('creator') ?? 'c-1')}`;
    case 'formats':
      return '/formats';
    case 'format':
      return `/formats/${encodeURIComponent(search.get('format') ?? 'f-1')}`;
    default:
      return '/formats/f-1';
  }
}

/**
 * The harness root: the pages wired to the real formats client and
 * an in-memory path, with the last ask-agent request shown for tests.
 *
 * @returns The harness element.
 */
function HarnessRoot() {
  const [language, setLanguage] = useState<AppLanguage>(initialLanguage);
  const languageRef = useRef(language);
  languageRef.current = language;
  const api = useMemo(
    () => createFormatsApiClient({ baseUrl: '', language: () => languageRef.current }),
    [],
  );
  const [path, setPath] = useState(() => initialPath(params));
  const [askedAgentFor, setAskedAgentFor] = useState('');

  const navigate = (nextPath: string): void => {
    setPath(nextPath);
  };

  let content;
  if (path === '/creators') {
    content = <CreatorsPage api={api} language={language} navigate={navigate} />;
  } else if (path.startsWith('/creators/')) {
    const encoder = path.slice('/creators/'.length);
    content = (
      <CreatorPage
        api={api}
        language={language}
        creatorId={decodeURIComponent(encoder)}
        navigate={navigate}
      />
    );
  } else if (path === '/formats') {
    content = <FormatsPage api={api} language={language} navigate={navigate} />;
  } else {
    const formatId = decodeURIComponent(path.slice('/formats/'.length));
    content = (
      <FormatPage
        api={api}
        language={language}
        formatId={formatId}
        role={role}
        navigate={navigate}
        onAskAgent={(format) => {
          setAskedAgentFor(format.id);
        }}
      />
    );
  }

  return (
    <>
      {content}
      <button
        type="button"
        data-testid="harness-switch-language"
        onClick={() => {
          setLanguage((current) => (current === 'en' ? 'fa' : 'en'));
        }}
      >
        Switch language
      </button>
      <p data-testid="harness-asked-agent">{askedAgentFor}</p>
    </>
  );
}

const rootElement = document.getElementById('root');
if (rootElement === null) {
  throw new Error('The formats harness page has no #root element.');
}
createRoot(rootElement).render(<HarnessRoot />);
