import { z } from 'zod';

import { isAppLanguage, translate } from '../i18n/messages.js';
import type { AppLanguage } from '../i18n/messages.js';
import { parseThemeOverrides } from '../theme/theme.js';
import type { ThemeOverrides } from '../theme/theme.js';
import { ApiFindingSchema, CLIENT_FAILURE_CODE, CLIENT_FAILURE_KEYS } from './findings.js';
import type { ApiFinding, ClientFailureKind } from './findings.js';

/**
 * The typed client for the server API (task P10.01).
 *
 * The route families are the frozen ones of `plan/architecture.md`
 * section 12. P9.03 (OpenAPI document and routes) is not built yet,
 * so this client is written against those frozen routes and parses
 * every envelope at the boundary with zod; generating it from the
 * OpenAPI document replaces this hand-written table when P9.03 lands
 * (see the open question in the task report). Every failure is an
 * {@link ApiError} carrying findings, whose message is the first
 * finding's message: no stack trace reaches the caller.
 */

/**
 * Finding code for a failure this client synthesises itself. Defined
 * once in `./findings.js` (the P10 app-side range `CR-E97xx`, not the
 * P9 server-API range) and re-exported here so every consumer shares
 * the one value.
 */
export { CLIENT_FAILURE_CODE };

/**
 * A minimal response shape, so tests can fake fetch without a DOM.
 */
export interface ApiResponseLike {
  ok: boolean;
  status: number;
  json?: () => Promise<unknown>;
  text?: () => Promise<string>;
  /** Streaming body, present on event-stream replies. */
  body?: unknown;
}

/**
 * The fetch signature the client needs, structural so the browser
 * `fetch` and test fakes both fit.
 */
export type FetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<ApiResponseLike>;

/**
 * Builds the client-side finding for a failure with no server finding.
 * The message and hint come from the catalogues for the failure kind
 * (never hardcoded English), and the kind rides in `data` so the
 * display layer can re-localise the finding in the language the user
 * is using when it is shown.
 *
 * @param kind - Which local failure happened.
 * @param language - The language to write the text in.
 * @returns One error finding with {@link CLIENT_FAILURE_CODE}.
 */
function clientFinding(kind: ClientFailureKind, language: AppLanguage): ApiFinding {
  const keys = CLIENT_FAILURE_KEYS[kind];
  return {
    code: CLIENT_FAILURE_CODE,
    severity: 'error',
    message: translate(language, keys.message),
    hint: translate(language, keys.hint),
    data: { failureKind: kind },
  };
}

/**
 * The one error type API calls throw: always carries findings, so the
 * UI renders message and hint and never a stack trace.
 */
export class ApiError extends Error {
  /**
   * Wraps the findings of a failed call. The error message is the
   * first finding's message, or a plain fallback when there are none.
   *
   * @param findings - Every finding the failure carries.
   */
  constructor(readonly findings: readonly ApiFinding[]) {
    super(findings[0]?.message ?? translate('en', CLIENT_FAILURE_KEYS.requestFailed.message));
    this.name = 'ApiError';
  }
}

/**
 * Boundary schema for the envelope every API reply uses
 * (`plan/architecture.md` sections 4 and 12), generic over its
 * `result`. Unknown top-level keys are rejected.
 *
 * @param resultSchema - Schema for the `result` value.
 * @returns A strict envelope schema for that result type.
 */
function envelopeSchema<T>(resultSchema: z.ZodType<T>) {
  return z.strictObject({
    ok: z.boolean(),
    command: z.string().min(1),
    version: z.string().min(1),
    durationMs: z.number().nonnegative(),
    result: resultSchema.optional(),
    findings: z.array(ApiFindingSchema),
  });
}

/**
 * One signed-in user, as sign-in returns it.
 */
export interface SessionUserResult {
  id: string;
  name: string;
  language?: AppLanguage;
}

/**
 * Schema for the sign-in result.
 */
const SessionUserResultSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  language: z.unknown().optional(),
});

/**
 * One inbox row: an edit waiting for this user.
 */
export interface InboxItem {
  id: string;
  title: string;
}

/**
 * Schema for one inbox row.
 */
const InboxItemSchema = z.strictObject({
  id: z.string().min(1),
  title: z.string().min(1),
});

/**
 * Schema for the inbox result.
 */
const InboxResultSchema = z.strictObject({ items: z.array(InboxItemSchema) });

/**
 * The instance configuration P10.01 reads: its name, its default
 * language and its theme overrides.
 */
export interface InstanceConfig {
  name: string;
  language: AppLanguage;
  theme: ThemeOverrides;
}

/**
 * Schema for the raw instance result, before the theme is parsed by
 * {@link parseThemeOverrides} and the language checked.
 */
const InstanceResultSchema = z.strictObject({
  name: z.string().min(1),
  language: z.unknown().optional(),
  theme: z.unknown().optional(),
});

/**
 * Options for {@link createApiClient}.
 */
export interface ApiClientOptions {
  /** Origin of the server, or empty for same-origin (the served app). */
  baseUrl: string;
  /** Fetch to use; the browser `fetch` by default. */
  fetchFn?: FetchLike;
  /**
   * Language for the findings this client synthesises itself: a fixed
   * language, or a getter for the current UI language (the shell's
   * language changes after sign-in and on a manual switch, so a
   * getter stays correct). Default English. The display layer can
   * still re-localise a finding through its `failureKind` data.
   */
  language?: AppLanguage | (() => AppLanguage);
}

/**
 * The typed server API the app calls. One method per route P10.01
 * needs; later tasks (P10.02 and on) add theirs here.
 */
export interface ApiClient {
  login(nameOrEmail: string, password: string): Promise<SessionUserResult>;
  logout(): Promise<void>;
  inbox(): Promise<InboxItem[]>;
  health(): Promise<boolean>;
  instance(): Promise<InstanceConfig>;
}

/**
 * Creates the API client.
 *
 * @param options - Base URL and optional fetch override.
 * @returns The typed client.
 */
export function createApiClient(options: ApiClientOptions): ApiClient {
  // The language of a synthesised finding is read at failure time, not
  // at construction, because the shell's language can change while
  // this client lives. An unexpected value falls back to English.
  const failureLanguage = (): AppLanguage => {
    const value = typeof options.language === 'function' ? options.language() : options.language;
    return isAppLanguage(value) ? value : 'en';
  };
  const fetchFn: FetchLike =
    options.fetchFn ??
    ((url, init) =>
      fetch(url, {
        credentials: 'same-origin',
        ...(init?.method === undefined ? {} : { method: init.method }),
        ...(init?.headers === undefined ? {} : { headers: init.headers }),
        ...(init?.body === undefined ? {} : { body: init.body }),
        ...(init?.signal === undefined ? {} : { signal: init.signal }),
      }));

  /**
   * Calls one route and parses its envelope, turning every failure
   * mode (network, non-envelope reply, findings with an error) into
   * an {@link ApiError} with findings.
   *
   * @param path - Route path, for example `/api/me/inbox`.
   * @param resultSchema - Schema for the envelope result.
   * @param init - Optional method and JSON body.
   * @returns The parsed result value.
   */
  async function call<T>(
    path: string,
    resultSchema: z.ZodType<T>,
    init?: { method?: string; body?: unknown },
  ): Promise<T> {
    let response: ApiResponseLike;
    try {
      response = await fetchFn(`${options.baseUrl}${path}`, {
        ...(init?.method === undefined ? {} : { method: init.method }),
        ...(init?.body === undefined
          ? {}
          : {
              body: JSON.stringify(init.body),
              headers: { 'Content-Type': 'application/json' },
            }),
      });
    } catch {
      throw new ApiError([clientFinding('network', failureLanguage())]);
    }
    let raw: unknown;
    try {
      if (response.json === undefined) {
        throw new Error('The reply had no JSON body.');
      }
      raw = await response.json();
    } catch {
      throw new ApiError([clientFinding('unreadable', failureLanguage())]);
    }
    const parsed = envelopeSchema(resultSchema).safeParse(raw);
    if (!parsed.success) {
      throw new ApiError([clientFinding('malformed', failureLanguage())]);
    }
    const envelope = parsed.data;
    if (!envelope.ok || envelope.findings.some((finding) => finding.severity === 'error')) {
      // An error envelope with no finding still needs a message and a
      // hint the user can act on, so it becomes a localised finding.
      throw new ApiError(
        envelope.findings.length === 0
          ? [clientFinding('requestFailed', failureLanguage())]
          : envelope.findings,
      );
    }
    if (envelope.result === undefined) {
      throw new ApiError([clientFinding('noResult', failureLanguage())]);
    }
    return envelope.result;
  }

  const logoutResultSchema = z.strictObject({ loggedOut: z.literal(true) });
  const healthResultSchema = z.strictObject({ status: z.string().min(1) });

  return {
    async login(nameOrEmail, password) {
      const result = await call(
        '/api/auth/login',
        z.strictObject({ user: SessionUserResultSchema }),
        {
          method: 'POST',
          body: { nameOrEmail, password },
        },
      );
      const user = result.user;
      return {
        id: user.id,
        name: user.name,
        ...(isAppLanguage(user.language) ? { language: user.language } : {}),
      };
    },
    async logout() {
      await call('/api/auth/logout', logoutResultSchema, { method: 'POST', body: {} });
    },
    async inbox() {
      const result = await call('/api/me/inbox', InboxResultSchema);
      return result.items;
    },
    async health() {
      await call('/api/health', healthResultSchema);
      return true;
    },
    async instance() {
      const result = await call('/api/instance', InstanceResultSchema);
      let theme: ThemeOverrides;
      try {
        theme = parseThemeOverrides(result.theme);
      } catch {
        throw new ApiError([clientFinding('invalidTheme', failureLanguage())]);
      }
      return {
        name: result.name,
        language: isAppLanguage(result.language) ? result.language : 'en',
        theme,
      };
    },
  };
}
