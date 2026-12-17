import { useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { ProjectRole } from '@cutwright/schema';

import { createDashboardApiClient, DashboardPage } from '../src/dashboard/index.js';
import type { AppLanguage } from '../src/i18n/messages.js';
import { createIssuesApiClient, FlagProblemButton, IssuesPage } from '../src/issues/index.js';
import { createProposalsApiClient, ProposalsPage } from '../src/proposals/index.js';

/**
 * Browser harness for the Issues, Proposals and Dashboard journeys (task
 * P13.09): mounts the real pages with the real API clients against a
 * stateful fake network installed by the Playwright spec. The page and
 * role come from the query string; this file is test-only and the app
 * entry point never imports it.
 */

const params = new URLSearchParams(window.location.search);
const initialLanguage: AppLanguage = params.get('lang') === 'fa' ? 'fa' : 'en';
const rawRole = params.get('role');
const role: ProjectRole =
  rawRole === 'owner' || rawRole === 'approver' || rawRole === 'operator' || rawRole === 'viewer'
    ? rawRole
    : 'owner';
const pageName = params.get('page') ?? 'issues';

/**
 * The harness root: the requested page wired to the real clients and an
 * in-memory language switch.
 *
 * @returns The harness element.
 */
function HarnessRoot() {
  const [language, setLanguage] = useState<AppLanguage>(initialLanguage);
  const languageRef = useRef(language);
  languageRef.current = language;
  const issuesApi = useMemo(
    () => createIssuesApiClient({ baseUrl: '', language: () => languageRef.current }),
    [],
  );
  const proposalsApi = useMemo(
    () => createProposalsApiClient({ baseUrl: '', language: () => languageRef.current }),
    [],
  );
  const dashboardApi = useMemo(
    () => createDashboardApiClient({ baseUrl: '', language: () => languageRef.current }),
    [],
  );

  let content;
  if (pageName === 'proposals') {
    content = <ProposalsPage api={proposalsApi} language={language} role={role} />;
  } else if (pageName === 'dashboard') {
    content = (
      <DashboardPage
        api={dashboardApi}
        language={language}
        projectNames={{ 'p-1': 'Launch series' }}
        formatNames={{ 'f-1': 'Demo reel' }}
      />
    );
  } else if (pageName === 'flag') {
    content = (
      <>
        <FlagProblemButton
          api={issuesApi}
          language={language}
          editId="edit-1"
          frame={120}
          stillMedia={'a'.repeat(64)}
          page="captions"
        />
      </>
    );
  } else {
    content = <IssuesPage api={issuesApi} language={language} role={role} />;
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
    </>
  );
}

const rootElement = document.getElementById('root');
if (rootElement === null) {
  throw new Error('The learning harness page has no #root element.');
}
createRoot(rootElement).render(<HarnessRoot />);
