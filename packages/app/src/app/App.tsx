import { useCallback, useEffect, useReducer, useRef, useState } from 'react';

import { createApiClient } from '../api/client.js';
import type { ApiClient, InboxItem } from '../api/client.js';
import type { DisplayFinding } from '../api/findings.js';
import { createConnectionStore } from '../connection/connection.js';
import type { ConnectionState } from '../connection/connection.js';
import { EditPage, NewEditPage } from '../edits/Edits.js';
import { createEventStreamClient } from '../events/stream.js';
import { languageDirection, resolveLanguage, translate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';
import { InboxList } from '../inbox/Inbox.js';
import { ProjectPage, ProjectsPage } from '../projects/Projects.js';
import { createStationApiClient } from '../station/api.js';
import type { StationApi } from '../station/api.js';
import { StationPage } from '../station/StationPage.js';
import { parseStationStreamText } from '../station/stream.js';
import { UploadPage } from '../upload/Upload.js';

import { FindingList, displayFindingsForError } from './findings-view.js';
import { parsePathname, resolveRoute, stationEditIdFromSearch } from '../router/router.js';
import { clearSession, loadSession, saveSession, sessionReducer } from '../session/session.js';
import type { KeyValueStorage, SessionState } from '../session/session.js';
import { resolveTheme, themeCssVariables } from '../theme/theme.js';
import type { Theme } from '../theme/theme.js';

/**
 * The factory app shell (task P10.01): sign-in and sign-out, the
 * layout with the instance theme (tokens, fonts, logo), English and
 * Persian with direction following the language, the global
 * connection state, the findings display (message and hint, never a
 * stack), and the empty inbox. Later P10 tasks fill the pages behind
 * this shell: projects, edits and upload (P10.02) and the station
 * page (P10.03), which gets its live updates from this shell's one
 * event stream.
 */

/** Storage key of the user's own language choice. */
const LANGUAGE_STORAGE_KEY = 'cutwright.language';

/**
 * Props of the shell: the API client and storage are passed in so the
 * browser entry point (real fetch, `localStorage`) and tests (fakes)
 * wire the same component differently.
 */
export interface AppProps {
  api: ApiClient;
  storage: KeyValueStorage;
  /** The station API; the same-origin browser client by default. */
  stationApi?: StationApi | undefined;
}

/**
 * The app shell component.
 *
 * @param props - API client and storage.
 * @returns The shell for the current route and session.
 */
export function App(props: AppProps) {
  const { api, storage } = props;
  const [session, dispatch] = useReducer(sessionReducer, { status: 'signedOut' } as SessionState);
  const [language, setLanguage] = useState<AppLanguage>('en');
  const [theme, setTheme] = useState<Theme>(() => resolveTheme());
  const [connectionState, setConnectionState] = useState<ConnectionState>('connecting');
  const [inboxItems, setInboxItems] = useState<InboxItem[]>([]);
  const [inboxLoaded, setInboxLoaded] = useState(false);
  const [inboxFindings, setInboxFindings] = useState<DisplayFinding[]>([]);
  const [instanceFindings, setInstanceFindings] = useState<DisplayFinding[]>([]);
  const [instanceAttempt, setInstanceAttempt] = useState(0);
  const [signOutFindings, setSignOutFindings] = useState<DisplayFinding[]>([]);
  const [signingOut, setSigningOut] = useState(false);
  const [pathname, setPathname] = useState(() => parsePathname(window.location.pathname));
  const [nameOrEmail, setNameOrEmail] = useState('');
  const [password, setPassword] = useState('');
  const [stationStreamEvents, setStationStreamEvents] = useState<unknown[]>([]);
  const connectionStoreRef = useRef(createConnectionStore());
  // Async callbacks (inbox refresh, sign-out) read the language
  // through this ref, so they localise into the language on screen
  // without re-running the event-stream effect on every switch.
  const languageRef = useRef(language);
  const stationApiRef = useRef<StationApi>(
    props.stationApi ??
      createStationApiClient({ baseUrl: '', language: () => languageRef.current }),
  );

  // Page links navigate inside the app: push the path and let the
  // router state follow, so a phone never reloads the bundle to move
  // between the inbox, projects, edits and upload (task P10.02).
  const navigate = useCallback((path: string) => {
    window.history.pushState(null, '', path);
    setPathname(parsePathname(path));
  }, []);

  const signedIn = session.status === 'signedIn';
  const resolvedRoute = resolveRoute(pathname, signedIn);
  const openStationId = resolvedRoute.name === 'station' ? resolvedRoute.stationId : undefined;
  // The stream callback reads the open station through this ref, so
  // moving between pages never restarts the event stream.
  const openStationIdRef = useRef(openStationId);
  openStationIdRef.current = openStationId;

  // Each station page starts with an empty payload list: the frame
  // applies payloads in order from its first paint, and payloads of a
  // station left behind must not grow the list forever.
  useEffect(() => {
    setStationStreamEvents([]);
  }, [openStationId]);

  // Load the instance: its theme and default language apply before
  // any sign-in, and a saved session restores the user. A failure
  // (including an invalid instance theme) is shown with a retry
  // instead of silently keeping the default theme and language.
  useEffect(() => {
    let cancelled = false;
    const savedUser = loadSession(storage);
    if (savedUser !== undefined) {
      dispatch({ type: 'signInSucceeded', user: savedUser });
    }
    void api
      .instance()
      .then((instance) => {
        if (cancelled) {
          return;
        }
        setInstanceFindings([]);
        setTheme(resolveTheme(instance.theme));
        const nextLanguage = resolveLanguage(
          storage.getItem(LANGUAGE_STORAGE_KEY) ?? savedUser?.language,
          instance.language,
        );
        languageRef.current = nextLanguage;
        setLanguage(nextLanguage);
      })
      .catch((caught: unknown) => {
        if (cancelled) {
          return;
        }
        setInstanceFindings(
          displayFindingsForError(
            caught,
            languageRef.current,
            'error.requestFailed.message',
            'error.requestFailed.hint',
          ),
        );
      });
    return () => {
      cancelled = true;
    };
  }, [api, instanceAttempt, storage]);

  // Direction, language and theme variables follow the resolved
  // language and theme on the document root.
  useEffect(() => {
    document.documentElement.lang = language === 'fa' ? 'fa' : 'en';
    document.documentElement.dir = languageDirection(language);
    for (const [name, value] of Object.entries(themeCssVariables(theme))) {
      document.documentElement.style.setProperty(name, value);
    }
  }, [language, theme]);

  // Keep the route in sync with the address bar and redirects.
  useEffect(() => {
    const onPopState = () => {
      setPathname(parsePathname(window.location.pathname));
    };
    window.addEventListener('popstate', onPopState);
    return () => {
      window.removeEventListener('popstate', onPopState);
    };
  }, []);

  useEffect(() => {
    if (resolvedRoute.name === 'redirect') {
      window.history.replaceState(null, '', resolvedRoute.to);
      setPathname(parsePathname(resolvedRoute.to));
    }
  }, [resolvedRoute]);

  // An inbox failure is a distinct error state with a retry, never
  // the empty inbox: an expired session must not look like success.
  const refreshInbox = useCallback(() => {
    void api
      .inbox()
      .then((items) => {
        setInboxItems(items);
        setInboxLoaded(true);
        setInboxFindings([]);
      })
      .catch((caught: unknown) => {
        setInboxLoaded(true);
        setInboxFindings(
          displayFindingsForError(
            caught,
            languageRef.current,
            'error.requestFailed.message',
            'error.requestFailed.hint',
          ),
        );
      });
  }, [api]);

  // Entering the inbox refreshes it, so coming back from an edit or
  // an upload shows the stations that became ready meanwhile; the
  // event stream below keeps it fresh while it stays open.
  useEffect(() => {
    if (signedIn && resolvedRoute.name === 'inbox') {
      refreshInbox();
    }
  }, [refreshInbox, resolvedRoute.name, signedIn]);

  // The event stream runs while signed in; its state is the global
  // connection state, and a station change refreshes the inbox.
  useEffect(() => {
    if (!signedIn) {
      return undefined;
    }
    const store = connectionStoreRef.current;
    const unsubscribe = store.subscribe(setConnectionState);
    const controller = new AbortController();
    const client = createEventStreamClient({
      url: '/api/events',
      onEvent: (event) => {
        if (event.data.includes('station.changed')) {
          refreshInbox();
        }
        // Station payloads reach the open station page's frame, which
        // applies only the ones for its own station.
        if (
          openStationIdRef.current !== undefined &&
          parseStationStreamText(event.data) !== undefined
        ) {
          setStationStreamEvents((previous) => [...previous, event.data]);
        }
      },
      onState: (state) => {
        store.setState(state);
      },
    });
    refreshInbox();
    void client.run(controller.signal);
    return () => {
      unsubscribe();
      controller.abort();
    };
  }, [api, refreshInbox, signedIn]);

  /**
   * Signs in with the form values, saving the session on success and
   * showing the server findings on failure.
   *
   * @param event - The form submit event.
   */
  function onSignIn(event: { preventDefault: () => void }): void {
    event.preventDefault();
    dispatch({ type: 'signInStarted' });
    void api
      .login(nameOrEmail, password)
      .then((user) => {
        // The password is not kept in memory once it has done its job.
        setPassword('');
        saveSession(storage, user);
        dispatch({ type: 'signInSucceeded', user });
        if (user.language !== undefined) {
          const nextLanguage = resolveLanguage(
            storage.getItem(LANGUAGE_STORAGE_KEY),
            user.language,
          );
          languageRef.current = nextLanguage;
          setLanguage(nextLanguage);
        }
        window.history.replaceState(null, '', '/');
        setPathname('/');
      })
      .catch((caught: unknown) => {
        dispatch({
          type: 'signInFailed',
          findings: displayFindingsForError(
            caught,
            language,
            'auth.failed.message',
            'auth.failed.hint',
          ),
        });
      });
  }

  /**
   * Signs out on the server first, then clears the local session and
   * returns to the sign-in page. A failed sign-out keeps the user
   * signed in and shows its findings; the sign-out button is the
   * retry, so the server session is never left alive silently.
   */
  function onSignOut(): void {
    if (signingOut) {
      return;
    }
    setSigningOut(true);
    setSignOutFindings([]);
    void api
      .logout()
      .then(() => {
        clearSession(storage);
        setPassword('');
        setInboxItems([]);
        setInboxLoaded(false);
        dispatch({ type: 'signOut' });
        window.history.replaceState(null, '', '/login');
        setPathname('/login');
      })
      .catch((caught: unknown) => {
        setSignOutFindings(
          displayFindingsForError(
            caught,
            languageRef.current,
            'error.requestFailed.message',
            'error.requestFailed.hint',
          ),
        );
      })
      .finally(() => {
        setSigningOut(false);
      });
  }

  /**
   * Switches the interface language and remembers the choice.
   *
   * @param nextLanguage - The language to show.
   */
  function onSwitchLanguage(nextLanguage: AppLanguage): void {
    languageRef.current = nextLanguage;
    setLanguage(nextLanguage);
    storage.setItem(LANGUAGE_STORAGE_KEY, nextLanguage);
  }

  const t = (key: Parameters<typeof translate>[1]): string => translate(language, key);
  const connectionLabel =
    connectionState === 'connected'
      ? t('connection.connected')
      : connectionState === 'reconnecting' || connectionState === 'closed'
        ? t('connection.offline')
        : t('connection.connecting');

  const signInErrorId = session.status === 'signInFailed' ? 'sign-in-findings' : undefined;

  return (
    <div data-testid="app-shell" lang={language}>
      <a href="#main" className="skip-link">
        {t('a11y.skipToContent')}
      </a>
      <header>
        <img src={theme.logo.src} alt={theme.logo.alt} data-testid="theme-logo" height={32} />
        <span>{t('app.title')}</span>
        <span data-testid="connection-state" role="status">
          {connectionLabel}
        </span>
        <button
          type="button"
          aria-pressed={language === 'en'}
          onClick={() => {
            onSwitchLanguage('en');
          }}
        >
          {t('language.en')}
        </button>
        <button
          type="button"
          aria-pressed={language === 'fa'}
          onClick={() => {
            onSwitchLanguage('fa');
          }}
        >
          {t('language.fa')}
        </button>
        {signedIn ? (
          <>
            <nav data-testid="app-nav">
              <a
                href="/"
                onClick={(event) => {
                  event.preventDefault();
                  navigate('/');
                }}
              >
                {t('nav.inbox')}
              </a>{' '}
              <a
                href="/projects"
                onClick={(event) => {
                  event.preventDefault();
                  navigate('/projects');
                }}
              >
                {t('nav.projects')}
              </a>{' '}
              <a
                href="/edits/new"
                onClick={(event) => {
                  event.preventDefault();
                  navigate('/edits/new');
                }}
              >
                {t('nav.newEdit')}
              </a>
            </nav>
            <button type="button" onClick={onSignOut} disabled={signingOut}>
              {t('auth.signOut')}
            </button>
          </>
        ) : null}
      </header>
      <main id="main" tabIndex={-1}>
        {resolvedRoute.name === 'login' ? (
          <form onSubmit={onSignIn}>
            <h1>{t('auth.signInTitle')}</h1>
            {session.status === 'signInFailed' ? (
              <FindingList findings={session.findings} id={signInErrorId} />
            ) : null}
            <label>
              {t('auth.email')}{' '}
              <input
                name="nameOrEmail"
                value={nameOrEmail}
                onChange={(event) => {
                  setNameOrEmail(event.target.value);
                }}
                autoComplete="username"
                aria-invalid={session.status === 'signInFailed'}
                aria-describedby={signInErrorId}
                required
              />
            </label>
            <label>
              {t('auth.password')}{' '}
              <input
                name="password"
                type="password"
                value={password}
                onChange={(event) => {
                  setPassword(event.target.value);
                }}
                autoComplete="current-password"
                aria-invalid={session.status === 'signInFailed'}
                aria-describedby={signInErrorId}
                required
              />
            </label>
            <button
              type="submit"
              data-testid="sign-in-submit"
              disabled={session.status === 'signingIn'}
            >
              {session.status === 'signingIn' ? t('common.loading') : t('auth.submit')}
            </button>
          </form>
        ) : resolvedRoute.name === 'projects' ? (
          <ProjectsPage api={api} language={language} navigate={navigate} />
        ) : resolvedRoute.name === 'project' ? (
          <ProjectPage
            api={api}
            language={language}
            projectId={resolvedRoute.projectId}
            navigate={navigate}
          />
        ) : resolvedRoute.name === 'newEdit' ? (
          <NewEditPage api={api} language={language} navigate={navigate} />
        ) : resolvedRoute.name === 'edit' ? (
          <EditPage
            api={api}
            language={language}
            editId={resolvedRoute.editId}
            navigate={navigate}
          />
        ) : resolvedRoute.name === 'station' && session.status === 'signedIn' ? (
          <StationPage
            api={stationApiRef.current}
            language={language}
            stationId={resolvedRoute.stationId}
            editId={stationEditIdFromSearch(window.location.search)}
            viewerId={session.user.id}
            viewerName={session.user.name}
            streamEvents={stationStreamEvents}
            navigate={navigate}
          />
        ) : resolvedRoute.name === 'upload' ? (
          <UploadPage
            api={api}
            language={language}
            editId={resolvedRoute.editId}
            storage={storage}
            navigate={navigate}
          />
        ) : (
          <section>
            <h1>{t('inbox.title')}</h1>
            {signOutFindings.length > 0 ? (
              <div data-testid="sign-out-error">
                <h2>{t('auth.signOutFailedTitle')}</h2>
                <FindingList findings={signOutFindings} />
              </div>
            ) : null}
            {inboxFindings.length > 0 ? (
              <div data-testid="inbox-error">
                <h2>{t('inbox.failedTitle')}</h2>
                <FindingList findings={inboxFindings} />
                <button type="button" data-testid="inbox-retry" onClick={refreshInbox}>
                  {t('common.retry')}
                </button>
              </div>
            ) : !inboxLoaded ? (
              <p className="loading-state" data-testid="inbox-loading" role="status">
                {t('common.loading')}
              </p>
            ) : inboxItems.length === 0 ? (
              <div data-testid="inbox-empty">
                <p>{t('inbox.emptyTitle')}</p>
                <p>{t('inbox.emptyBody')}</p>
                <p>
                  <a
                    href="/edits/new"
                    data-testid="inbox-new-edit"
                    onClick={(event) => {
                      event.preventDefault();
                      navigate('/edits/new');
                    }}
                  >
                    {t('nav.newEdit')}
                  </a>
                </p>
              </div>
            ) : (
              <InboxList
                items={inboxItems}
                language={language}
                nowMs={Date.now()}
                navigate={navigate}
              />
            )}
          </section>
        )}
        {/* After the routed page: its h1 must come before this h2 in
            the heading outline (task P10.10 fix round). */}
        {instanceFindings.length > 0 ? (
          <div data-testid="instance-error">
            <h2>{t('instance.failedTitle')}</h2>
            <FindingList findings={instanceFindings} />
            <button
              type="button"
              data-testid="instance-retry"
              onClick={() => {
                setInstanceAttempt((attempt) => attempt + 1);
              }}
            >
              {t('common.retry')}
            </button>
          </div>
        ) : null}
      </main>
    </div>
  );
}

/**
 * The browser API client, wired to the page origin.
 *
 * @returns A client using the global fetch.
 */
export function browserApiClient(): ApiClient {
  return createApiClient({ baseUrl: '' });
}
