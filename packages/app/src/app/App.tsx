import { useCallback, useEffect, useReducer, useRef, useState } from 'react';

import { ApiError, createApiClient } from '../api/client.js';
import type { ApiClient, InboxItem } from '../api/client.js';
import { displayFindings } from '../api/findings.js';
import type { DisplayFinding } from '../api/findings.js';
import { createConnectionStore } from '../connection/connection.js';
import type { ConnectionState } from '../connection/connection.js';
import { createEventStreamClient } from '../events/stream.js';
import { languageDirection, resolveLanguage, translate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';
import { parsePathname, resolveRoute } from '../router/router.js';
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
 * this shell; the station pages are not part of P10.01.
 */

/** Storage key of the user's own language choice. */
const LANGUAGE_STORAGE_KEY = 'cutroom.language';

/**
 * Props of the shell: the API client and storage are passed in so the
 * browser entry point (real fetch, `localStorage`) and tests (fakes)
 * wire the same component differently.
 */
export interface AppProps {
  api: ApiClient;
  storage: KeyValueStorage;
}

/**
 * Shows findings the way a user may see them: code, message and hint,
 * in an alert region. Nothing else about a finding is rendered.
 *
 * @param props - The findings to show.
 * @returns The alert list, or nothing when there are none.
 */
function FindingList(props: { findings: readonly DisplayFinding[] }) {
  if (props.findings.length === 0) {
    return null;
  }
  return (
    <div role="alert" data-testid="findings">
      {props.findings.map((finding) => (
        <p key={`${finding.code}-${finding.message}`}>
          <strong>{finding.code}:</strong> {finding.message} {finding.hint}
        </p>
      ))}
    </div>
  );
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
  const [pathname, setPathname] = useState(() => parsePathname(window.location.pathname));
  const [nameOrEmail, setNameOrEmail] = useState('');
  const [password, setPassword] = useState('');
  const connectionStoreRef = useRef(createConnectionStore());

  const signedIn = session.status === 'signedIn';
  const resolvedRoute = resolveRoute(pathname, signedIn);

  // Load the instance once: its theme and default language apply
  // before any sign-in, and a saved session restores the user.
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
        setTheme(resolveTheme(instance.theme));
        setLanguage(
          resolveLanguage(
            storage.getItem(LANGUAGE_STORAGE_KEY) ?? savedUser?.language,
            instance.language,
          ),
        );
      })
      .catch(() => {
        // No instance config (standalone dev): the default theme and
        // English stay, and the connection badge reports the state.
      });
    return () => {
      cancelled = true;
    };
    // The instance is loaded once per mount, on purpose.
  }, []);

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

  const refreshInbox = useCallback(() => {
    void api
      .inbox()
      .then((items) => {
        setInboxItems(items);
      })
      .catch(() => {
        setInboxItems([]);
      });
  }, [api]);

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
        saveSession(storage, user);
        dispatch({ type: 'signInSucceeded', user });
        if (user.language !== undefined) {
          setLanguage(resolveLanguage(storage.getItem(LANGUAGE_STORAGE_KEY), user.language));
        }
        window.history.replaceState(null, '', '/');
        setPathname('/');
      })
      .catch((caught: unknown) => {
        const findings =
          caught instanceof ApiError
            ? displayFindings(caught.findings)
            : [
                {
                  code: 'CR-E9501',
                  message: translate(language, 'auth.failed'),
                  hint: translate(language, 'auth.failed'),
                },
              ];
        dispatch({ type: 'signInFailed', findings });
      });
  }

  /**
   * Signs out and returns to the sign-in page.
   */
  function onSignOut(): void {
    clearSession(storage);
    dispatch({ type: 'signOut' });
    void api.logout().catch(() => undefined);
    window.history.replaceState(null, '', '/login');
    setPathname('/login');
  }

  /**
   * Switches the interface language and remembers the choice.
   *
   * @param nextLanguage - The language to show.
   */
  function onSwitchLanguage(nextLanguage: AppLanguage): void {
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

  return (
    <div data-testid="app-shell" lang={language}>
      <header>
        <img src={theme.logo.src} alt={theme.logo.alt} data-testid="theme-logo" height={32} />
        <span>{t('app.title')}</span>
        <span data-testid="connection-state" role="status">
          {connectionLabel}
        </span>
        <button
          type="button"
          onClick={() => {
            onSwitchLanguage('en');
          }}
        >
          {t('language.en')}
        </button>
        <button
          type="button"
          onClick={() => {
            onSwitchLanguage('fa');
          }}
        >
          {t('language.fa')}
        </button>
        {signedIn ? (
          <button type="button" onClick={onSignOut}>
            {t('auth.signOut')}
          </button>
        ) : null}
      </header>
      <main>
        {resolvedRoute.name === 'login' ? (
          <form onSubmit={onSignIn}>
            <h1>{t('auth.signInTitle')}</h1>
            {session.status === 'signInFailed' ? <FindingList findings={session.findings} /> : null}
            <label>
              {t('auth.email')}{' '}
              <input
                name="nameOrEmail"
                value={nameOrEmail}
                onChange={(event) => {
                  setNameOrEmail(event.target.value);
                }}
                autoComplete="username"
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
                required
              />
            </label>
            <button type="submit" disabled={session.status === 'signingIn'}>
              {session.status === 'signingIn' ? t('common.loading') : t('auth.submit')}
            </button>
          </form>
        ) : (
          <section>
            <h1>{t('inbox.title')}</h1>
            {inboxItems.length === 0 ? (
              <div data-testid="inbox-empty">
                <p>{t('inbox.emptyTitle')}</p>
                <p>{t('inbox.emptyBody')}</p>
              </div>
            ) : (
              <ul>
                {inboxItems.map((item) => (
                  <li key={item.id}>{item.title}</li>
                ))}
              </ul>
            )}
          </section>
        )}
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
